import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { ensureProjectFolders } from "@founderos/knowledge";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chunkDocument, MAX_CHUNKS } from "../src/chunks.js";
import { createDocumentService } from "../src/document-service.js";
import { createDocumentStore } from "../src/documents.js";
import { createProjectStore } from "../src/projects.js";

let pool: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
let projectId: string;
const workspaceId = randomUUID();

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-documents",
    max: 5,
  });
  await runMigrations(pool);
  dir = await realpath(await mkdtemp(join(tmpdir(), "documents-db-")));
  const outcome = await createProjectStore(
    createDatabase(pool),
  ).registerWorkspace(workspaceId);
  if (outcome.status !== "registered") throw new Error(outcome.reason);
  projectId = outcome.initialProject.id;
  await ensureProjectFolders(dir, projectId);
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("document records", () => {
  it("follows files, including an exchange of names", async () => {
    const db = createDatabase(pool);
    const store = createDocumentStore(db);
    const service = createDocumentService({
      workspace: { id: workspaceId, dir },
      store,
      projects: () => createProjectStore(db).listProjects(workspaceId),
    });
    const at = (name: string) => `projects/${projectId}/knowledge/${name}`;
    await writeFile(join(dir, at("a.md")), "---\nid: a\n---\n");
    await writeFile(join(dir, at("b.md")), "---\nid: b\n---\n");
    await service.reconcile();
    const before = await store.list(workspaceId);
    for (const [from, to] of [
      ["a.md", "swap.md"],
      ["b.md", "a.md"],
      ["swap.md", "b.md"],
    ] as const) {
      await rename(join(dir, at(from)), join(dir, at(to)));
    }
    await service.reconcile();
    await service.reconcile();
    const after = await store.list(workspaceId);
    expect(after.map((d) => [d.id, d.path, d.status])).toEqual([
      [before[1]!.id, at("a.md"), "active"],
      [before[0]!.id, at("b.md"), "active"],
    ]);
    expect(await store.revisions(before[0]!.id)).toHaveLength(1);
  });

  it("tells a cut search index from a full one of any size", async () => {
    const db = createDatabase(pool);
    const store = createDocumentStore(db);
    const service = createDocumentService({
      workspace: { id: workspaceId, dir },
      store,
      projects: () => createProjectStore(db).listProjects(workspaceId),
    });
    const at = `projects/${projectId}/knowledge/long.md`;
    await writeFile(join(dir, at), "text");
    await service.reconcile();
    const document = (await store.list(workspaceId)).find(
      (d) => d.path === at,
    )!;
    const partialWith = async (count: number) => {
      await store.replaceChunks(
        document,
        chunkDocument("# a\ntext\n".repeat(count)),
      );
      return (await store.atChunkLimit(workspaceId)).has(document.id);
    };
    expect(await partialWith(MAX_CHUNKS + 1)).toBe(true);
    const { rows } = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM document_chunks WHERE document_id = $1",
      [document.id],
    );
    expect(rows[0]!.count).toBe(MAX_CHUNKS);

    expect(await partialWith(MAX_CHUNKS)).toBe(false);
    // An index made before the limit keeps every piece.
    await pool.query(
      `INSERT INTO document_chunks (document_id, ordinal, revision, title, heading, text, start_offset, end_offset)
       SELECT $1, ordinal, $2, 'long', '', 'tail', 0, 0 FROM generate_series($3::int, $3::int + 500) AS ordinal`,
      [document.id, document.currentRevision, MAX_CHUNKS],
    );
    expect((await store.atChunkLimit(workspaceId)).has(document.id)).toBe(
      false,
    );
    await rm(join(dir, at));
  });

  it("lists a problem at a path too long for the index", async () => {
    const store = createDocumentStore(createDatabase(pool));
    // Random, so the database cannot compress it below its index limit.
    const long = Array.from(
      { length: 110 },
      () => `\u00e9${randomUUID()}`,
    ).join("/");
    await store.replaceProblems(workspaceId, [
      { path: `${long}.md`, reason: "unassigned" },
      { path: "short.md", reason: "unassigned" },
    ]);
    const paths = (await store.listProblems(workspaceId)).map((p) => p.path);
    expect(paths).toHaveLength(2);
    expect(paths).toContain("short.md");
    const cut = paths.find((path) => path !== "short.md")!;
    expect(cut.endsWith("…")).toBe(true);
    expect(long.startsWith(cut.slice(0, -1))).toBe(true);
    await store.replaceProblems(workspaceId, []);
  });

  it("never changes a scope, deletes a record or rewrites a revision", async () => {
    for (const statement of [
      "UPDATE documents SET scope = 'owner', project_id = NULL",
      "DELETE FROM documents",
      "TRUNCATE documents CASCADE",
      "UPDATE document_revisions SET size = 0",
      "DELETE FROM document_revisions",
      "TRUNCATE document_revisions",
    ]) {
      await expect(pool.query(statement), statement).rejects.toMatchObject({
        code: "23001",
      });
    }
  });

  it("requires a project of the same workspace exactly for project scope", async () => {
    const insert = (scope: string, project: string | null, workspace: string) =>
      pool.query(
        `INSERT INTO documents (id, workspace_id, scope, project_id, path, path_key, kind, title, status, current_revision)
         VALUES ($1, $2, $3, $4, 'x.md', $5, 'k', 't', 'missing', $6)`,
        [randomUUID(), workspace, scope, project, randomUUID(), "a".repeat(64)],
      );
    const other = randomUUID();
    await createProjectStore(createDatabase(pool)).registerWorkspace(other);
    await expect(insert("owner", projectId, workspaceId)).rejects.toMatchObject(
      { code: "23514" },
    );
    await expect(insert("project", null, workspaceId)).rejects.toMatchObject({
      code: "23514",
    });
    await expect(insert("project", projectId, other)).rejects.toMatchObject({
      code: "23503",
    });
  });
});
