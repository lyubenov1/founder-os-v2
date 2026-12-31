import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { recordRevision } from "@founderos/knowledge";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDocumentService,
  MAX_RESTORED_REVISIONS,
  type ReconcileStep,
} from "../src/document-service.js";
import { memoryStore } from "./memory-store.js";

// Each test runs many Git processes.
vi.setConfig({ testTimeout: 30_000 });

const workspaceId = randomUUID();
const first = randomUUID();
const second = randomUUID();
const created: string[] = [];
afterEach(async () => {
  for (const dir of created.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function setup(store = memoryStore()) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "documents-")));
  created.push(dir);
  await mkdir(join(dir, "brain"));
  let interrupt: ReconcileStep | undefined;
  const options = {
    workspace: { id: workspaceId, dir },
    projects: () =>
      Promise.resolve([
        { id: first, isInitial: true },
        { id: second, isInitial: false },
      ]),
    onStep: (step: ReconcileStep) => {
      if (step === interrupt) throw new Error("interrupted");
    },
  };
  const service = createDocumentService({ ...options, store });
  const at = (path: string, project = first) => `projects/${project}/${path}`;
  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  };
  const only = async () => {
    const all = await store.list(workspaceId);
    expect(all).toHaveLength(1);
    return all[0]!;
  };
  return {
    dir,
    store,
    service,
    at,
    put,
    only,
    /** A service over the same files with other records. */
    over: (records: ReturnType<typeof memoryStore>) =>
      createDocumentService({ ...options, store: records }),
    interruptAt: (step?: ReconcileStep) => (interrupt = step),
  };
}

/** Adds records to the history in one Git run; returns their blob IDs. */
function plant(
  dir: string,
  path: string,
  documentKey: string,
  contents: Buffer[],
  revisionOf = (bytes: Buffer) =>
    createHash("sha256").update(bytes).digest("hex"),
) {
  const gitDir = join(dir, ".founderos/history.git");
  const git = (args: string[], input?: string | Buffer) =>
    execFileSync("git", ["--git-dir", gitDir, ...args], { input });
  const parent = git(["rev-parse", "refs/heads/history"]).toString().trim();
  const blobs: string[] = [];
  const parts: Buffer[] = [];
  contents.forEach((bytes, index) => {
    const blob = createHash("sha1")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    blobs.push(blob);
    const message = `external\n\n${JSON.stringify({ path, revision: revisionOf(bytes), blob, documentKey, message: "external" })}\n`;
    parts.push(
      Buffer.from(
        `commit refs/heads/history\ncommitter A <a@localhost> ${1_700_000_000 + index} +0000\ndata ${Buffer.byteLength(message)}\n${message}${index === 0 ? `from ${parent}\n` : ""}M 100644 inline ${path}\ndata ${bytes.length}\n`,
      ),
      bytes,
      Buffer.from("\n"),
    );
  });
  git(["fast-import", "--quiet"], Buffer.concat(parts));
  return blobs;
}

const objectFile = (dir: string, id: string) =>
  join(dir, ".founderos/history.git/objects", id.slice(0, 2), id.slice(2));

describe("reconcile", () => {
  it("keeps identity through edits, renames and repeats", async () => {
    const { dir, store, service, at, put, only } = await setup();
    await put(at("knowledge/a.md"), "one");
    await service.reconcile();
    const { id } = await only();
    await service.reconcile();
    expect(await store.revisions(id)).toHaveLength(1);

    await put(at("knowledge/a.md"), "two");
    await service.reconcile();
    await rename(
      join(dir, at("knowledge/a.md")),
      join(dir, at("knowledge/b.md")),
    );
    await service.reconcile();
    expect(await only()).toMatchObject({
      id,
      path: at("knowledge/b.md"),
      status: "active",
    });
    expect((await store.revisions(id)).map((r) => r.origin)).toEqual([
      "external",
      "initial",
    ]);
  });

  it.each<ReconcileStep>(["history", "apply", "problems"])(
    "completes after an interruption at %s",
    async (step) => {
      const { store, service, at, put, only, interruptAt } = await setup();
      await put(at("brain/a.md"), "one");
      interruptAt(step);
      await expect(service.reconcile()).rejects.toThrow("interrupted");
      interruptAt();
      await service.reconcile();
      await service.reconcile();
      const document = await only();
      expect(document.status).toBe("active");
      expect(await store.revisions(document.id)).toHaveLength(1);
    },
  );

  it("rebuilds lost records with the same identity and history", async () => {
    const { service, at, put, only, over } = await setup();
    await put(at("brain/a.md"), "one");
    await service.reconcile();
    await put(at("brain/a.md"), "two");
    await service.reconcile();
    const { id } = await only();

    const records = memoryStore();
    await over(records).reconcile();
    expect((await records.list(workspaceId))[0]!.id).toBe(id);
    expect(await records.revisions(id)).toHaveLength(2);
  });

  it("leaves out revisions that cannot be read and keeps the rest", async () => {
    const { dir, service, at, put, only, over } = await setup();
    await put(at("brain/a.md"), "one");
    await service.reconcile();
    const { id } = await only();
    const old = at("brain/old.md");
    const [missing, damaged, kept, large, later] = plant(dir, old, id, [
      Buffer.from("missing"),
      Buffer.from("damaged"),
      Buffer.from("kept"),
      Buffer.alloc(1024 * 1024 + 1, "a"),
      Buffer.from("later"),
    ]);
    // A record that names other bytes than its blob holds.
    const [wrong] = plant(dir, old, id, [Buffer.from("x")], () =>
      "0".repeat(64),
    );
    await put(at("brain/a.md"), "current");
    await service.reconcile();
    await rm(objectFile(dir, missing!));
    await rm(objectFile(dir, damaged!));
    await writeFile(objectFile(dir, damaged!), "not an object");
    await put(at("brain/b.md"), "other");

    const records = memoryStore();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await over(records).reconcile();
    const logged = errors.mock.calls.flat().join(" ");
    errors.mockRestore();
    for (const blob of [missing, damaged, large, wrong]) {
      expect(logged).toContain(blob);
    }
    for (const text of ["damaged", "kept", "current", "other"]) {
      expect(logged).not.toContain(text);
    }
    const listed = await records.list(workspaceId);
    expect(listed.map((d) => d.status)).toEqual(["active", "active"]);
    const document = listed.find((d) => d.id === id)!;
    expect(document.path).toBe(at("brain/a.md"));
    const revisions = await records.revisions(id);
    // The numbers stay consecutive; the content of each is its own.
    expect(revisions.map((r) => [r.seq, r.gitObjectId])).toEqual([
      [4, revisions[0]!.gitObjectId],
      [3, later],
      [2, kept],
      [1, revisions[3]!.gitObjectId],
    ]);
    const rebuilt = over(records);
    const contents = [];
    for (const seq of [1, 2, 3, 4]) {
      contents.push(await rebuilt.revisionContent(id, first, seq));
    }
    expect(contents).toEqual(["one", "kept", "later", "current"]);
    expect(await readFile(join(dir, at("brain/a.md")), "utf8")).toBe("current");

    await over(records).reconcile();
    expect(await records.revisions(id)).toEqual(revisions);
  });

  it("restores only the newest revisions of a long history", async () => {
    const { dir, service, at, put, only, over } = await setup();
    await put(at("brain/a.md"), "start");
    await service.reconcile();
    const { id } = await only();
    const count = MAX_RESTORED_REVISIONS + 5;
    plant(
      dir,
      at("brain/a.md"),
      id,
      Array.from({ length: count }, (_, index) => Buffer.from(`v${index}`)),
    );
    await put(at("brain/a.md"), `v${count - 1}`);

    const records = memoryStore();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await over(records).reconcile();
    expect(errors.mock.calls.flat().join(" ")).toContain(
      "6 older revisions of a document are left out",
    );
    errors.mockRestore();
    const revisions = await records.revisions(id);
    expect(revisions).toHaveLength(MAX_RESTORED_REVISIONS);
    expect(revisions[0]!.seq).toBe(MAX_RESTORED_REVISIONS);
    expect(await over(records).revisionContent(id, first, 1)).toBe(
      `v${count - MAX_RESTORED_REVISIONS}`,
    );
    await over(records).reconcile();
    expect(await records.revisions(id)).toEqual(revisions);
  });

  it("still fails when the history cannot be read at all", async () => {
    const { dir, service, at, put, only, over } = await setup();
    await put(at("brain/a.md"), "one");
    await service.reconcile();
    await only();
    const head = execFileSync("git", [
      "--git-dir",
      join(dir, ".founderos/history.git"),
      "rev-parse",
      "refs/heads/history",
    ])
      .toString()
      .trim();
    await rm(objectFile(dir, head));
    await expect(over(memoryStore()).reconcile()).rejects.toMatchObject({
      code: "history",
    });
    expect(await readFile(join(dir, at("brain/a.md")), "utf8")).toBe("one");
  });

  it("gives a new identity where the history holds none of its own", async () => {
    const { dir, service, at, put, only } = await setup();
    await put(at("brain/a.md"), "one");
    await recordRevision({
      root: dir,
      scope: { kind: "project", projectId: first },
      path: at("brain/a.md"),
      bytes: Buffer.from("one"),
      message: "planted",
      documentKey: "not-an-id",
    });
    await service.reconcile();
    expect((await only()).id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([
    ["by front matter ID", "---\nid: doc-1\n---\ntext"],
    ["by identical bytes", "text"],
  ])(
    "does not follow a file into another project %s",
    async (_name, content) => {
      const { dir, store, service, at, put } = await setup();
      await put(at("brain/a.md"), content);
      await service.reconcile();
      await put(at("brain/keep.md", second), "other");
      await rename(
        join(dir, at("brain/a.md")),
        join(dir, at("brain/a.md", second)),
      );
      await service.reconcile();
      await service.reconcile();

      const all = await store.list(workspaceId);
      expect(
        all.filter((d) => d.status === "active").map((d) => d.path),
      ).toEqual([at("brain/keep.md", second)]);
      const moved = all.find((d) => d.path === at("brain/a.md"))!;
      expect(moved.status).toBe("conflict");
      expect(await service.open(moved.id, first)).toBeNull();
      expect(await service.open(moved.id, second)).toBeNull();

      // Putting the file back and resolving repairs it.
      await rename(
        join(dir, at("brain/a.md", second)),
        join(dir, at("brain/a.md")),
      );
      const locations = (await service.conflictLocations()).get(moved.id) ?? [];
      await service.resolve({ id: moved.id, projectId: first, locations });
      expect((await service.open(moved.id, first))?.content).toBe(content);
    },
  );

  it("assigns an unassigned file only when asked", async () => {
    const { dir, store, service, at, put } = await setup();
    await put("knowledge/old.md", "old");
    await service.reconcile();
    expect(await store.list(workspaceId)).toEqual([]);
    expect(await store.listProblems(workspaceId)).toEqual([
      { path: "knowledge/old.md", reason: "unassigned" },
    ]);
    const input = {
      projectId: first,
      path: "knowledge/old.md",
      folder: "knowledge" as const,
    };
    expect(await service.assign(input)).toEqual({ status: "assigned" });
    expect(await readFile(join(dir, at("knowledge/old.md")), "utf8")).toBe(
      "old",
    );
    expect((await store.list(workspaceId))[0]).toMatchObject({
      scope: { kind: "project", projectId: first },
      status: "active",
    });
    expect(await store.listProblems(workspaceId)).toEqual([]);

    await put("knowledge/old.md", "again");
    expect(await service.assign(input)).toEqual({ status: "exists" });
  });
});

describe("edits", () => {
  const profile = {
    projectId: first,
    scope: "owner" as const,
    path: "brain/founder.md",
    content: "one",
  };

  it("returns both sides of a conflict after an outside edit", async () => {
    const { dir, service, put } = await setup();
    const made = await service.create(profile);
    if (made.status !== "saved") throw new Error(made.status);
    const { id, currentRevision } = made.document;
    await put("brain/founder.md", "outside");
    const input = {
      id,
      projectId: first,
      content: "mine",
      expectedRevision: currentRevision,
    };
    expect(await service.save(input)).toMatchObject({
      status: "stale",
      currentContent: "outside",
    });
    expect(await readFile(join(dir, "brain/founder.md"), "utf8")).toBe(
      "outside",
    );
    expect(await service.revisionContent(id, first, 1)).toBe("one");
    expect(await service.revisionContent(id, first, 2)).toBe("outside");
  });

  it("hides a project's documents from another project", async () => {
    const { service } = await setup();
    const made = await service.create({
      projectId: first,
      scope: "project",
      path: "knowledge/a.md",
      content: "one",
    });
    if (made.status !== "saved") throw new Error(made.status);
    const { id, currentRevision } = made.document;
    const other = { id, projectId: second, expectedRevision: currentRevision };
    expect(await service.open(id, second)).toBeNull();
    expect(await service.revisionContent(id, second, 1)).toBeNull();
    expect(await service.save({ ...other, content: "x" })).toEqual({
      status: "not_found",
    });
    expect(await service.rename({ ...other, to: "knowledge/b.md" })).toEqual({
      status: "not_found",
    });
  });

  it("renames without losing identity", async () => {
    const { service, at, only } = await setup();
    const made = await service.create({
      projectId: first,
      scope: "project",
      path: "knowledge/a.md",
      content: "one",
    });
    if (made.status !== "saved") throw new Error(made.status);
    const { id, currentRevision } = made.document;
    await service.rename({
      id,
      projectId: first,
      to: "inbox/b.md",
      expectedRevision: currentRevision,
    });
    await service.reconcile();
    expect(await only()).toMatchObject({ id, path: at("inbox/b.md") });
  });
});

describe("starter preferences", () => {
  const texts = { "brain/strategy.md": "mine" };

  it("creates once, and respects removal and a second onboarding", async () => {
    const { dir, service, at } = await setup();
    expect((await service.preferences()).map((p) => p.used)).toEqual([
      false,
      false,
    ]);
    // Skipping calls nothing, so nothing exists.
    await expect(
      readFile(join(dir, at("brain/strategy.md"))),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await service.applyPreferences(texts)).toEqual([
      expect.objectContaining({
        file: "brain/strategy.md",
        projectId: first,
        fresh: true,
      }),
    ]);
    expect(await service.applyPreferences(texts)).toEqual([]);
    await unlink(join(dir, at("brain/strategy.md")));
    await service.reconcile();
    expect(await service.applyPreferences(texts)).toEqual([]);
    // Lost records do not bring a removed file back.
    expect(await service.preferences()).toMatchObject([{ used: true }, {}]);
  });

  it("copies to another project only on request, without replacing", async () => {
    const { dir, service, at, put } = await setup();
    await service.applyPreferences(texts);
    const target = join(dir, at("brain/strategy.md", second));
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await service.copyPreferences(second)).toEqual([
      expect.objectContaining({
        file: "brain/strategy.md",
        projectId: second,
        fresh: true,
      }),
    ]);
    await put(at("brain/strategy.md", second), "changed");
    expect(await service.copyPreferences(second)).toEqual([]);
    expect(await readFile(target, "utf8")).toBe("changed");
    // A path that held a document is filled again, but not as new.
    await unlink(target);
    await service.reconcile();
    expect(await service.copyPreferences(second)).toEqual([
      expect.objectContaining({ file: "brain/strategy.md", fresh: false }),
    ]);
  });

  it("keeps a copy at the original's text while both are the same", async () => {
    const { dir, service, store, at, put } = await setup();
    await service.applyPreferences(texts);
    await service.copyPreferences(second);
    const target = join(dir, at("brain/strategy.md", second));
    const copy = () => readFile(target, "utf8");
    const documentOf = async (projectId: typeof first) =>
      (await store.list(workspaceId)).find(
        (one) => one.path === at("brain/strategy.md", projectId),
      )!;
    const save = async (projectId: typeof first, content: string) => {
      const { id, currentRevision } = await documentOf(projectId);
      expect(
        await service.save({
          id,
          projectId,
          content,
          expectedRevision: currentRevision,
        }),
      ).toMatchObject({ status: "saved" });
    };
    const started = await copy();

    // Saved in the app, and changed by another editor, without its identity.
    await save(first, "second text");
    expect(await copy()).toBe("second text");
    await put(at("brain/strategy.md"), "---\nid: mine\n---\nthird text");
    await service.reconcile();
    expect(await copy()).toBe("---\n---\nthird text");
    const settled = await documentOf(second);
    await service.reconcile();
    expect(await documentOf(second)).toEqual(settled);

    // A copy that differs is the project's own, also with an old text.
    await save(second, started);
    await save(first, "fourth text");
    expect(await copy()).toBe(started);
    await service.reconcile();
    expect(await copy()).toBe(started);
    // It follows again only once both are the same.
    await save(first, started);
    await save(first, "fifth text");
    expect(await copy()).toBe("fifth text");
    // Whatever records the change first: opening it, or a write that fails.
    await put(at("brain/strategy.md"), "sixth text");
    await service.open((await documentOf(first)).id, first);
    expect(await copy()).toBe("sixth text");
    await put(at("brain/strategy.md"), "seventh text");
    await expect(
      service.create({
        projectId: first,
        scope: "project",
        path: "../outside.md",
        content: "x",
      }),
    ).rejects.toThrow();
    expect(await copy()).toBe("seventh text");
    // Without the original the copy stays.
    await unlink(join(dir, at("brain/strategy.md")));
    await service.reconcile();
    expect(await copy()).toBe("seventh text");
  });

  it("saves the original also when a copy cannot be written", async () => {
    const { dir, service, store, at } = await setup();
    await service.applyPreferences(texts);
    await service.copyPreferences(second);
    const folder = join(dir, at("brain", second));
    const original = (await store.list(workspaceId)).find(
      (one) => one.path === at("brain/strategy.md"),
    )!;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await chmod(folder, 0o500);
    try {
      expect(
        await service.save({
          id: original.id,
          projectId: first,
          content: "next text",
          expectedRevision: original.currentRevision,
        }),
      ).toMatchObject({ status: "saved" });
      expect(errors).toHaveBeenCalled();
    } finally {
      await chmod(folder, 0o700);
      errors.mockRestore();
    }
  });

  it("never follows into a file the owner wrote for the project", async () => {
    const { dir, service, at, put } = await setup();
    await service.applyPreferences(texts);
    await put(at("brain/strategy.md", second), "own strategy");
    await service.reconcile();
    await put(at("brain/strategy.md"), "changed");
    await service.reconcile();
    expect(
      await readFile(join(dir, at("brain/strategy.md", second)), "utf8"),
    ).toBe("own strategy");
  });
});

describe("exclusion", () => {
  it("survives edits, renames and lost files until included again", async () => {
    const { dir, service, at, put, only } = await setup();
    await put(at("knowledge/a.md"), "---\nid: a\n---\none");
    await service.reconcile();
    const { id } = await only();
    expect(await service.exclude(id, second)).toBe(false);
    expect(await service.exclude(id, first)).toBe(true);
    expect(await service.open(id, first)).toBeNull();

    await put(at("knowledge/a.md"), "---\nid: a\n---\ntwo");
    await service.reconcile();
    await rename(
      join(dir, at("knowledge/a.md")),
      join(dir, at("knowledge/b.md")),
    );
    await service.reconcile();
    expect(await only()).toMatchObject({
      status: "excluded",
      path: at("knowledge/b.md"),
    });

    expect(await service.include(id, second)).toBe(false);
    expect(await service.include(id, first)).toBe(true);
    expect(await only()).toMatchObject({ id, status: "active" });
    expect((await service.open(id, first))?.content).toContain("two");
  });

  it("does not let a new file take an excluded document's path", async () => {
    const { dir, service, at, only } = await setup();
    const input = {
      projectId: first,
      scope: "project" as const,
      path: "knowledge/a.md",
      content: "one",
    };
    const made = await service.create(input);
    if (made.status !== "saved") throw new Error(made.status);
    await service.exclude(made.document.id, first);
    await unlink(join(dir, at("knowledge/a.md")));
    expect(await service.create(input)).toEqual({ status: "exists" });
    await service.reconcile();
    expect((await only()).status).toBe("excluded");
  });
});

describe("exclusion and conflicts", () => {
  it("stays excluded while held, and include does not end the conflict", async () => {
    const { service, at, put, only } = await setup();
    const text = "---\nid: a\n---\none";
    await put(at("knowledge/a.md"), text);
    await service.reconcile();
    const { id } = await only();
    await service.exclude(id, first);

    await put(at("knowledge/copy.md"), text);
    await service.reconcile();
    await service.reconcile();
    expect((await only()).status).toBe("excluded");

    expect(await service.include(id, first)).toBe(true);
    expect((await only()).status).toBe("conflict");
    expect(await service.open(id, first)).toBeNull();
  });
});

describe("one bad file", () => {
  const badTitle = '---\ntitle: "a\\u0000b"\n---\ntext';

  it("is listed while every other file is recorded and editable", async () => {
    const { store, service, at, put } = await setup();
    await put(at("knowledge/git~1/refused.md"), "refused by the history");
    await put(at("knowledge/nul.md"), badTitle);
    await put(at("knowledge/good.md"), "good");
    await service.reconcile();
    const all = await store.list(workspaceId);
    expect(all.map((d) => d.path)).toEqual([at("knowledge/good.md")]);
    const problems = await store.listProblems(workspaceId);
    expect(problems).toContainEqual({
      path: at("knowledge/git~1/refused.md"),
      reason: "refused_by_history",
    });
    expect(problems).toContainEqual({
      path: at("knowledge/nul.md"),
      reason: "unstorable_title",
    });
    const saved = await service.save({
      id: all[0]!.id,
      projectId: first,
      content: "better",
      expectedRevision: all[0]!.currentRevision,
    });
    expect(saved.status).toBe("saved");
  });

  it("makes a document unavailable when moved to a refused name", async () => {
    const { dir, service, at, put, only } = await setup();
    await put(at("knowledge/a.md"), "one");
    await service.reconcile();
    await mkdir(join(dir, at("knowledge/git~1")));
    const moved = join(dir, at("knowledge/git~1/a.md"));
    await rename(join(dir, at("knowledge/a.md")), moved);
    await service.reconcile();
    expect((await only()).status).toBe("conflict");
    await rename(moved, join(dir, at("knowledge/a.md")));
    await service.reconcile();
    expect((await only()).status).toBe("active");
  });

  it("is refused before the app writes it", async () => {
    const { dir, service, at, put, only } = await setup();
    await put(at("knowledge/a.md"), "one");
    await service.reconcile();
    const { id, currentRevision } = await only();
    await mkdir(join(dir, at("knowledge/git~1")));
    const input = { id, projectId: first, expectedRevision: currentRevision };
    await expect(
      service.rename({ ...input, to: "knowledge/git~1/a.md" }),
    ).rejects.toMatchObject({ code: "refused_by_history" });
    await expect(
      service.save({ ...input, content: badTitle }),
    ).rejects.toMatchObject({ code: "unstorable_title" });
    expect(await readFile(join(dir, at("knowledge/a.md")), "utf8")).toBe("one");
  });

  it("leaves the file alone when the history refuses the save", async () => {
    const { dir, service, at, put, only } = await setup();
    await put(at("knowledge/a.md"), "one");
    await service.reconcile();
    const { id, currentRevision } = await only();
    const objects = join(dir, ".founderos/history.git/objects");
    await rename(objects, join(dir, "elsewhere"));
    await symlink(join(dir, "elsewhere"), objects);
    await expect(
      service.save({
        id,
        projectId: first,
        content: "two",
        expectedRevision: currentRevision,
      }),
    ).rejects.toMatchObject({ code: "unsafe_file" });
    expect(await readFile(join(dir, at("knowledge/a.md")), "utf8")).toBe("one");
  });

  it("is refused when only the spelling of a name changes to it", async () => {
    const { dir, service, at, put, only } = await setup();
    // A dotless i counts as the same name, so the file is found under it.
    const name = "g\u0131t~1:n.md";
    await put(at(`knowledge/${name}`), "one");
    await service.reconcile();
    const { id, currentRevision } = await only();
    await expect(
      service.rename({
        id,
        projectId: first,
        expectedRevision: currentRevision,
        to: "knowledge/git~1:n.md",
      }),
    ).rejects.toMatchObject({ code: "refused_by_history" });
    expect(await readdir(join(dir, at("knowledge")))).toEqual([name]);
  });

  it("is refused when assigning a file with a refused name", async () => {
    const { dir, service, put } = await setup();
    await put("git~1:n.md", "loose");
    await service.reconcile();
    await expect(
      service.assign({ projectId: first, path: "git~1:n.md", folder: "inbox" }),
    ).rejects.toMatchObject({ code: "refused_by_history" });
    expect(await readFile(join(dir, "git~1:n.md"), "utf8")).toBe("loose");
  });

  it("is refused when completing a move, which keeps both names", async () => {
    const { dir, service, at, put } = await setup();
    const usable = at("knowledge/a.md");
    const refused = at("knowledge/git~1/a.md");
    await put(usable, "one");
    await service.reconcile();
    await mkdir(join(dir, at("knowledge/git~1")));
    await link(join(dir, usable), join(dir, refused));
    await service.reconcile();
    await expect(
      service.complete({ projectId: first, path: refused }),
    ).rejects.toMatchObject({ code: "refused_by_history" });
    expect(await readdir(join(dir, at("knowledge")))).toContain("a.md");
    expect(await service.complete({ projectId: first, path: usable })).toEqual({
      status: "completed",
    });
  });

  it("does not let a copy take over, and lists the file once", async () => {
    const { store, service, at, put, only } = await setup();
    await put(at("knowledge/a.md"), "---\nid: same\n---\none");
    await service.reconcile();
    const { id } = await only();
    const bad = '---\nid: same\ntitle: "a\\u0000b"\n---\none';
    await put(at("knowledge/a.md"), bad);
    await service.reconcile();
    const rows = async () =>
      (await store.listProblems(workspaceId))
        .filter((row) => row.path === at("knowledge/a.md"))
        .map((row) => row.reason);
    expect(await rows()).toEqual(["unstorable_title"]);

    await put(at("knowledge/copy.md"), "---\nid: same\n---\ncopy");
    await service.reconcile();
    expect(await only()).toMatchObject({
      id,
      path: at("knowledge/a.md"),
      status: "conflict",
    });
  });
});
