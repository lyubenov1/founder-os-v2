import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDocumentService,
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

async function setup() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "documents-")));
  created.push(dir);
  await mkdir(join(dir, "brain"));
  let interrupt: ReconcileStep | undefined;
  let during: (() => Promise<void>) | undefined;
  const store = memoryStore();
  let failing = false;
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
  const service = createDocumentService({
    ...options,
    store: {
      ...store,
      apply: (id, changes) => {
        if (failing && changes.length > 0) {
          return Promise.reject(new Error("interrupted"));
        }
        return store.apply(id, changes);
      },
      list: async (id) => {
        const found = await store.list(id);
        await during?.();
        return found;
      },
    },
  });
  const at = (path: string, project = first) => `projects/${project}/${path}`;
  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  };
  const move = async (from: string, to: string) => {
    await mkdir(dirname(join(dir, to)), { recursive: true });
    await rename(join(dir, from), join(dir, to));
  };
  const make = async (path: string, content: string, project = first) => {
    const made = await service.create({
      projectId: project,
      scope: "project",
      path,
      content,
    });
    if (made.status !== "saved") throw new Error(made.status);
    return made.document;
  };
  const record = async (id: string) => (await store.get(workspaceId, id))!;
  const activeIn = async (project: string) =>
    (await store.list(workspaceId))
      .filter(
        (d) =>
          d.status === "active" &&
          d.scope.kind === "project" &&
          d.scope.projectId === project,
      )
      .map((d) => d.path);
  return {
    dir,
    store,
    service,
    at,
    put,
    move,
    make,
    record,
    activeIn,
    records: (other: ReturnType<typeof memoryStore>) =>
      createDocumentService({ ...options, store: other }),
    interruptAt: (step?: ReconcileStep | "records") => {
      failing = step === "records";
      interrupt = step === "records" ? undefined : step;
    },
    onList: (work?: () => Promise<void>) => (during = work),
  };
}

const strategy = "brain/strategy.md";

describe("a document in conflict", () => {
  it.each([
    ["with a front matter ID", "---\nid: s1\n---\nsecret"],
    ["without one", "secret"],
  ])("cannot be replaced by creating at its path, %s", async (_n, content) => {
    const { service, at, make, move, record, activeIn, put } = await setup();
    const { id } = await make(strategy, content);
    await move(at(strategy), at(strategy, second));
    // Before any scan has seen the move.
    expect(
      await service.create({
        projectId: first,
        scope: "project",
        path: strategy,
        content: "new",
      }),
    ).toEqual({ status: "conflict" });
    await service.reconcile();
    expect((await record(id)).status).toBe("conflict");
    expect(await activeIn(second)).toEqual([]);
    // Still refused when the file reappears.
    await put(at(strategy), "new");
    await service.reconcile();
    expect((await record(id)).status).toBe("conflict");
    expect(await activeIn(second)).toEqual([]);
  });

  it("stays listed when the other copy changes or disappears", async () => {
    const { dir, service, store, at, make, move, put, record, activeIn } =
      await setup();
    const { id } = await make("brain/a.md", "secret");
    await move(at("brain/a.md"), at("brain/a.md", second));
    await service.reconcile();
    await put(at("brain/a.md", second), "secret, edited");
    await service.reconcile();
    await service.reconcile();
    expect((await record(id)).status).toBe("conflict");
    expect(await activeIn(second)).toEqual([]);
    expect(await store.listProblems(workspaceId)).toContainEqual({
      path: at("brain/a.md"),
      reason: expect.any(String) as string,
    });
    await unlink(join(dir, at("brain/a.md", second)));
    await service.reconcile();
    expect((await record(id)).status).toBe("conflict");
    expect(await service.open(id, first)).toBeNull();
  });

  it("ends only when the owner resolves it", async () => {
    const { service, at, make, move, record, activeIn } = await setup();
    const { id } = await make("brain/a.md", "secret");
    await move(at("brain/a.md"), at("brain/a.md", second));
    await service.reconcile();
    await move(at("brain/a.md", second), at("brain/a.md"));
    await service.reconcile();
    expect((await record(id)).status).toBe("conflict");
    expect(
      await service.resolve({ id, projectId: second, locations: [] }),
    ).toEqual({
      status: "not_found",
    });
    const locations = (await service.conflictLocations()).get(id) ?? [];
    expect(await service.resolve({ id, projectId: first, locations })).toEqual({
      status: "resolved",
    });
    expect((await record(id)).status).toBe("active");
    expect(await activeIn(second)).toEqual([]);
  });

  it("releases the other copy to its project once resolved", async () => {
    const { service, at, make, move, record, activeIn } = await setup();
    const { id } = await make("brain/a.md", "secret");
    await move(at("brain/a.md"), at("brain/a.md", second));
    await service.reconcile();
    const locations = (await service.conflictLocations()).get(id) ?? [];
    await service.resolve({ id, projectId: first, locations });
    expect((await record(id)).status).toBe("missing");
    expect(await activeIn(second)).toEqual([at("brain/a.md", second)]);
  });
});

describe("copying preferences", () => {
  it("reads only an active record of the source", async () => {
    const { service, at, make, put, activeIn } = await setup();
    await make(strategy, "---\nid: s1\n---\nsecret");
    await put(at("brain/twin.md"), "---\nid: s1\n---\nother");
    expect(await service.copyPreferences(second)).toEqual([]);
    await service.reconcile();
    expect(await activeIn(second)).toEqual([]);
  });

  it("copies without the source ID", async () => {
    const { dir, service, at, make, activeIn } = await setup();
    await make(strategy, "---\nid: s1\ntitle: Mine\n---\nbody\n");
    expect(
      (await service.copyPreferences(second)).map(({ file }) => file),
    ).toEqual([strategy]);
    await service.reconcile();
    expect(await readFile(join(dir, at(strategy, second)), "utf8")).toBe(
      "---\ntitle: Mine\n---\nbody\n",
    );
    expect(await activeIn(first)).toEqual([at(strategy)]);
    expect(await activeIn(second)).toEqual([at(strategy, second)]);
  });
});

describe("interrupted moves", () => {
  it("lets the owner complete a rename", async () => {
    const { dir, service, at, make, record } = await setup();
    const { id } = await make("knowledge/a.md", "one");
    await link(
      join(dir, at("knowledge/a.md")),
      join(dir, at("knowledge/b.md")),
    );
    await service.reconcile();
    expect(
      await service.complete({ projectId: second, path: at("knowledge/b.md") }),
    ).toEqual({ status: "not_found" });
    expect(await service.interrupted()).toEqual([
      at("knowledge/a.md"),
      at("knowledge/b.md"),
    ]);
    expect(
      await service.complete({ projectId: first, path: at("knowledge/b.md") }),
    ).toEqual({ status: "completed" });
    await expect(stat(join(dir, at("knowledge/a.md")))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await record(id)).toMatchObject({
      status: "active",
      path: at("knowledge/b.md"),
    });
  });

  it("lets the owner complete an assign", async () => {
    const { dir, service, at, put, activeIn } = await setup();
    await put("knowledge/old.md", "old");
    await mkdir(join(dir, at("knowledge")), { recursive: true });
    await link(
      join(dir, "knowledge/old.md"),
      join(dir, at("knowledge/old.md")),
    );
    await service.reconcile();
    expect(
      await service.complete({
        projectId: first,
        path: at("knowledge/old.md"),
      }),
    ).toEqual({ status: "completed" });
    expect(await activeIn(first)).toEqual([at("knowledge/old.md")]);
  });
});

describe("history", () => {
  it("keeps identity after a rename there and back", async () => {
    const { service, make, records } = await setup();
    const { id, currentRevision: expectedRevision } = await make(
      "knowledge/a.md",
      "one",
    );
    const input = { id, projectId: first, expectedRevision };
    await service.rename({ ...input, to: "knowledge/b.md" });
    await service.rename({ ...input, to: "knowledge/a.md" });
    const rebuilt = memoryStore();
    await records(rebuilt).reconcile();
    expect((await rebuilt.list(workspaceId)).map((d) => d.id)).toEqual([id]);
  });

  it("shows the history of a missing document", async () => {
    const { dir, service, at, make, record } = await setup();
    const { id } = await make("knowledge/a.md", "one");
    await unlink(join(dir, at("knowledge/a.md")));
    await service.reconcile();
    expect((await record(id)).status).toBe("missing");
    expect(await service.revisionContent(id, first, 1)).toBe("one");
    expect(await service.revisionContent(id, second, 1)).toBeNull();
  });
});

describe("interrupted edits and concurrent scans", () => {
  it.each(["history", "records"] as const)(
    "completes create, save and rename interrupted at %s",
    async (step) => {
      const { service, store, at, record, interruptAt } = await setup();
      const file = {
        projectId: first,
        scope: "project" as const,
        path: "knowledge/a.md",
        content: "one",
      };
      interruptAt(step);
      await expect(service.create(file)).rejects.toThrow("interrupted");
      interruptAt();
      await service.reconcile();
      const [made] = await store.list(workspaceId);
      const { id } = made!;
      const input = {
        id,
        projectId: first,
        expectedRevision: made!.currentRevision,
      };
      interruptAt(step);
      await expect(service.save({ ...input, content: "two" })).rejects.toThrow(
        "interrupted",
      );
      interruptAt();
      await service.reconcile();
      const saved = await record(id);
      interruptAt(step);
      await expect(
        service.rename({
          ...input,
          expectedRevision: saved.currentRevision,
          to: "knowledge/b.md",
        }),
      ).rejects.toThrow("interrupted");
      interruptAt();
      await service.reconcile();
      expect(await record(id)).toMatchObject({
        status: "active",
        path: at("knowledge/b.md"),
      });
      expect(await store.revisions(id)).toHaveLength(2);
    },
  );

  it("completes an assign interrupted before it was recorded", async () => {
    const { service, put, activeIn, at, interruptAt } = await setup();
    await put("knowledge/old.md", "old");
    await service.reconcile();
    interruptAt("records");
    await expect(
      service.assign({
        projectId: first,
        path: "knowledge/old.md",
        folder: "knowledge",
      }),
    ).rejects.toThrow("interrupted");
    interruptAt();
    await service.reconcile();
    expect(await activeIn(first)).toEqual([at("knowledge/old.md")]);
  });

  it("does not record stale bytes when a file is edited during a scan", async () => {
    const { service, store, at, make, put, record, onList } = await setup();
    const { id } = await make("knowledge/a.md", "one");
    await put(at("knowledge/a.md"), "two");
    onList(async () => {
      onList();
      await put(at("knowledge/a.md"), "three");
    });
    await service.reconcile();
    await service.reconcile();
    expect((await record(id)).status).toBe("active");
    expect((await service.open(id, first))?.content).toBe("three");
    expect(await service.revisionContent(id, first, 1)).toBe("one");
    expect((await store.revisions(id)).length).toBeGreaterThan(1);
  });
});

describe("an owner write after an unscanned move", () => {
  async function moved() {
    const context = await setup();
    const { at, make, move } = context;
    const a = await make("knowledge/a.md", "secret");
    const b = await make("knowledge/b.md", "other");
    await move(at("knowledge/a.md"), at("knowledge/a.md", second));
    const edit = {
      id: b.id,
      projectId: first,
      expectedRevision: b.currentRevision,
    };
    return { ...context, a: a.id, edit };
  }

  it("does not rename over the moved document", async () => {
    const { service, a, edit, record, activeIn } = await moved();
    expect(await service.rename({ ...edit, to: "knowledge/a.md" })).toEqual({
      status: "conflict",
    });
    await service.reconcile();
    expect((await record(a)).status).toBe("conflict");
    expect(await activeIn(second)).toEqual([]);
  });

  it("records the conflict before saving another document", async () => {
    const { service, a, edit, record } = await moved();
    await service.save({ ...edit, content: "changed" });
    expect((await record(a)).status).toBe("conflict");
  });

  it("sees the conflict before resolving it", async () => {
    const { service, a } = await moved();
    expect(
      await service.resolve({ id: a, projectId: first, locations: [] }),
    ).toEqual({ status: "changed" });
  });

  it("sees an interrupted rename before completing it", async () => {
    const { dir, service, a, at, record } = await moved();
    await link(
      join(dir, at("knowledge/b.md")),
      join(dir, at("knowledge/c.md")),
    );
    expect(
      await service.complete({ projectId: first, path: at("knowledge/c.md") }),
    ).toEqual({ status: "completed" });
    expect((await record(a)).status).toBe("conflict");
  });
});

describe("a held location", () => {
  it("is not assigned", async () => {
    const { dir, service, at, make, move, activeIn } = await setup();
    await make("knowledge/a.md", "secret");
    await move(at("knowledge/a.md"), "knowledge/a.md");
    expect(
      await service.assign({
        projectId: second,
        path: "knowledge/a.md",
        folder: "knowledge",
      }),
    ).toEqual({ status: "conflict" });
    expect(await readFile(join(dir, "knowledge/a.md"), "utf8")).toBe("secret");
    expect(await activeIn(second)).toEqual([]);
  });

  it("is released only if resolve names every one", async () => {
    const { service, at, make, move, put, record, activeIn } = await setup();
    const { id } = await make("knowledge/a.md", "secret");
    await move(at("knowledge/a.md"), at("knowledge/a.md", second));
    await service.reconcile();
    const seen = [at("knowledge/a.md", second)];
    expect((await service.conflictLocations()).get(id)).toEqual(seen);
    await put(at("inbox/a.md", second), "secret");
    const input = { id, projectId: first, locations: seen };
    expect(await service.resolve(input)).toEqual({ status: "changed" });
    expect((await record(id)).status).toBe("conflict");
    expect(await activeIn(second)).toEqual([]);
    expect(
      await service.resolve({
        ...input,
        locations: (await service.conflictLocations()).get(id)!,
      }),
    ).toEqual({ status: "resolved" });
  });
});
