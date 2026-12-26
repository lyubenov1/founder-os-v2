import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createConversationStore,
  createDocumentService,
  createDocumentStore,
  createKnowledgeService,
  createProjectStore,
  textHash,
  UNVERIFIED_LABEL,
  type DocumentService,
  type KnowledgeService,
  type ProposalDraft,
  type ProposalOutcome,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  runMigrations,
  schema,
  type Database,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { createOwnerStore, localWebConfig } from "@founderos/security";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { browserMessage, createRedactor } from "../src/chat/projection";
import { csrfHeader } from "../src/csrf";
import { createKnowledgeApi } from "../src/knowledge/api";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3027" });
const workspace = { id: randomUUID(), dir: "" };
const second = randomUUID();
let first: string;
let db: Database;
let pool: ReturnType<typeof createPool>;
let service: DocumentService;
let knowledge: KnowledgeService;
let api: ReturnType<typeof createKnowledgeApi>;
let cookie: string;
let reply: string;
let question: string;
let teardown: (() => Promise<void>) | undefined;
/** Runs once between the last check of a change and its write. */
let beforeWrite: (() => Promise<unknown>) | null = null;
/** Makes the next document write fail, before or after it happens. */
let fault: "before" | "after" | null = null;
/** Stops the next write after the file, before history and records. */
let crash = false;

/** A folder the chat never shows. */
const PRIVATE_FOLDER = "/srv/private-notes";
const redact = createRedactor([PRIVATE_FOLDER]);

const REPLY = "Customers ask for exports.\nThey prefer CSV.";

beforeAll(async () => {
  const fixture = await createTestDatabase();
  pool = createPool(fixture.config, {
    applicationName: "founderos-test-knowledge",
    max: 10,
  });
  await runMigrations(pool);
  db = createDatabase(pool);
  teardown = async () => {
    await pool.end();
    await fixture.drop();
  };
  const owners = createOwnerStore(db);
  const session = await owners.redeemCode(await owners.issueCode());
  if (!session) throw new Error("Sign-in failed.");
  cookie = `${config.cookieName}=${session.token}`;
  workspace.dir = await realpath(await mkdtemp(join(tmpdir(), "knowledge-")));
  await mkdir(join(workspace.dir, "brain"));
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
  service = createDocumentService({
    workspace,
    store,
    projects: () => projects.listProjects(workspace.id),
    onStep: (step) => {
      if (step !== "history" || !crash) return;
      crash = false;
      throw new Error("Process stopped.");
    },
  });
  async function faulty<T>(write: () => Promise<T>) {
    const first = beforeWrite;
    beforeWrite = null;
    await first?.();
    const now = fault;
    fault = null;
    if (now === "before") throw new Error("Disk full.");
    const result = await write();
    if (now === "after") throw new Error("Connection lost.");
    return result;
  }
  knowledge = createKnowledgeService({
    db,
    workspaceId: workspace.id,
    workspaceDir: workspace.dir,
    store,
    redact,
    documents: {
      ...service,
      save: (input) => faulty(() => service.save(input)),
      create: (input) => faulty(() => service.create(input)),
    },
  });
  api = createKnowledgeApi({
    config,
    owners: () => owners,
    projects: () => projects,
    workspace: () => Promise.resolve(workspace),
    knowledge: () => knowledge,
  });

  const made = await createConversationStore(db).createConversation({
    title: "Research",
    projectId: first,
  });
  if (made.status !== "created") throw new Error(made.reason);
  question = randomUUID();
  reply = randomUUID();
  for (const [id, role, content, position] of [
    [question, "user", "What do customers ask for?", 1],
    [reply, "assistant", REPLY, 2],
  ] as const) {
    await db.insert(schema.messages).values({
      id,
      conversationId: made.conversation.id,
      branchId: made.branch.id,
      position,
      role,
      status: "completed",
      content,
      completedAt: new Date(),
    });
  }
});

afterAll(async () => {
  await teardown?.();
  if (workspace.dir) await rm(workspace.dir, { recursive: true, force: true });
});

async function document(name: string, content: string, project = first) {
  const made = await service.create({
    projectId: project,
    scope: "project",
    path: `knowledge/${name}.md`,
    content,
  });
  if (made.status !== "saved") throw new Error(made.status);
  return made.document;
}

const text = (path: string) => readFile(join(workspace.dir, path), "utf8");

const draft = (
  target: ProposalDraft["target"],
  value = "They prefer CSV.",
): ProposalDraft => ({ text: value, kind: "fact", reason: "", target });

const newDocument = (name: string) =>
  ({
    mode: "create",
    scope: "project",
    path: `knowledge/${name}.md`,
    title: name,
  }) as const;

async function propose(
  input: ProposalDraft,
  source: Parameters<KnowledgeService["create"]>[1]["source"] = {
    messageId: reply,
  },
) {
  const made = await knowledge.create(first, {
    ...input,
    id: randomUUID(),
    source,
  });
  if (!made.ok) throw new Error(made.code);
  return made.id;
}

async function shown(id: string) {
  const found = (await knowledge.detail(first, id))!;
  return {
    version: found.version,
    textSha256: found.textSha256,
    path: found.target.path,
    expectedRevision: found.target.expectedRevision,
  };
}

const approve = async (id: string): Promise<ProposalOutcome> =>
  knowledge.approve(first, id, await shown(id), "ok");

const code = (outcome: ProposalOutcome) =>
  outcome.ok ? outcome.state : outcome.code;

const revisions = async (documentId: string) =>
  (await createDocumentStore(db).revisions(documentId)).length;

function request(path: string, project: string, body?: unknown) {
  return new Request(`${config.origin}${path}?project=${project}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      host: config.host,
      origin: config.origin,
      cookie,
      [csrfHeader]: "1",
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("reviewed knowledge changes", () => {
  it("writes nothing before approval, then marks model text", async () => {
    const id = await propose(draft(newDocument("exports")));
    const path = `projects/${first}/knowledge/exports.md`;
    await expect(text(path)).rejects.toThrow();
    const review = (await knowledge.detail(first, id))!;
    expect(review).toMatchObject({ author: "model", state: "proposed" });

    expect(code(await approve(id))).toBe("applied");
    expect(await text(path)).toBe(review.after);
    expect(await text(path)).toContain(
      `${UNVERIFIED_LABEL}\n\nThey prefer CSV.`,
    );

    // Undo excludes the new document and keeps its file.
    expect(code(await knowledge.undo(first, id))).toBe("undone");
    expect(await text(path)).toBe(review.after);
    expect((await createDocumentStore(db).list(workspace.id))[0]?.status).toBe(
      "excluded",
    );
  });

  it("accepts only text that is in the source", async () => {
    const made = await knowledge.create(first, {
      id: randomUUID(),
      ...draft(newDocument("invented"), "Invented."),
      source: { messageId: reply },
    });
    expect(code(made)).toBe("text_not_in_source");
  });

  it("binds approval to the version that was shown", async () => {
    const note = await document("versions", "# Notes\n\nOld line.\n");
    const target = {
      mode: "replace",
      scope: "project",
      documentId: note.id,
      passage: "Old line.",
    } as const;
    const id = await propose(draft(target), { messageId: reply });
    const old = await shown(id);
    expect(
      code(await knowledge.edit(first, id, 1, draft(target, "Edited."))),
    ).toBe("proposed");
    expect(code(await knowledge.approve(first, id, old, ""))).toBe(
      "review_outdated",
    );
    const next = await shown(id);
    expect(next.textSha256).toBe(textHash("Edited."));
    expect(
      code(
        await knowledge.approve(
          first,
          id,
          { ...next, textSha256: old.textSha256 },
          "",
        ),
      ),
    ).toBe("review_outdated");
    expect(await text(note.path)).toContain("Old line.");

    expect(code(await approve(id))).toBe("applied");
    expect(await text(note.path)).toContain("Edited.");
    expect(code(await knowledge.undo(first, id))).toBe("undone");
    expect(await text(note.path)).toBe("# Notes\n\nOld line.\n");
  });

  it("needs a new review after the target changed", async () => {
    const note = await document("changing", "First.\n");
    const target = {
      mode: "append",
      scope: "project",
      documentId: note.id,
    } as const;
    const id = await propose(draft(target));
    const seen = await shown(id);
    await service.save({
      id: note.id,
      projectId: first,
      content: "Owner edit.\n",
      expectedRevision: note.currentRevision,
    });
    expect(code(await knowledge.approve(first, id, seen, ""))).toBe(
      "conflicted",
    );
    expect(await text(note.path)).toBe("Owner edit.\n");
    expect(code(await approve(id))).toBe("wrong_state");

    expect(code(await knowledge.edit(first, id, 1, draft(target)))).toBe(
      "proposed",
    );
    expect(code(await approve(id))).toBe("applied");
    expect(await text(note.path)).toContain("Owner edit.\n");

    // A later edit is not overwritten by undo.
    const saved = (await createDocumentStore(db).get(workspace.id, note.id))!;
    await service.save({
      id: note.id,
      projectId: first,
      content: "Later.\n",
      expectedRevision: saved.currentRevision,
    });
    expect(code(await knowledge.undo(first, id))).toBe("changed_since");
    expect(await text(note.path)).toBe("Later.\n");
  });

  it.each(["before", "after"] as const)(
    "retries a write that failed %s it landed, writing once",
    async (when) => {
      const note = await document(`retry-${when}`, "Start.\n");
      const id = await propose(
        draft({ mode: "append", scope: "project", documentId: note.id }),
      );
      fault = when;
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(code(await approve(id))).toBe("write_failed");
      expect(logged.mock.calls).toEqual([
        ["Applying a reviewed change failed.", "Error"],
      ]);
      logged.mockRestore();
      expect((await knowledge.detail(first, id))!.state).toBe("approved");
      expect(code(await knowledge.apply(first, id))).toBe("applied");
      expect(code(await knowledge.apply(first, id))).toBe("applied");
      expect(await revisions(note.id)).toBe(2);
      expect((await text(note.path)).split("They prefer CSV.")).toHaveLength(2);
    },
  );

  it("creates one document when a create is retried", async () => {
    const id = await propose(draft(newDocument("once")));
    fault = "after";
    expect(code(await approve(id))).toBe("write_failed");
    expect(code(await knowledge.apply(first, id))).toBe("applied");
    const path = `projects/${first}/knowledge/once.md`;
    const found = (await createDocumentStore(db).list(workspace.id)).filter(
      (item) => item.path === path,
    );
    expect(found).toHaveLength(1);
    expect(await revisions(found[0]!.id)).toBe(1);
  });

  it("shares an exact excerpt without naming its source", async () => {
    const note = await document("private-plan", "Alpha.\nShare me.\nOmega.\n");
    const source = { documentId: note.id, sha256: note.currentRevision };
    const target = {
      mode: "create",
      scope: "owner",
      path: "brain/founder.md",
      title: "Owner profile",
    } as const;
    const id = await propose(draft(target, "Share me."), source);
    expect(
      code(await knowledge.edit(first, id, 1, draft(target, "Changed."))),
    ).toBe("text_not_in_source");
    expect(code(await approve(id))).toBe("applied");
    const shared = await text("brain/founder.md");
    expect(shared).toContain("Share me.");
    expect(shared).not.toContain("private-plan");
    expect(shared).not.toContain(first);
    await service.save({
      id: note.id,
      projectId: first,
      content: "Rewritten.\n",
      expectedRevision: note.currentRevision,
    });
    expect(await text("brain/founder.md")).toBe(shared);

    // A chat message cannot go straight to the shared profile.
    const direct = await knowledge.create(first, {
      id: randomUUID(),
      ...draft(target),
      source: { messageId: reply },
    });
    expect(code(direct)).toBe("invalid_target");
  });

  const append = (documentId: string) =>
    ({ mode: "append", scope: "project", documentId }) as const;

  it("never writes again after the change was later reverted", async () => {
    const note = await document("reverted", "Base.\n");
    const id = await propose(draft(append(note.id)));
    fault = "after";
    expect(code(await approve(id))).toBe("write_failed");
    const saved = (await createDocumentStore(db).get(workspace.id, note.id))!;
    await service.save({
      id: note.id,
      projectId: first,
      content: "Base.\n",
      expectedRevision: saved.currentRevision,
    });
    expect(code(await knowledge.apply(first, id))).toBe("applied");
    expect(await text(note.path)).toBe("Base.\n");
    expect((await knowledge.detail(first, id))!.laterChanged).toBe(true);
    expect(code(await knowledge.undo(first, id))).toBe("changed_since");
  });

  it("recovers a write that stopped before it was recorded", async () => {
    const note = await document("crashed", "Base.\n");
    const id = await propose(draft(append(note.id)));
    crash = true;
    expect(code(await approve(id))).toBe("write_failed");
    expect(await text(note.path)).toContain("They prefer CSV.");
    expect(await revisions(note.id)).toBe(1);
    expect(code(await knowledge.reject(first, id, 1, ""))).toBe("wrong_state");
    expect((await knowledge.detail(first, id))!.state).toBe("applied");
    expect(await revisions(note.id)).toBe(2);
    expect(code(await knowledge.undo(first, id))).toBe("undone");
    expect(await text(note.path)).toBe("Base.\n");
  });

  it("says the text is there when an unrecorded write was edited", async () => {
    const note = await document("edited", "Base.\n");
    const id = await propose(draft(append(note.id)));
    crash = true;
    expect(code(await approve(id))).toBe("write_failed");
    const file = join(workspace.dir, note.path);
    await writeFile(file, `${await text(note.path)}Mine.\n`);
    expect(code(await knowledge.apply(first, id))).toBe("conflicted");
    expect((await knowledge.detail(first, id))!.alreadyPresent).toBe(true);
  });

  it("labels anything from a document that received model text", async () => {
    const note = await document("mixed", "Owner line.\n");
    const source = async () => {
      const now = (await createDocumentStore(db).get(workspace.id, note.id))!;
      return { documentId: note.id, sha256: now.currentRevision };
    };
    const author = async (id: string) =>
      (await knowledge.detail(first, id))!.author;
    const early = await propose(
      draft(newDocument("early"), "Owner line."),
      await source(),
    );
    expect(await author(early)).toBe("owner");

    const model = await propose(draft(append(note.id)));
    // Approved but never recorded still counts.
    fault = "before";
    expect(code(await approve(model))).toBe("write_failed");

    // The label is decided again at approval, and shown before it is used.
    expect(code(await approve(early))).toBe("review_outdated");
    expect(await author(early)).toBe("model");

    expect(code(await knowledge.apply(first, model))).toBe("applied");
    expect(code(await knowledge.undo(first, model))).toBe("undone");
    const late = await propose(
      draft(newDocument("late"), "Owner line."),
      await source(),
    );
    expect(await author(late)).toBe("model");
    const shared = await propose(
      draft(
        {
          mode: "append",
          scope: "owner",
          documentId: (await createDocumentStore(db).list(workspace.id)).find(
            (item) => item.path === "brain/founder.md",
          )!.id,
        },
        "Owner line.",
      ),
      await source(),
    );
    expect((await knowledge.detail(first, shared))!.after).toContain(
      `${UNVERIFIED_LABEL}\n\nOwner line.`,
    );
    expect(
      code(await knowledge.edit(first, late, 1, draft(newDocument("late2")))),
    ).toBe("proposed");
    expect(await author(late)).toBe("model");
  });

  it("keeps the label for a preference copied to another project", async () => {
    const path = "brain/strategy.md";
    const third = randomUUID();
    const project = { id: third, workspaceId: workspace.id, name: "Third" };
    expect((await createProjectStore(db).createProject(project)).status).toBe(
      "created",
    );
    const made = await service.create({
      projectId: first,
      scope: "project",
      path,
      content: "Owner line.\n",
    });
    if (made.status !== "saved") throw new Error(made.status);
    const model = await propose(draft(append(made.document.id)));
    expect(code(await approve(model))).toBe("applied");
    // After an edit the copy shares no revision with the source.
    const file = join(workspace.dir, made.document.path);
    await writeFile(file, "Owner line.\nThey prefer CSV, reworded.\n");
    await service.reconcile();
    expect(
      (await service.copyPreferences(third)).map(({ file }) => file),
    ).toContain(path);
    const copy = (await createDocumentStore(db).list(workspace.id)).find(
      (item) => item.path === `projects/${third}/${path}`,
    )!;
    const author = async (name: string) => {
      const id = randomUUID();
      const excerpt = await knowledge.create(third, {
        ...draft(newDocument(name), "They prefer CSV, reworded."),
        id,
        source: { documentId: copy.id, sha256: copy.currentRevision },
      });
      expect(excerpt.ok).toBe(true);
      return (await knowledge.detail(third, id))!.author;
    };
    expect(await author("excerpt")).toBe("model");
    // Also once the source has another name.
    await rename(file, join(workspace.dir, `projects/${first}/brain/plan.md`));
    await service.reconcile();
    expect(await author("excerpt-later")).toBe("model");
  });

  it("refuses at proposal time what could never be written", async () => {
    const make = async (input: ProposalDraft) =>
      code(
        await knowledge.create(first, {
          id: randomUUID(),
          ...input,
          source: { messageId: reply },
        }),
      );
    expect(
      await make(
        draft({
          ...newDocument("x"),
          path: "knowledge/sub/x.md",
        }),
      ),
    ).toBe("folder_missing");
    const big = await document("big", "a".repeat(1024 * 1024 - 4));
    expect(await make(draft(append(big.id)))).toBe("too_large");
  });

  it("matches LF text against a CRLF document", async () => {
    const note = await document("crlf", "One.\r\nTwo.\r\nThree.\r\n");
    const id = await propose(
      draft(
        {
          mode: "replace",
          scope: "project",
          documentId: note.id,
          passage: "One.\nTwo.",
        },
        "They prefer CSV.",
      ),
    );
    expect(code(await approve(id))).toBe("applied");
    expect(await text(note.path)).toContain("They prefer CSV.");
    const excerpt = await propose(draft(newDocument("lines"), "Three.\n"), {
      documentId: note.id,
      sha256: (await createDocumentStore(db).get(workspace.id, note.id))!
        .currentRevision,
    });
    expect((await knowledge.detail(first, excerpt))!.text).toBe("Three.\r\n");
  });

  it("reports one decision when two processes decide", async () => {
    const id = await propose(draft(newDocument("raced")));
    const other = createKnowledgeService({
      db,
      workspaceId: workspace.id,
      workspaceDir: workspace.dir,
      documents: service,
      store: createDocumentStore(db),
      redact,
    });
    const outcomes = await Promise.all([
      knowledge.reject(first, id, 1, ""),
      other.reject(first, id, 1, ""),
    ]);
    expect(outcomes.map(code).sort()).toEqual(["rejected", "wrong_state"]);
    await expect(
      pool.query(
        `UPDATE knowledge_proposals SET state = 'applied' WHERE id = '${id}'`,
      ),
    ).rejects.toThrow();
  });

  /** An approved create whose write never happened. */
  async function unwrittenCreate(name: string) {
    const id = await propose(draft(newDocument(name)));
    const content = (await knowledge.detail(first, id))!.after!;
    fault = "before";
    expect(code(await approve(id))).toBe("write_failed");
    return { id, content };
  }

  /** The same text, made by the owner. */
  async function twin(project: string, name: string, content: string) {
    const made = await document(name, content, project);
    return { ...made, content };
  }

  const stored = (id: string) => createDocumentStore(db).get(workspace.id, id);

  it.each([
    ["elsewhere in the project", () => first],
    ["in another project", () => second],
  ])("is not fooled by an identical document %s", async (where, project) => {
    const slug = where.replaceAll(" ", "-");
    const retried = await unwrittenCreate(`own-${slug}`);
    const other = await twin(project(), `twin-${slug}`, retried.content);
    expect(code(await knowledge.apply(first, retried.id))).toBe("applied");
    expect(await text(`projects/${first}/knowledge/own-${slug}.md`)).toBe(
      retried.content,
    );
    expect(code(await knowledge.undo(first, retried.id))).toBe("undone");
    expect((await stored(other.id))!.status).toBe("active");

    const rejected = await unwrittenCreate(`rejected-${slug}`);
    await twin(project(), `twin2-${slug}`, rejected.content);
    expect(code(await knowledge.reject(first, rejected.id, 1, ""))).toBe(
      "rejected",
    );
  });

  it.each(["retry", "reject"])(
    "leaves the owner's document at the same path on %s",
    async (action) => {
      const name = `taken-${action}`;
      const { id, content } = await unwrittenCreate(name);
      const mine = await twin(first, name, content);
      if (action === "retry") {
        expect(code(await knowledge.apply(first, id))).toBe("conflicted");
        expect((await knowledge.detail(first, id))!.events.at(-1)!.note).toBe(
          "path_taken",
        );
      } else {
        expect(code(await knowledge.reject(first, id, 1, ""))).toBe("rejected");
      }
      expect(code(await knowledge.undo(first, id))).toBe("wrong_state");
      expect((await stored(mine.id))!.status).toBe("active");
      expect(await text(mine.path)).toBe(content);
    },
  );

  it("does not claim a new file whose writing was never recorded", async () => {
    const id = await propose(draft(newDocument("unproven")));
    crash = true;
    expect(code(await approve(id))).toBe("write_failed");
    expect(code(await knowledge.apply(first, id))).toBe("conflicted");
    expect(code(await knowledge.undo(first, id))).toBe("wrong_state");
  });

  it("says when a rejected create left its file behind", async () => {
    const id = await propose(draft(newDocument("left-behind")));
    crash = true;
    expect(code(await approve(id))).toBe("write_failed");
    expect(code(await knowledge.reject(first, id, 1, ""))).toBe("rejected");
    expect((await knowledge.detail(first, id))!.leftBehind).toBe(true);
  });

  it("says when a rejected change left its text in the document", async () => {
    const note = await document("left-in-place", "Base.\n");
    const id = await propose(draft(append(note.id)));
    crash = true;
    expect(code(await approve(id))).toBe("write_failed");
    // An edit made before the write was recorded: it cannot be shown as ours.
    const file = join(workspace.dir, note.path);
    await writeFile(file, `${await text(note.path)}Mine.\n`);
    expect(code(await knowledge.reject(first, id, 1, ""))).toBe("rejected");
    expect((await knowledge.detail(first, id))!.leftBehind).toBe(true);

    // Without its text in the file there is nothing to say.
    const clean = await document("nothing-left", "Base.\n");
    const other = await propose(draft(append(clean.id)));
    fault = "before";
    expect(code(await approve(other))).toBe("write_failed");
    expect(code(await knowledge.reject(first, other, 1, ""))).toBe("rejected");
    expect((await knowledge.detail(first, other))!.leftBehind).toBe(false);
  });

  it("does not write to a path the document was renamed to", async () => {
    const note = await document("approved-path", "Base.\n");
    const id = await propose(draft(append(note.id)));
    beforeWrite = () =>
      service.rename({
        id: note.id,
        projectId: first,
        to: "knowledge/other-path.md",
        expectedRevision: note.currentRevision,
      });
    expect(code(await approve(id))).toBe("conflicted");
    expect(await text(`projects/${first}/knowledge/other-path.md`)).toBe(
      "Base.\n",
    );
    expect((await knowledge.detail(first, id))!.events.at(-1)!.note).toBe(
      "target_moved",
    );
  });

  it("offers and quotes a reply as the chat shows it", async () => {
    const row = (await db.select().from(schema.messages)).find(
      (item) => item.id === reply,
    );
    const content = `I read ${PRIVATE_FOLDER}/plan.md today.`;
    const message = { ...row!, id: randomUUID(), position: 9, content };
    await db.insert(schema.messages).values(message);
    const chat = browserMessage(message as never, redact).content;
    expect(chat).not.toContain(PRIVATE_FOLDER);

    const answer = await api.source(
      new Request(
        `${config.origin}/api/knowledge/source?project=${first}&message=${message.id}`,
        { headers: { host: config.host, cookie } },
      ),
      { params: Promise.resolve({}) },
    );
    expect(((await answer.json()) as { text: string }).text).toBe(chat);

    const source = { messageId: message.id };
    const id = await propose(draft(newDocument("redacted"), chat), source);
    expect((await knowledge.detail(first, id))!.text).toBe(chat);
    await expect(
      propose(draft(newDocument("verbatim"), content), source),
    ).rejects.toThrow("text_not_in_source");
  });

  it("stores a repeated request once and refuses a changed one", async () => {
    const note = await document("resent-to", "One.\r\nTwo.\r\n");
    const input = {
      ...draft(append(note.id), REPLY),
      id: randomUUID(),
      source: { messageId: reply },
    };
    const send = (change: object = {}, project = first) =>
      knowledge.create(project, { ...input, ...change });
    expect((await Promise.all([send(), send()])).map(code)).toEqual([
      "proposed",
      "proposed",
    ]);
    expect(code(await approve(input.id))).toBe("applied");
    // Its answer is the proposal as it is now, whatever the target became.
    expect(await send()).toEqual({ ok: true, id: input.id, state: "applied" });
    for (const change of [
      { text: "They prefer CSV." },
      { kind: "strategy" },
      { reason: "Other" },
      { target: newDocument("resent-elsewhere") },
      { source: { messageId: question } },
    ])
      expect(code(await send(change))).toBe("request_changed");
    expect(code(await send({}, second))).toBe("request_changed");
    expect(
      (await knowledge.list(first)).filter((item) => item.path === note.path),
    ).toHaveLength(1);

    const created = {
      ...input,
      ...draft(newDocument("resent-new")),
      id: randomUUID(),
    };
    expect(code(await knowledge.create(first, created))).toBe("proposed");
    expect(code(await approve(created.id))).toBe("applied");
    expect(code(await knowledge.create(first, created))).toBe("applied");
    const renamed = { ...created.target, title: "Other" };
    expect(
      code(await knowledge.create(first, { ...created, target: renamed })),
    ).toBe("request_changed");
  });

  it("needs the sender's ID on a request", async () => {
    const answer = await api.create(
      request("/api/knowledge", first, {
        ...draft(newDocument("no-id")),
        source: { messageId: reply },
      }),
      { params: Promise.resolve({}) },
    );
    expect(answer.status).toBe(400);
  });

  it("says when the created document has since moved", async () => {
    const id = await propose(draft(newDocument("moving")));
    fault = "after";
    expect(code(await approve(id))).toBe("write_failed");
    const path = `projects/${first}/knowledge/moving.md`;
    const made = (await createDocumentStore(db).list(workspace.id)).find(
      (item) => item.path === path,
    )!;
    await service.rename({
      id: made.id,
      projectId: first,
      to: "knowledge/moved.md",
      expectedRevision: made.currentRevision,
    });
    expect(code(await knowledge.apply(first, id))).toBe("conflicted");
    expect((await knowledge.detail(first, id))!.events.at(-1)!.note).toBe(
      "created_moved",
    );
    await expect(text(path)).rejects.toThrow();
  });

  it("keeps proposals inside their project", async () => {
    const id = await propose(draft(newDocument("scoped"), "customers"), {
      messageId: question,
    });
    const params = { params: Promise.resolve({ proposalId: id }) };
    const path = `/api/knowledge/${id}`;
    expect((await api.get(request(path, first), params)).status).toBe(200);
    expect((await api.get(request(path, second), params)).status).toBe(404);
    const decision = await api.decide(
      request(`${path}/decision`, second, {
        decision: "reject",
        version: 1,
        reason: "",
      }),
      params,
    );
    expect(decision.status).toBe(404);
    expect(await knowledge.list(second)).toEqual([]);
    expect(await knowledge.source(second, { messageId: reply })).toBeNull();

    // No field skips the approval.
    const skipping = await api.create(
      request("/api/knowledge", first, {
        id: randomUUID(),
        ...draft(newDocument("auto")),
        source: { messageId: reply },
        apply: true,
      }),
      { params: Promise.resolve({}) },
    );
    expect(skipping.status).toBe(400);
  });

  it("keeps proposals, versions and decisions", async () => {
    for (const statement of [
      "DELETE FROM knowledge_proposals",
      `UPDATE knowledge_proposals SET project_id = '${second}'`,
      "UPDATE knowledge_proposal_versions SET text = 'x'",
      "DELETE FROM knowledge_proposal_events",
    ])
      await expect(pool.query(statement)).rejects.toThrow();
  });
});
