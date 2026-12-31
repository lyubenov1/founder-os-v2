import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createContextStore,
  createConversationStore,
  createDocumentService,
  createDocumentStore,
  createKnowledgeService,
  createProjectStore,
  createRunStore,
  matchingDocuments,
  RESEARCH_AGENT_VERSION,
  RESEARCH_LABEL,
  storedManifest,
  textNotOwn,
  UNVERIFIED_LABEL,
  type AutomaticContext,
  type DocumentService,
  type KnowledgeService,
} from "../src/index.js";
import {
  createdId,
  researchedPlans,
  researchRecord,
} from "../src/research-records.js";
import {
  createDatabase,
  createPool,
  runMigrations,
  type Database,
} from "@founderos/database";
import { ensureProjectFolders } from "@founderos/knowledge";
import { createTestDatabase } from "@founderos/database/testing";
import {
  CONTRACT_VERSION,
  UNKNOWN_USAGE,
  type AgentEvent,
} from "@founderos/providers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const workspace = { id: randomUUID(), dir: "" };
let db: Database;
let documents: DocumentService;
let knowledge: KnowledgeService;
/** As in another process: it shares only the database and the workspace. */
let other: KnowledgeService;
let teardown: (() => Promise<void>) | undefined;
/** Makes the next write of a document fail after it happened. */
let failAfterWrite = false;
/** Waits before a step of the first service. */
let pause: ((step: "reconcile" | "save") => Promise<void>) | undefined;
/** Leaves only the file of the next new document, without a record of it. */
let failBeforeHistory = false;
function cutOff<T>(written: T) {
  if (!failAfterWrite) return written;
  failAfterWrite = false;
  throw new Error("Connection lost.");
}

beforeAll(async () => {
  const fixture = await createTestDatabase();
  const pool = createPool(fixture.config, {
    applicationName: "founderos-test-research-records",
    max: 5,
  });
  await runMigrations(pool);
  db = createDatabase(pool);
  teardown = async () => {
    await pool.end();
    await fixture.drop();
  };
  workspace.dir = await realpath(await mkdtemp(join(tmpdir(), "records-")));
  await mkdir(join(workspace.dir, "brain"));
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspace.id);
  if (registered.status !== "registered") throw new Error(registered.reason);
  documents = createDocumentService({
    workspace,
    store: createDocumentStore(db),
    projects: () => projects.listProjects(workspace.id),
  });
  const shared = {
    db,
    workspaceId: workspace.id,
    workspaceDir: workspace.dir,
    store: createDocumentStore(db),
    redact: (text: string) => text,
  };
  other = createKnowledgeService({ ...shared, documents });
  knowledge = createKnowledgeService({
    ...shared,
    documents: {
      ...documents,
      reconcile: async () => {
        await documents.reconcile();
        await pause?.("reconcile");
      },
      save: async (input) => {
        await pause?.("save");
        return cutOff(await documents.save(input));
      },
      create: async (input) => {
        if (failBeforeHistory) {
          failBeforeHistory = false;
          await ensureProjectFolders(workspace.dir, input.projectId);
          await writeFile(
            join(workspace.dir, `projects/${input.projectId}/${input.path}`),
            input.content,
          );
          throw new Error("Connection lost.");
        }
        return cutOff(await documents.create(input));
      },
    },
  });
});

afterAll(async () => {
  await teardown?.();
  if (workspace.dir) await rm(workspace.dir, { recursive: true, force: true });
});

async function project(name: string) {
  const made = await createProjectStore(db).createProject({
    id: randomUUID(),
    workspaceId: workspace.id,
    name,
  });
  if (made.status !== "created") throw new Error(made.status);
  return made.project.id;
}

async function document(projectId: string, name: string, content: string) {
  const made = await documents.create({
    projectId,
    scope: "project",
    path: `knowledge/${name}.md`,
    content,
  });
  if (made.status !== "saved") throw new Error(made.status);
  return made.document;
}

const context = () => createContextStore(db);

async function turn(
  projectId: string,
  content: string,
  options: {
    research?: boolean;
    branchId?: string;
    choice?: { add: string[]; leaveOut: string[] };
    automatic?: Partial<AutomaticContext>;
  } = {},
) {
  const conversations = createConversationStore(db);
  let { branchId } = options;
  if (!branchId) {
    const made = await conversations.createConversation({
      title: "Test",
      projectId,
    });
    if (made.status !== "created") throw new Error(made.reason);
    branchId = made.branch.id;
  }
  const started = await conversations.startTurn(
    {
      branchId,
      content,
      run: {
        providerId: "fixture",
        billingMode: "plan",
        agentVersionId: options.research ? RESEARCH_AGENT_VERSION : "agent-v1",
        skillVersionIds: [],
        policyVersionId: "policy-v1",
        contextManifestId: "manifest-v1",
        execution: {
          workspaceId: workspace.id,
          sandboxDir: "/tmp/records-test",
          tools: [],
          limits: {
            maxDurationMs: 60_000,
            maxOutputBytes: 1_000,
            maxToolCalls: 1,
          },
        },
      },
    },
    () => Promise.resolve(),
    context().selection(
      options.choice ?? { add: [], leaveOut: [] },
      undefined,
      { message: content, ...options.automatic },
    ),
  );
  if (started.status !== "started") throw new Error(started.reason);
  return { ...started, branchId };
}

/** A research run that ended with this assessment. */
async function researched(
  projectId: string,
  text: string,
  state: "succeeded" | "failed" = "succeeded",
  plan?: string,
) {
  await context().setResearch(projectId, true);
  const started = await turn(projectId, "Is it worth it?", { research: true });
  const runs = createRunStore(db);
  const claimed = await runs.claim(
    started.runId,
    "worker",
    60_000,
    workspace.id,
  );
  if (claimed.status !== "claimed") throw new Error(claimed.status);
  const base = {
    contractVersion: CONTRACT_VERSION,
    runId: started.runId,
    timestamp: new Date().toISOString(),
  };
  for (const event of [
    {
      ...base,
      type: "session.started",
      payload: { providerId: "fixture", resumed: false, modelId: null },
    },
    ...(plan === undefined
      ? []
      : ["web_search", "research_plan"].map((toolName) => ({
          ...base,
          type: "tool.requested",
          payload: {
            toolCallId: toolName,
            toolName,
            kind: "other",
            summary: toolName === "research_plan" ? plan : "from outside",
          },
        }))),
    {
      ...base,
      type: "message.completed",
      payload: { messageId: "m1", text },
    },
    state === "succeeded"
      ? { ...base, type: "run.completed", payload: { usage: UNKNOWN_USAGE } }
      : {
          ...base,
          type: "run.failed",
          payload: {
            error: {
              code: "unknown",
              message: "Failed.",
              retryable: false,
              providerCode: null,
              retryAfter: null,
            },
            sideEffects: "none",
            usage: UNKNOWN_USAGE,
          },
        },
  ] as AgentEvent[]) {
    const added = await runs.append(started.runId, "worker", event);
    if (added.status !== "appended") throw new Error(added.reason);
  }
  return started;
}

const outcomes = async () =>
  (await knowledge.saveResearch()).map(({ outcome }) =>
    outcome.ok ? outcome.state : outcome.code,
  );

const recordOf = async (projectId: string) =>
  (await context().view(workspace.id, projectId)).recordId!;

const textOf = async (projectId: string) =>
  (await documents.open(await recordOf(projectId), projectId))!.content;

async function edit(projectId: string, change: (text: string) => string) {
  const id = await recordOf(projectId);
  const found = (await documents.open(id, projectId))!;
  const saved = await documents.save({
    id,
    projectId,
    content: change(found.content),
    expectedRevision: found.document.currentRevision,
  });
  expect(saved.status).toBe("saved");
}

describe("the research document", () => {
  it("is written by the app, updated in place, and keeps its versions", async () => {
    const id = await project("Kept");
    const link = "[&#91;1&#93;](<https://a.example/>)";
    const one = await researched(id, `Investigate ${link}.`);
    expect(await outcomes()).toEqual(["applied"]);
    // Nothing is written twice.
    expect(await outcomes()).toEqual([]);
    const text = await textOf(id);
    expect(text).toBe(
      `---\ntitle: "Research assessment"\n---\n\n${UNVERIFIED_LABEL}\n\n${RESEARCH_LABEL}\n\nInvestigate ${link}.\n`,
    );
    const record = await recordOf(id);
    expect(
      await readFile(
        join(workspace.dir, `projects/${id}/knowledge/research-assessment.md`),
        "utf8",
      ),
    ).toBe(text);

    const two = await researched(id, "Narrow.\n\n## What changed\nThe price.");
    expect(await outcomes()).toEqual(["applied"]);
    expect(await recordOf(id)).toBe(record);
    expect(await textOf(id)).toContain("Narrow.");
    expect(await textOf(id)).not.toContain("Investigate");
    expect(await createDocumentStore(db).revisions(record)).toHaveLength(2);
    const saves = await context().researchSaves(id, [one.runId, two.runId]);
    expect(saves.get(two.runId)).toMatchObject({
      state: "applied",
      documentId: record,
    });

    // Undo brings the earlier assessment back, and research goes on from it.
    const undone = await knowledge.undo(id, saves.get(two.runId)!.proposalId);
    expect(undone).toMatchObject({ ok: true, state: "undone" });
    expect(await textOf(id)).toBe(text);
    await researched(id, "Pursue.");
    expect(await outcomes()).toEqual(["applied"]);
    expect(await textOf(id)).toContain("Pursue.");
  });

  it("never writes over the owner's edits", async () => {
    const id = await project("Edited");
    await researched(id, "Investigate.");
    await outcomes();
    await edit(id, (text) => `${text}\nMy own note.\n`);
    const next = await researched(id, "Reject.");
    expect(await outcomes()).toEqual(["proposed"]);
    // It keeps waiting.
    expect(await outcomes()).toEqual(["proposed"]);
    expect(await textOf(id)).toContain("My own note.");
    expect(await textOf(id)).not.toContain("Reject.");

    // The owner decides on exactly what they are shown.
    const { proposalId } = (
      await context().researchSaves(id, [next.runId])
    ).get(next.runId)!;
    const shown = (await knowledge.detail(id, proposalId))!;
    expect(shown).toMatchObject({ automatic: true, outside: true });
    expect(shown.before).toContain("My own note.");
    expect(
      await knowledge.approve(
        id,
        proposalId,
        {
          version: shown.version,
          textSha256: shown.textSha256,
          path: shown.target.path,
          expectedRevision: shown.target.expectedRevision,
        },
        "",
      ),
    ).toMatchObject({ ok: true, state: "applied" });
    expect(await textOf(id)).toContain("Reject.");
    expect(
      (await createDocumentStore(db).revisions(await recordOf(id))).length,
    ).toBe(3);
  });

  it("takes another name when the owner has a document there or removed it", async () => {
    const id = await project("Taken");
    const mine = await document(id, "research-assessment", "Mine.\n");
    const run = await researched(id, "Investigate.");
    expect(await outcomes()).toEqual(["applied"]);
    expect(await recordOf(id)).not.toBe(mine.id);
    expect((await documents.open(mine.id, id))!.content).toBe("Mine.\n");
    const { proposalId } = (await context().researchSaves(id, [run.runId])).get(
      run.runId,
    )!;
    expect(await knowledge.undo(id, proposalId)).toMatchObject({ ok: true });
    expect(await recordOf(id)).toBeNull();
    await researched(id, "Again.");
    expect(await outcomes()).toEqual(["applied"]);
    expect(await textOf(id)).toContain("Again.");
  });

  it("finishes a save that was cut off, once", async () => {
    const id = await project("Cut off");
    await researched(id, "One.");
    await outcomes();
    await researched(id, "Two.");
    failAfterWrite = true;
    expect(await outcomes()).toEqual(["write_failed"]);
    expect(await outcomes()).toEqual(["applied"]);
    expect(await textOf(id)).toContain("Two.");
    expect(
      await createDocumentStore(db).revisions(await recordOf(id)),
    ).toHaveLength(2);
  });

  it("takes no request of a client for its own, whatever ID it has", async () => {
    const id = await project("Claimed");
    const run = await researched(id, "Investigate.");
    // The ID an earlier version of the app derived from the visible run ID.
    const claimed = createdId({ proposalId: run.runId, version: 0 });
    const planted = await knowledge.create(id, {
      id: claimed,
      source: { messageId: run.userMessage.id },
      text: "Is it worth it?",
      kind: "fact",
      reason: "",
      target: {
        scope: "project",
        mode: "create",
        path: "knowledge/planted.md",
        title: "Planted",
      },
    });
    expect(planted).toMatchObject({ ok: true, state: "proposed" });
    expect(await outcomes()).toEqual(["applied"]);
    expect((await knowledge.detail(id, claimed))!.state).toBe("proposed");
    expect(await textOf(id)).toContain("Investigate.");
  });

  it("does not take over a document the owner sent an update to", async () => {
    const id = await project("Retargeted");
    await researched(id, "Investigate.");
    await outcomes();
    const record = await recordOf(id);
    const mine = await document(id, "mine", "My own words.\n");
    await edit(id, (text) => `${text}\nMy note.\n`);
    const run = await researched(id, "Narrow.");
    expect(await outcomes()).toEqual(["proposed"]);
    const { proposalId } = (await context().researchSaves(id, [run.runId])).get(
      run.runId,
    )!;
    expect(
      await knowledge.edit(id, proposalId, 1, {
        text: "Narrow.",
        kind: "research_note",
        reason: "",
        target: { scope: "project", mode: "append", documentId: mine.id },
      }),
    ).toMatchObject({ ok: true });
    const shown = (await knowledge.detail(id, proposalId))!;
    expect(
      await knowledge.approve(
        id,
        proposalId,
        {
          version: shown.version,
          textSha256: shown.textSha256,
          path: shown.target.path,
          expectedRevision: shown.target.expectedRevision,
        },
        "",
      ),
    ).toMatchObject({ ok: true, state: "applied" });
    expect(await recordOf(id)).toBe(record);
    // The owner's version is a proposal like any other: fenced, not called an
    // assessment of the app, and no save of the research document.
    expect((await documents.open(mine.id, id))!.content).toContain(
      "```text\nNarrow.\n```",
    );
    expect((await knowledge.detail(id, proposalId))!.automatic).toBe(false);
    expect(
      (await context().researchSaves(id, [run.runId])).get(run.runId),
    ).toMatchObject({ state: "applied", documentId: null });
    const before = (await documents.open(mine.id, id))!.content;
    const last = await researched(id, "Reject.");
    expect(await outcomes()).toEqual(["proposed"]);
    expect((await documents.open(mine.id, id))!.content).toBe(before);
    expect(await textOf(id)).toContain("My note.");
    const waiting = (await context().researchSaves(id, [last.runId])).get(
      last.runId,
    )!;
    expect(await knowledge.reject(id, waiting.proposalId, 1, "")).toMatchObject(
      { ok: true },
    );
  });

  it("cannot be marked while its save is not recorded yet", async () => {
    const id = await project("Unrecorded");
    await researched(id, "From outside.");
    failAfterWrite = true;
    expect(await outcomes()).toEqual(["write_failed"]);
    expect(await recordOf(id)).toBeNull();
    const [found] = (await createDocumentStore(db).list(workspace.id)).filter(
      (one) => one.path === `projects/${id}/knowledge/research-assessment.md`,
    );
    expect(
      await context().setRole(workspace.id, id, found!.id, "constraint"),
    ).toEqual({ status: "research_record" });
    expect(await outcomes()).toEqual(["applied"]);
    expect(await recordOf(id)).toBe(found!.id);
  });

  it.each(["reconcile", "save"] as const)(
    "lets no decision of another process cross an approval and its write (%s)",
    async (step) => {
      const id = await project(`Race ${step}`);
      await researched(id, "One.");
      await outcomes();
      const run = await researched(id, "Two.");
      const waiting = async () =>
        (await context().researchSaves(id, [run.runId])).get(run.runId);
      let reach: () => void = () => {};
      let open: () => void = () => {};
      const reached = new Promise<void>((resolve) => (reach = resolve));
      const gate = new Promise<void>((resolve) => (open = resolve));
      pause = async (at) => {
        // With a proposal there, the first reconcile is the one of approve.
        if (at !== step || !(await waiting())) return;
        pause = undefined;
        reach();
        await gate;
      };
      const saving = outcomes();
      await reached;
      const { proposalId } = (await waiting())!;
      const shown = (await other.list(id)).find((one) => one.id === proposalId);
      expect(shown!.state).toBe(step === "save" ? "approved" : "proposed");
      const rejecting = other.reject(id, proposalId, 1, "");
      const editing = other.edit(id, proposalId, 1, {
        text: "Mine.",
        kind: "research_note",
        reason: "",
        target: {
          scope: "project",
          mode: "append",
          documentId: await recordOf(id),
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      open();
      expect(await saving).toEqual(["applied"]);
      expect(await rejecting).toEqual({ ok: false, code: "wrong_state" });
      expect(await editing).toEqual({ ok: false, code: "wrong_state" });
      expect(await waiting()).toMatchObject({ state: "applied" });
      expect((await knowledge.detail(id, proposalId))!.version).toBe(1);
      expect(await textOf(id)).toContain("Two.");
      expect(await knowledge.undo(id, proposalId)).toMatchObject({ ok: true });
    },
  );

  it("is recorded when the owner rejects a save whose file is already there", async () => {
    const id = await project("Rejected late");
    const run = await researched(id, "Investigate.");
    failBeforeHistory = true;
    expect(await outcomes()).toEqual(["write_failed"]);
    const { proposalId } = (await context().researchSaves(id, [run.runId])).get(
      run.runId,
    )!;
    expect(await other.reject(id, proposalId, 1, "")).toEqual({
      ok: false,
      code: "wrong_state",
    });
    expect(await textOf(id)).toContain("Investigate.");
    expect(await knowledge.undo(id, proposalId)).toMatchObject({ ok: true });
  });

  it("takes up its first file when a crash left only that, and no other file", async () => {
    const id = await project("File only");
    await researched(id, "Investigate.");
    failBeforeHistory = true;
    expect(await outcomes()).toEqual(["write_failed"]);
    expect(await outcomes()).toEqual(["applied"]);
    expect(await textOf(id)).toContain("Investigate.");
    const files = async (projectId: string) =>
      (await createDocumentStore(db).list(workspace.id)).filter((one) =>
        one.path.startsWith(`projects/${projectId}/knowledge/`),
      );
    expect(await files(id)).toHaveLength(1);

    const other = await project("File changed");
    await researched(other, "Investigate.");
    failBeforeHistory = true;
    expect(await outcomes()).toEqual(["write_failed"]);
    const path = `projects/${other}/knowledge/research-assessment.md`;
    await writeFile(join(workspace.dir, path), "Mine now.\n");
    expect(await outcomes()).toEqual(["conflicted"]);
    expect(await recordOf(other)).toBeNull();
    expect(await readFile(join(workspace.dir, path), "utf8")).toBe(
      "Mine now.\n",
    );
  });

  it("does not take the name, and so the mark, of a removed document", async () => {
    const id = await project("Removed");
    const mine = await document(id, "research-assessment", "Mine.\n");
    await context().setRole(workspace.id, id, mine.id, "preference");
    await rm(join(workspace.dir, mine.path));
    await documents.reconcile();
    await researched(id, "From outside.");
    expect(await outcomes()).toEqual(["applied"]);
    expect(await recordOf(id)).not.toBe(mine.id);
  });

  it("saves nothing of a run that failed", async () => {
    const id = await project("Failed");
    await researched(id, "Half a finding.", "failed");
    expect(await outcomes()).toEqual([]);
    expect(await recordOf(id)).toBeNull();
  });

  it("never becomes a constraint or preference, and never counts as the owner's words", async () => {
    const id = await project("Labels");
    const run = await researched(id, "From outside.");
    await outcomes();
    const record = await recordOf(id);
    for (const role of ["constraint", "preference"] as const)
      expect(await context().setRole(workspace.id, id, record, role)).toEqual({
        status: "research_record",
      });
    expect(await textNotOwn(db, [record])).toEqual(new Set([record]));
    // Quoted into a document of the owner, it is fenced and labelled.
    const mine = await document(id, "mine", "Mine.\n");
    const made = await knowledge.create(id, {
      id: randomUUID(),
      source: { messageId: run.assistantMessage.id },
      text: "From outside.",
      kind: "fact",
      reason: "",
      target: { scope: "project", mode: "append", documentId: mine.id },
    });
    if (!made.ok) throw new Error(made.code);
    const detail = (await knowledge.detail(id, made.id))!;
    expect(detail).toMatchObject({
      automatic: false,
      author: "model",
      outside: true,
    });
    expect(detail.after).toContain("```text\nFrom outside.\n```");
  });
});

describe("a new project's inherited context", () => {
  it("appears at once, is finished by a repeat, and undoes no later choice", async () => {
    const id = await project("Inherits");
    const path = `projects/${id}/knowledge/style.md`;
    const failing = context().inherit(id, async () => {
      await document(id, "style", "Short.\n");
      throw new Error("synthetic crash");
    });
    await expect(failing).rejects.toThrow("synthetic crash");
    expect(await context().view(workspace.id, id)).toMatchObject({
      ownerProfile: false,
      marks: [],
    });
    await context().inherit(id, () => Promise.resolve([path]));
    expect(await context().view(workspace.id, id)).toMatchObject({
      ownerProfile: true,
      marks: [{ title: "style", role: "preference" }],
    });
    await context().setOwnerProfile(id, false);
    let copied = false;
    await context().inherit(id, () => {
      copied = true;
      return Promise.resolve([path]);
    });
    expect(copied).toBe(false);
    expect((await context().view(workspace.id, id)).ownerProfile).toBe(false);
  });
});

describe("automatic context", () => {
  const items = async (runId: string) =>
    (await storedManifest(db, runId))!.items.map((item) => [
      item.title,
      item.automatic ?? null,
    ]);

  it("brings the research and what matches, only from this project", async () => {
    const id = await project("Matches");
    const other = await project("Other");
    await document(other, "secret", "Bicycle repair pricing MARKER-OTHER.");
    await researched(other, "Bicycle MARKER-OTHER.");
    await document(id, "pricing", "What bicycle repair shops pay each month.");
    await document(id, "garden", "Tomatoes need water.");
    await document(id, "travel", "Trains to Lund.");
    await document(id, "music", "Chords for guitar.");
    await researched(id, "Narrow the idea.");
    await outcomes();
    const { runId } = await turn(
      id,
      "What would bicycle repair shops pay for this?",
    );
    expect(await items(runId)).toEqual([
      ["Research assessment", "record"],
      ["pricing", "match"],
    ]);
    expect((await storedManifest(db, runId))!.unmatched).toBe(3);
    expect(
      await matchingDocuments(db, workspace.id, id, "MARKER-OTHER bicycle"),
    ).toHaveLength(1);
  });

  it("obeys the owner's choices and ignores documents of other projects", async () => {
    const id = await project("Choices");
    const other = await project("Foreign");
    const foreign = await document(other, "foreign", "Foreign words.");
    const kept = await document(id, "kept", "Bicycle shops.");
    await researched(id, "Narrow.");
    await outcomes();
    const { runId } = await turn(id, "Bicycle shops", {
      choice: { add: [kept.id], leaveOut: [await recordOf(id)] },
      automatic: { near: [foreign.id, randomUUID()] },
    });
    expect(await items(runId)).toEqual([["kept", null]]);
    expect((await storedManifest(db, runId))!.omitted).toMatchObject([
      { title: "Research assessment", reason: "owner" },
    ]);
  });

  it("keeps the best matches first within the limits and names the rest", async () => {
    const id = await project("Limits");
    const filler = "word ".repeat(5_000);
    await document(id, "best", `Bicycle workshop invoices. ${filler}`);
    await document(id, "good", `Bicycle workshop. ${filler}`);
    await document(id, "late", `Workshop bicycle. ${filler}`);
    for (const name of ["x1", "x2", "x3", "x4"])
      await document(id, name, "Nothing alike here.");
    const { runId } = await turn(id, "bicycle workshop invoices");
    const manifest = (await storedManifest(db, runId))!;
    expect(manifest.items[0]!.title).toBe("best");
    expect(manifest.items).toHaveLength(2);
    expect(manifest.omitted).toMatchObject([{ reason: "limit" }]);
  });

  it("adds nothing for a message without telling words", async () => {
    const id = await project("Silent");
    for (const name of ["a1", "a2", "a3", "a4", "a5"])
      await document(id, name, `Thanks and please go on with ${name}.`);
    const { runId } = await turn(id, "thanks please continue '); drop table");
    expect(await items(runId)).toEqual([]);
  });
});

it("lists what research asked whose assessment is in the document", async () => {
  const mine = await project("Asked");
  const theirs = await project("Asked elsewhere");
  await researched(mine, "One.", "succeeded", "first plan");
  await knowledge.saveResearch();
  await researched(mine, "Two.", "failed", "failed plan");
  await researched(mine, "Three.", "succeeded", "second plan");
  await researched(theirs, "Four.", "succeeded", "other project");
  await knowledge.saveResearch();
  const record = (await researchRecord(db, mine))!;
  const plans = async () =>
    (await researchedPlans(db, mine, record.documentId)).map((one) => {
      expect(one.date).toMatch(/^\d{4}-\d\d-\d\d$/);
      return one.plan;
    });
  expect(await plans()).toEqual(["second plan", "first plan"]);
  // An update that waits for review is not in the document.
  const { document: now, content } = (await documents.open(
    record.documentId,
    mine,
  ))!;
  await documents.save({
    id: now.id,
    projectId: mine,
    content: `${content}\nMy note.\n`,
    expectedRevision: now.currentRevision,
  });
  await researched(mine, "Five.", "succeeded", "waiting plan");
  await knowledge.saveResearch();
  expect(await plans()).toEqual(["second plan", "first plan"]);
});

it("matches plurals and survives odd words", async () => {
  const id = await project("Odd words");
  const note = await document(id, "party", "The party pays.");
  await document(id, "part", "A part of a partner.");
  await document(id, "other", "Something else.");
  const match = (message: string) =>
    matchingDocuments(db, workspace.id, id, message);
  expect(await match("Which parties and partys?")).toEqual([note.id]);
  expect(await match("party")).toEqual([note.id]);
  for (const odd of [
    "' \\ :* | & ! ( ) <-> \"",
    "it's:* a\\b x|y",
    "😀😀😀😀 naïve",
    "a".repeat(5_000),
    "s ss sss ssss sssss",
  ])
    await expect(match(odd)).resolves.toBeInstanceOf(Array);
});

it("finds a short note beside a long research document, in another word form", async () => {
  const id = await project("Museums");
  const note = await document(id, "talks", "Two museums search by hand.");
  await document(id, "garden", "Tomatoes need water in July.");
  await researched(
    id,
    "What did we conclude about the museum idea, what are my own limits and strategy, and was there anything suspicious in the research?",
  );
  await knowledge.saveResearch();
  const started = await turn(
    id,
    "What did we conclude about the museum idea, what are my own limits and strategy, and was there anything suspicious in the research?",
  );
  const manifest = (
    await context().forRuns(workspace.id, id, [started.runId])
  ).get(started.runId)!.manifest;
  expect(
    manifest.items.map(({ documentId, automatic }) => [
      documentId === note.id ? "talks" : "other",
      automatic,
    ]),
  ).toEqual([
    ["other", "record"],
    ["talks", "match"],
  ]);
});
