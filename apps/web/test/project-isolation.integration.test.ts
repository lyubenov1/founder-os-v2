import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApprovalStore,
  createContextStore,
  createConversationStore,
  createDocumentService,
  createDocumentStore,
  createEmbeddingStore,
  createGrowthStore,
  createSemanticSearch,
  createKnowledgeService,
  createOpportunityStore,
  createProjectStore,
  createRunHistoryStore,
  createRunStore,
  createSignalStore,
  createVentureStore,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  runMigrations,
  schema,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { createOwnerStore, localWebConfig } from "@founderos/security";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChatApi } from "../src/chat/api";
import { createRedactor } from "../src/chat/projection";
import { chatRunSpec } from "../src/chat/run-spec";
import { createContextApi } from "../src/context/api";
import { csrfHeader } from "../src/csrf";
import { createDocumentApi } from "../src/documents/api";
import { createGrowthApi } from "../src/growth/api";
import { createHistoryApi } from "../src/history/api";
import { createKnowledgeApi } from "../src/knowledge/api";
import { createOpportunityApi } from "../src/opportunities/api";
import { createVentureApi } from "../src/ventures/api";
import { createSignalApi } from "../src/signals/api";

/*
 * Two projects of this workspace, and one of another workspace in the same
 * database. The records are the sibling's; the run and its approval are the
 * other workspace's.
 */
const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3027" });
const workspace = { id: randomUUID(), dir: "" };
const otherWorkspace = { id: randomUUID(), dir: "/synthetic/other" };
const sibling = randomUUID();
let own: string;
let outside: string;

const hash = "a".repeat(64);
const messageId = randomUUID();
const approvalId = randomUUID();
let signalId: string;
let claimId: string;
let insightId: string;
let opportunityId: string;
const ventureId = randomUUID();
const companyId = randomUUID();
const contactId = randomUUID();
const leadId = randomUUID();
const interactionId = randomUUID();
let proposalId: string;
let documentId: string;
let documentRevision: string;
let branchId: string;
let conversationId: string;
let runId: string;
let ownSignalId: string;
let ownOpportunityId: string;

const claim = { statement: "An observation", kind: "fact" };
const insight = { statement: "People want results", implications: "Test it" };
const change = {
  text: "Quoted words",
  kind: "fact",
  reason: "",
  target: {
    mode: "create",
    scope: "project",
    path: "knowledge/finding.md",
    title: "Finding",
  },
};
const opportunity = (id: string = randomUUID()) => ({
  id,
  fields: { name: "Synthetic opportunity" },
});

let cookie: string;
let signals: ReturnType<typeof createSignalApi>;
let opportunities: ReturnType<typeof createOpportunityApi>;
let ventures: ReturnType<typeof createVentureApi>;
let growth: ReturnType<typeof createGrowthApi>;
let knowledge: ReturnType<typeof createKnowledgeApi>;
let context: ReturnType<typeof createContextApi>;
let documents: ReturnType<typeof createDocumentApi>;
let history: ReturnType<typeof createHistoryApi>;
let chat: ReturnType<typeof createChatApi>;
let teardown: (() => Promise<void>) | undefined;

function get(project: string, query = "") {
  return new Request(`${config.origin}/api/x?project=${project}&${query}`, {
    headers: { host: config.host, origin: config.origin, cookie },
  });
}

function send(project: string, body?: unknown, method = "POST") {
  return new Request(`${config.origin}/api/x?project=${project}`, {
    method,
    headers: {
      host: config.host,
      origin: config.origin,
      cookie,
      [csrfHeader]: "1",
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const params = <P>(value: P) => ({ params: Promise.resolve(value) });

async function idOf(pending: Promise<Response>) {
  const response = await pending;
  expect(response.ok, await response.clone().text()).toBe(true);
  return ((await response.json()) as { id: string }).id;
}

beforeAll(async () => {
  const fixture = await createTestDatabase();
  const pool = createPool(fixture.config, {
    applicationName: "founderos-test-isolation",
    max: 5,
  });
  teardown = async () => {
    await pool.end();
    await fixture.drop();
  };
  await runMigrations(pool);
  const db = createDatabase(pool);
  workspace.dir = await realpath(await mkdtemp(join(tmpdir(), "isolation-")));
  await mkdir(join(workspace.dir, "brain"));

  const owners = createOwnerStore(db);
  const session = await owners.redeemCode(await owners.issueCode());
  if (!session) throw new Error("Sign-in failed.");
  cookie = `${config.cookieName}=${session.token}`;

  const projects = createProjectStore(db);
  const here = await projects.registerWorkspace(workspace.id);
  const there = await projects.registerWorkspace(otherWorkspace.id);
  if (here.status !== "registered" || there.status !== "registered")
    throw new Error("Registration failed.");
  own = here.initialProject.id;
  outside = there.initialProject.id;
  await projects.createProject({
    id: sibling,
    workspaceId: workspace.id,
    name: "Sibling",
  });

  const base = {
    config,
    owners: () => owners,
    projects: () => projects,
    workspace: () => Promise.resolve(workspace),
  };
  const store = createDocumentStore(db);
  const service = createDocumentService({
    workspace,
    store,
    projects: () => projects.listProjects(workspace.id),
  });
  const redact = createRedactor([]);
  const reviewed = createKnowledgeService({
    db,
    workspaceId: workspace.id,
    workspaceDir: workspace.dir,
    store,
    documents: service,
    redact,
  });
  const contexts = createContextStore(db);
  const conversations = createConversationStore(db);
  const approvals = createApprovalStore(db);
  const runs = createRunStore(db);
  const enqueue = () => Promise.resolve(() => Promise.resolve());
  const signalStore = createSignalStore(db);
  const opportunityStore = createOpportunityStore(db);
  const runHistory = createRunHistoryStore(db);
  signals = createSignalApi({
    ...base,
    store: () => signalStore,
    chat: {
      conversations: () => conversations,
      context: () => contexts,
      enqueue,
      fixtureEnabled: true,
      redact,
    },
  });
  opportunities = createOpportunityApi({
    ...base,
    store: () => opportunityStore,
  });
  const ventureStore = createVentureStore(db);
  ventures = createVentureApi({ ...base, store: () => ventureStore });
  const growthStore = createGrowthStore(db);
  growth = createGrowthApi({ ...base, store: () => growthStore });
  knowledge = createKnowledgeApi({ ...base, knowledge: () => reviewed });
  context = createContextApi({ ...base, context: () => contexts });
  documents = createDocumentApi({
    ...base,
    store: () => store,
    context: () => contexts,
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
  history = createHistoryApi({
    ...base,
    history: () => runHistory,
    runs: () => runs,
    approvals: () => approvals,
    context: () => contexts,
    conversations: () => conversations,
    redact,
  });
  chat = createChatApi({
    ...base,
    conversations: () => conversations,
    runs: () => runs,
    approvals: () => approvals,
    context: () => contexts,
    enqueue,
    fixtureEnabled: true,
    redact,
  });

  const made = await conversations.createConversation({
    title: "Sibling conversation",
    projectId: sibling,
  });
  const foreign = await conversations.createConversation({
    title: "Outside conversation",
    projectId: outside,
  });
  if (made.status !== "created" || foreign.status !== "created")
    throw new Error("No conversation.");
  branchId = made.branch.id;
  conversationId = made.conversation.id;
  await db.insert(schema.messages).values({
    id: messageId,
    conversationId: made.conversation.id,
    branchId,
    position: 1,
    role: "user",
    status: "completed",
    content: change.text,
    completedAt: new Date(),
  });
  const turn = await conversations.startTurn(
    {
      branchId: foreign.branch.id,
      projectId: outside,
      content: "Synthetic turn",
      run: chatRunSpec({
        providerId: "fixture",
        billingMode: "local",
        workspace: otherWorkspace,
        branchId: foreign.branch.id,
      }),
    },
    await enqueue(),
  );
  if (turn.status !== "started") throw new Error(turn.reason);
  runId = turn.runId;
  await db.insert(schema.approvalRequests).values({
    id: approvalId,
    runId,
    subjectKind: "provider_request",
    providerRequestId: "isolation-approval",
    kind: "command",
    summary: "Fixture",
    actionHash: hash,
    policyVersionId: "v1",
    riskTier: "R1",
    expiresAt: new Date(Date.now() + 300_000),
  });

  const capture = (project: string, content: string) =>
    idOf(signals.capture(send(project, { content })));
  signalId = await capture(sibling, "Sibling signal");
  ownSignalId = await capture(own, "Own signal");
  claimId = await idOf(
    signals.addClaim(
      send(sibling, { ...claim, id: randomUUID() }),
      params({ signalId }),
    ),
  );
  insightId = await idOf(
    signals.addInsight(
      send(sibling, { ...insight, id: randomUUID(), claimIds: [claimId] }),
      params({ signalId }),
    ),
  );
  opportunityId = await idOf(
    opportunities.create(send(sibling, opportunity())),
  );
  await pool.query(
    "INSERT INTO ventures (id, project_id, opportunity_id) VALUES ($1, $2, $3)",
    [ventureId, sibling, opportunityId],
  );
  await pool.query(
    `INSERT INTO venture_revisions (venture_id, seq, fields) VALUES ($1, 1, '{"name":"x"}')`,
    [ventureId],
  );
  await pool.query(
    "INSERT INTO growth_companies (id, project_id, name, domain, source) VALUES ($1, $2, 'x', 'example.com', 'x')",
    [companyId, sibling],
  );
  await pool.query(
    "INSERT INTO growth_contacts (id, project_id, company_id, name, role, email, source) VALUES ($1, $2, $3, 'x', '', 'a@example.com', 'x')",
    [contactId, sibling, companyId],
  );
  // A lead needs an opportunity that is validated.
  await pool.query(
    "UPDATE opportunities SET stage = 'validated' WHERE id = $1",
    [opportunityId],
  );
  await pool.query(
    "INSERT INTO growth_leads (id, project_id, company_id, contact_id, opportunity_id) VALUES ($1, $2, $3, $4, $5)",
    [leadId, sibling, companyId, contactId, opportunityId],
  );
  await pool.query(
    "INSERT INTO growth_lead_revisions (lead_id, seq, fields) VALUES ($1, 1, '{}')",
    [leadId],
  );
  await pool.query(
    "INSERT INTO growth_interactions (id, lead_id, type, occurred_on, note) VALUES ($1, $2, 'reply', '2026-01-02', '')",
    [interactionId, leadId],
  );
  ownOpportunityId = await idOf(opportunities.create(send(own, opportunity())));
  proposalId = await idOf(
    knowledge.create(
      send(sibling, { ...change, id: randomUUID(), source: { messageId } }),
    ),
  );
  const file = await service.create({
    projectId: sibling,
    scope: "project",
    path: "knowledge/fixture.md",
    content: "# Sibling text",
  });
  if (file.status !== "saved") throw new Error(file.status);
  documentId = file.document.id;
  documentRevision = file.document.currentRevision;
});

afterAll(async () => {
  await teardown?.();
  if (workspace.dir) await rm(workspace.dir, { recursive: true, force: true });
});

type Calls = Record<string, (project: string) => Promise<Response>>;

/** Each names a record that the requested project does not have. */
const recordCalls: Calls = {
  "read signal": (p) => signals.get(get(p), params({ signalId })),
  "export signal": (p) =>
    signals.export(get(p, "format=json"), params({ signalId })),
  "list analyses": (p) => signals.analyses(get(p), params({ signalId })),
  "start analysis": (p) =>
    signals.analyse(
      send(p, {
        id: randomUUID(),
        providerId: "fixture",
        context: { add: [], leaveOut: [], documents: [] },
      }),
      params({ signalId }),
    ),
  "read analysis": (p) => signals.analysis(get(p), params({ signalId, runId })),
  "archive signal": (p) =>
    signals.archive(send(p, { archived: true }), params({ signalId })),
  "assess signal": (p) =>
    signals.assess(
      send(p, { expectedVersion: 0, verdict: "actionable", summary: "x" }),
      params({ signalId }),
    ),
  "add claim": (p) =>
    signals.addClaim(
      send(p, { ...claim, id: randomUUID() }),
      params({ signalId }),
    ),
  "correct claim": (p) =>
    signals.correctClaim(
      send(p, { ...claim, expectedVersion: 1, reason: "x" }),
      params({ signalId: ownSignalId, claimId }),
    ),
  "add insight": (p) =>
    signals.addInsight(
      send(p, { ...insight, id: randomUUID(), claimIds: [claimId] }),
      params({ signalId: ownSignalId }),
    ),
  "read opportunity": (p) =>
    opportunities.get(get(p), params({ opportunityId })),
  "edit opportunity": (p) =>
    opportunities.edit(
      send(p, { expectedRevision: 1, fields: { name: "x" } }, "PUT"),
      params({ opportunityId }),
    ),
  "read venture": (p) => ventures.get(get(p), params({ ventureId })),
  "export venture values": (p) =>
    ventures.export(get(p), params({ ventureId })),
  "edit venture": (p) =>
    ventures.edit(
      send(
        p,
        {
          expectedRevision: 1,
          fields: { name: "x", objective: "", businessModel: "", market: "" },
        },
        "PUT",
      ),
      params({ ventureId }),
    ),
  "add venture task": (p) =>
    ventures.act(
      send(p, {
        action: "add_task",
        id: randomUUID(),
        fields: {
          title: "x",
          notes: "",
          status: "open",
          priority: "low",
          dueOn: null,
        },
      }),
      params({ ventureId }),
    ),
  "read lead": (p) => growth.getLead(get(p), params({ leadId })),
  "move lead": (p) =>
    growth.actOnLead(
      send(p, { action: "move", to: "closed", expectedMove: 0, note: "" }),
      params({ leadId }),
    ),
  "record opt-out": (p) =>
    growth.actOnLead(
      send(p, {
        action: "record",
        id: randomUUID(),
        type: "opt_out",
        occurredOn: "2026-01-02",
        note: "",
        draftId: null,
        draftVersion: null,
        contactId: null,
      }),
      params({ leadId }),
    ),
  "correct interaction": (p) =>
    growth.actOnLead(
      send(p, {
        action: "correct",
        interactionId,
        expectedSeq: 0,
        contactId,
        happened: null,
        reason: "x",
      }),
      params({ leadId }),
    ),
  "mark contact": (p) =>
    growth.act(
      send(p, {
        action: "mark",
        id: randomUUID(),
        companyId: null,
        contactId,
        decision: "marked",
        expectedSeq: 0,
        decidedOn: "2026-01-02",
        reason: "x",
      }),
    ),
  "add contact": (p) =>
    growth.act(
      send(p, {
        action: "add_contact",
        id: randomUUID(),
        companyId,
        otherThan: [],
        fields: {
          name: "x",
          role: "",
          email: "b@example.com",
          profile: "",
          source: "x",
        },
      }),
    ),
  "link insight": (p) =>
    opportunities.act(
      send(p, {
        action: "link",
        signalId: ownSignalId,
        insightId,
        role: "supports",
        note: "",
      }),
      params({ opportunityId: ownOpportunityId }),
    ),
  "create from signal": (p) =>
    opportunities.createFromEvidence(
      send(p, {
        ...opportunity(),
        link: { signalId, insightId, role: "supports", note: "" },
      }),
    ),
  "mark document": (p) =>
    context.change(send(p, { documentId, role: "constraint" })),
  "message as source": (p) => knowledge.source(get(p, `message=${messageId}`)),
  "insight as source": (p) =>
    knowledge.source(get(p, `record=insight&id=${insightId}`)),
  "document as source": (p) =>
    knowledge.source(
      get(p, `document=${documentId}&revision=${documentRevision}`),
    ),
  "read proposal": (p) => knowledge.get(get(p), params({ proposalId })),
  "edit proposal": (p) =>
    knowledge.edit(send(p, { ...change, version: 1 }), params({ proposalId })),
  "decide proposal": (p) =>
    knowledge.decide(
      send(p, { decision: "reject", version: 1, reason: "" }),
      params({ proposalId }),
    ),
  "apply proposal": (p) => knowledge.apply(send(p), params({ proposalId })),
  "undo proposal": (p) => knowledge.undo(send(p), params({ proposalId })),
  "read document": (p) => documents.get(get(p), params({ documentId })),
  "read revision": (p) =>
    documents.revision(get(p), params({ documentId, seq: "1" })),
  "save document": (p) =>
    documents.save(
      send(p, { expectedRevision: documentRevision, content: "x" }, "PUT"),
      params({ documentId }),
    ),
  "rename document": (p) =>
    documents.rename(
      send(p, { to: "knowledge/x.md", expectedRevision: documentRevision }),
      params({ documentId }),
    ),
  "exclude document": (p) => documents.exclude(send(p), params({ documentId })),
  "include document": (p) => documents.include(send(p), params({ documentId })),
  "resolve document": (p) =>
    documents.resolve(send(p, { release: hash }), params({ documentId })),
  "read branch": (p) => chat.getBranch(get(p), params({ branchId })),
  "start turn": (p) =>
    chat.startTurn(
      send(p, { content: "x", providerId: "fixture" }),
      params({ branchId }),
    ),
  "read run": (p) => chat.getRun(get(p), params({ runId })),
  "run events": (p) => chat.runEvents(get(p), params({ runId })),
  "cancel run": (p) => chat.cancelRun(send(p), params({ runId })),
  "run again": (p) => chat.rerun(send(p, { confirmed: [] }), params({ runId })),
  "decide approval": (p) =>
    chat.decideApproval(
      send(p, { runId, actionHash: hash, decision: "deny" }),
      params({ approvalId }),
    ),
  "run page": (p) => history.getRun(get(p), params({ runId })),
  "export run": (p) => history.exportRun(get(p), params({ runId })),
  "export conversation": (p) =>
    history.exportConversation(get(p), params({ conversationId })),
};

const listCalls: Calls = {
  signals: (p) => signals.list(get(p)),
  insights: (p) => signals.insights(get(p)),
  opportunities: (p) => opportunities.list(get(p)),
  ventures: (p) => ventures.list(get(p)),
  growth: (p) => growth.overview(get(p)),
  "opportunity links": (p) => opportunities.links(get(p)),
  context: (p) => context.get(get(p)),
  documents: (p) => documents.list(get(p)),
  search: (p) => documents.search(get(p, "q=sibling")),
  proposals: (p) => knowledge.list(get(p)),
  runs: (p) => history.listRuns(get(p)),
  approvals: (p) => history.listApprovals(get(p)),
  "approval count": (p) => history.countPending(get(p)),
};

const writeCalls: Calls = {
  "capture signal": (p) => signals.capture(send(p, { content: "x" })),
  "create opportunity": (p) => opportunities.create(send(p, opportunity())),
  "add company": (p) =>
    growth.act(
      send(p, {
        action: "add_company",
        id: randomUUID(),
        fields: { name: "x", domain: "example.org", profile: "", source: "x" },
      }),
    ),
  "set weights": (p) => opportunities.setWeights(send(p, {}, "PUT")),
  "change context": (p) => context.change(send(p, { ownerProfile: false })),
  "propose change": (p) =>
    knowledge.create(
      send(p, { ...change, id: randomUUID(), source: { messageId } }),
    ),
  "create document": (p) =>
    documents.create(
      send(p, { scope: "project", path: "knowledge/x.md", content: "x" }),
    ),
  "assign file": (p) =>
    documents.assign(send(p, { path: "x.md", folder: "knowledge" })),
  "complete move": (p) =>
    documents.complete(send(p, { path: "knowledge/x.md" })),
  reindex: (p) => documents.reindex(send(p)),
  preferences: (p) => documents.preferences(get(p)),
  "apply preferences": (p) =>
    documents.applyPreferences(send(p, { "brain/strategy.md": "x" })),
  "copy preferences": (p) => documents.copyPreferences(send(p)),
};

const names = (calls: Calls) => Object.keys(calls);

describe("a project of another workspace", () => {
  const calls = { ...recordCalls, ...listCalls, ...writeCalls };
  it.each(names(calls))("is not found: %s", async (name) => {
    expect((await calls[name]!(outside)).status).toBe(404);
  });
});

describe("another project's records", () => {
  it.each(names(recordCalls))("are not found: %s", async (name) => {
    const response = await recordCalls[name]!(own);
    expect(response.status, await response.text()).toBe(404);
  });

  it.each(names(listCalls))("are not listed: %s", async (name) => {
    const response = await listCalls[name]!(own);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    for (const id of [
      signalId,
      insightId,
      opportunityId,
      ventureId,
      companyId,
      contactId,
      leadId,
      interactionId,
      proposalId,
      documentId,
      runId,
      approvalId,
    ])
      expect(text).not.toContain(id);
  });

  it("are not a target or a source of a knowledge change", async () => {
    const create = async (project: string, input: object) => {
      const response = await knowledge.create(
        send(project, {
          ...change,
          id: randomUUID(),
          source: { messageId },
          ...input,
        }),
      );
      return `${response.status} ${await response.text()}`;
    };
    expect(await create(own, {})).toMatch(/^409 .*source_unavailable/);

    const ownMessage = await ownWords();
    const target = { scope: "project", documentId };
    for (const refused of [
      { ...target, mode: "append" },
      { ...target, mode: "replace", passage: "# Sibling text" },
    ])
      expect(
        await create(own, {
          source: { messageId: ownMessage },
          target: refused,
        }),
      ).toMatch(/^409 .*target_unavailable/);
  });

  it("are not replaced by a new opportunity with the same ID", async () => {
    const response = await opportunities.create(
      send(own, { id: opportunityId, fields: { name: "Taken over" } }),
    );
    expect(response.status).toBe(409);
    const kept = await opportunities.get(
      get(sibling),
      params({ opportunityId }),
    );
    expect(await kept.text()).toContain("Synthetic opportunity");
  });

  it("are not reached by a document path", async () => {
    for (const path of [
      `../${sibling}/knowledge/x.md`,
      `knowledge/../../${sibling}/knowledge/x.md`,
      `projects/${sibling}/knowledge/x.md`,
    ]) {
      const response = await documents.create(
        send(own, { scope: "project", path, content: "x" }),
      );
      expect(response.status, path).toBe(400);
    }
    const assigned = await documents.assign(
      send(own, {
        path: `projects/${sibling}/knowledge/fixture.md`,
        folder: "knowledge",
      }),
    );
    expect(assigned.status).toBe(404);
  });
});

/** A message of the requesting project that a change can quote. */
async function ownWords() {
  const response = await chat.createConversation(
    send(own, { title: "Own conversation" }),
  );
  expect(response.status).toBe(201);
  const { branch } = (await response.json()) as { branch: { id: string } };
  const turn = await chat.startTurn(
    send(own, { content: change.text, providerId: "fixture" }),
    params({ branchId: branch.id }),
  );
  expect(turn.status).toBe(202);
  const read = await chat.getBranch(get(own), params({ branchId: branch.id }));
  const { messages } = (await read.json()) as {
    messages: { id: string; role: string }[];
  };
  return messages.find((message) => message.role === "user")!.id;
}

it.each(["x", "\0", "'; --", "%"])(
  "answers not found to the malformed ID %j",
  async (id) => {
    for (const response of [
      await signals.get(get(own), params({ signalId: id })),
      await signals.correctClaim(
        send(own, { ...claim, expectedVersion: 1, reason: "x" }),
        params({ signalId: ownSignalId, claimId: id }),
      ),
      await opportunities.get(get(own), params({ opportunityId: id })),
      await ventures.get(get(own), params({ ventureId: id })),
      await growth.getLead(get(own), params({ leadId: id })),
      await knowledge.get(get(own), params({ proposalId: id })),
      await documents.get(get(own), params({ documentId: id })),
      await history.getRun(get(own), params({ runId: id })),
      await history.exportRun(get(own), params({ runId: id })),
      await history.exportConversation(
        get(own),
        params({ conversationId: id }),
      ),
      await chat.rerun(send(own, { confirmed: [] }), params({ runId: id })),
    ])
      expect(response.status).toBe(404);
  },
);

it.each(["offset=-1", "offset=1e9", "state=nope", "q=%00"])(
  "refuses the signal list query %s",
  async (query) => {
    expect((await signals.list(get(own, query))).status).toBe(400);
  },
);
