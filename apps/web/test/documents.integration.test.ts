import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createContextStore,
  createDocumentService,
  createDocumentStore,
  createEmbeddingStore,
  createSemanticSearch,
  createProjectStore,
  type ContextStore,
} from "@founderos/agents";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { createOwnerStore, localWebConfig } from "@founderos/security";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { csrfHeader } from "../src/csrf";
import { createDocumentApi, type DocumentApi } from "../src/documents/api";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3021" });
let api: DocumentApi;
let contexts: ContextStore;
let workspaceId: string;
let cookie: string;
let dir: string;
let first: string;
const second = randomUUID();
let teardown: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const fixture = await createTestDatabase();
  const pool = createPool(fixture.config, {
    applicationName: "founderos-test-documents-api",
    max: 5,
  });
  teardown = async () => {
    await pool.end();
    await fixture.drop();
  };
  await runMigrations(pool);
  const db = createDatabase(pool);
  const owners = createOwnerStore(db);
  const session = await owners.redeemCode(await owners.issueCode());
  if (!session) throw new Error("Sign-in failed.");
  cookie = `${config.cookieName}=${session.token}`;

  dir = await realpath(await mkdtemp(join(tmpdir(), "documents-api-")));
  await mkdir(join(dir, "brain"));
  const workspace = { id: randomUUID(), dir };
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspace.id);
  if (registered.status !== "registered") throw new Error(registered.reason);
  first = registered.initialProject.id;
  await projects.createProject({
    id: second,
    workspaceId: workspace.id,
    name: "Second",
  });
  const store = createDocumentStore(db);
  contexts = createContextStore(db);
  workspaceId = workspace.id;
  const service = createDocumentService({
    workspace,
    store,
    projects: () => projects.listProjects(workspace.id),
  });
  api = createDocumentApi({
    config,
    owners: () => owners,
    projects: () => projects,
    store: () => store,
    context: () => contexts,
    workspace: () => Promise.resolve(workspace),
    documents: () => ({
      service,
      semantic: createSemanticSearch({
        documents: store,
        embeddings: createEmbeddingStore(db),
        setting: { status: "not_configured" },
      }),
      watcher: () => ({ watching: false, failed: false }),
    }),
  });
});

afterAll(async () => {
  await teardown?.();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function request(
  method: string,
  project: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(`${config.origin}/api/documents?project=${project}`, {
    method,
    headers: {
      host: config.host,
      origin: config.origin,
      cookie,
      ...(method !== "GET" && { [csrfHeader]: "1" }),
      ...(body !== undefined && { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const params = <P extends Record<string, string>>(value: P) => ({
  params: Promise.resolve(value),
});

async function made(content: string, path: string) {
  const response = await api.create(
    request("POST", first, { scope: "project", path, content }),
  );
  expect(response.status).toBe(201);
  return (
    (await response.json()) as { document: { id: string; revision: string } }
  ).document;
}

describe("documents API", () => {
  it("applies the owner request checks", async () => {
    expect(
      (await api.list(request("GET", first, undefined, { cookie: "" }))).status,
    ).toBe(401);
    expect(
      (
        await api.reindex(
          request("POST", first, undefined, { origin: "https://example.com" }),
        )
      ).status,
    ).toBe(403);
    expect((await api.list(request("GET", randomUUID()))).status).toBe(404);
  });

  it("answers not found for another project on every document route", async () => {
    const { id, revision } = await made("secret text", "knowledge/a.md");
    const at = params({ documentId: id });
    const edit = { expectedRevision: revision };
    for (const response of [
      await api.get(request("GET", second), at),
      await api.save(request("PUT", second, { ...edit, content: "x" }), at),
      await api.rename(
        request("POST", second, { ...edit, to: "knowledge/b.md" }),
        at,
      ),
      await api.revision(
        request("GET", second),
        params({ documentId: id, seq: "1" }),
      ),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("secret");
    }
    const listed = await (await api.list(request("GET", second))).text();
    expect(listed).not.toContain(id);
    expect(listed).not.toContain(first + "/knowledge");
  });

  it("returns the current text with a stale save", async () => {
    const { id, revision } = await made("one", "knowledge/c.md");
    await writeFile(join(dir, `projects/${first}/knowledge/c.md`), "outside");
    const response = await api.save(
      request("PUT", first, { content: "mine", expectedRevision: revision }),
      params({ documentId: id }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "stale", currentContent: "outside" },
    });
  });

  it("refuses unsafe paths with a code only", async () => {
    const response = await api.create(
      request("POST", first, {
        scope: "project",
        path: "../x.md",
        content: "secret",
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "invalid_path" } });
  });

  it("assigns only what it lists as unassigned", async () => {
    await mkdir(join(dir, "knowledge"));
    await writeFile(join(dir, "knowledge/old.md"), "old");
    const body = { path: "knowledge/old.md", folder: "knowledge" };
    expect((await api.assign(request("POST", first, body))).status).toBe(404);
    await api.reindex(request("POST", first));
    expect((await api.assign(request("POST", first, body))).status).toBe(200);
  });

  it("keeps assign, preferences and reindex within the selected project", async () => {
    await writeFile(join(dir, "knowledge/two.md"), "two");
    expect((await api.reindex(request("POST", second))).status).toBe(200);
    const body = { path: "knowledge/two.md", folder: "inbox" };
    expect((await api.assign(request("POST", second, body))).status).toBe(200);
    const mine = await (await api.list(request("GET", first))).text();
    expect(mine).not.toContain("two.md");

    await made("# Strategy", "brain/strategy.md");
    const copied = await api.copyPreferences(request("POST", second));
    expect(await copied.json()).toEqual({
      created: ["brain/strategy.md"],
      unmarked: [],
    });
    const theirs = await (await api.list(request("GET", second))).text();
    expect(theirs).toContain(`projects/${second}/brain/strategy.md`);
    expect(theirs).not.toContain(`projects/${first}/`);
    const offered = await api.preferences(request("GET", second));
    expect(await offered.text()).not.toContain(second);

    // The copy is marked as a preference in its own project only.
    const marks = async (project: string) =>
      (await contexts.view(workspaceId, project)).marks.map((m) => m.role);
    expect(await marks(second)).toEqual(["preference"]);
    expect(await marks(first)).toEqual([]);
    // A repeated request creates and marks nothing.
    const again = await api.copyPreferences(request("POST", second));
    expect(await again.json()).toEqual({ created: [], unmarked: [] });

    // Unmarked and removed, a copy at the same path is not marked again.
    const [mark] = (await contexts.view(workspaceId, second)).marks;
    await contexts.setRole(workspaceId, second, mark!.documentId, null);
    await rm(join(dir, `projects/${second}/brain/strategy.md`));
    await api.reindex(request("POST", second));
    const restored = await api.copyPreferences(request("POST", second));
    expect(await restored.json()).toEqual({
      created: ["brain/strategy.md"],
      unmarked: [],
    });
    expect(await marks(second)).toEqual([]);
  });

  it("marks the starter files it adds, and only those", async () => {
    const added = await api.applyPreferences(
      request("POST", first, { "brain/configuration.md": "# Mine" }),
    );
    expect(await added.json()).toEqual({
      created: ["brain/configuration.md"],
      unmarked: [],
    });
    const { marks, documents } = await contexts.view(workspaceId, first);
    const configuration = documents.find((d) => d.title === "configuration");
    expect(configuration).toBeDefined();
    expect(marks).toContainEqual(
      expect.objectContaining({
        documentId: configuration!.documentId,
        role: "preference",
      }),
    );
  });

  it("names a conflict to its own project only, until resolved there", async () => {
    const { id } = await made("moved text", "knowledge/m.md");
    const at = params({ documentId: id });
    await rename(
      join(dir, `projects/${first}/knowledge/m.md`),
      join(dir, `projects/${second}/knowledge/m.md`),
    );
    await api.reindex(request("POST", second));
    expect((await api.get(request("GET", first), at)).status).toBe(404);
    const mine = (await (await api.list(request("GET", first))).json()) as {
      conflicts: { id: string; locations: string[] }[];
      problems: { reason: string }[];
    };
    expect(mine.conflicts.map((d) => d.id)).toContain(id);
    expect(mine.problems.every((p) => !p.reason.includes(":"))).toBe(true);
    expect(await (await api.list(request("GET", second))).text()).not.toContain(
      id,
    );
    const again = await api.create(
      request("POST", first, {
        scope: "project",
        path: "knowledge/m.md",
        content: "new",
      }),
    );
    expect(await again.json()).toEqual({ error: { code: "conflict" } });
    const locations = mine.conflicts.find((d) => d.id === id)!.locations;
    expect(locations).toEqual([`projects/${second}/knowledge/m.md`]);
    const resolve = (project: string, seen: string[]) =>
      api.resolve(
        request("POST", project, {
          release: createHash("sha256")
            .update(JSON.stringify(seen))
            .digest("hex"),
        }),
        at,
      );
    // Another project learns nothing, whatever list it sends.
    expect((await resolve(second, locations)).status).toBe(404);
    expect((await resolve(second, [])).status).toBe(404);
    const stale = await resolve(first, []);
    expect(await stale.json()).toEqual({ error: { code: "changed" } });
    expect((await resolve(first, locations)).status).toBe(200);
    const gone = await api.get(request("GET", first), at);
    expect(await gone.json()).toMatchObject({ content: null });
    expect((await api.get(request("GET", second), at)).status).toBe(404);
  });

  it("records the other files beside a title the database cannot store", async () => {
    await writeFile(
      join(dir, `projects/${first}/knowledge/nul.md`),
      '---\ntitle: "a\\u0000b"\n---\ntext',
    );
    const { id } = await made("still works", "knowledge/beside.md");
    const listed = (await (await api.list(request("GET", first))).json()) as {
      documents: { id: string }[];
      problems: { reason: string }[];
    };
    expect(listed.documents.map((d) => d.id)).toContain(id);
    expect(listed.problems.map((p) => p.reason)).toContain("unstorable_title");
  });

  it("resolves a conflict seen at more than 1000 locations", async () => {
    const original = "---\nid: many\n---\ncopied";
    const { id } = await made(original, "knowledge/many.md");
    await Promise.all(
      Array.from({ length: 1_001 }, (_, index) =>
        writeFile(
          join(dir, `projects/${first}/knowledge/copy-${index}.md`),
          original,
        ),
      ),
    );
    await api.reindex(request("POST", first));
    const listed = (await (await api.list(request("GET", first))).json()) as {
      conflicts: { id: string; locations: string[]; release: string }[];
    };
    const conflict = listed.conflicts.find((d) => d.id === id)!;
    expect(conflict.locations.length).toBeGreaterThan(1_000);
    await Promise.all(
      conflict.locations.map((path) => rm(join(dir, path), { force: true })),
    );
    const resolved = await api.resolve(
      request("POST", first, { release: conflict.release }),
      params({ documentId: id }),
    );
    expect(resolved.status).toBe(200);
  }, 60_000);

  it("says when search covers only part of a document", async () => {
    const { id } = await made("# a\ntext\n".repeat(2_500), "knowledge/long.md");
    // Exactly at the limit, so all of it is searchable.
    await made("# a\ntext\n".repeat(2_000), "knowledge/full.md");
    const listed = (await (await api.list(request("GET", first))).json()) as {
      documents: { id: string; partial: boolean }[];
    };
    expect(listed.documents.filter((d) => d.partial).map((d) => d.id)).toEqual([
      id,
    ]);
    const searched = await api.search(
      new Request(`${config.origin}/api/search?project=${first}&q=text`, {
        headers: { host: config.host, origin: config.origin, cookie },
      }),
    );
    expect(await searched.json()).toMatchObject({ index: { partial: 1 } });
  }, 60_000);
});
