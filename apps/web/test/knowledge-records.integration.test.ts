import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDocumentService,
  createDocumentStore,
  createKnowledgeService,
  createOpportunityStore,
  createProjectStore,
  createSignalStore,
  OUTSIDE_LABEL,
  type DocumentService,
  type KnowledgeService,
  type ProposalDraft,
  type ProposalSource,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  runMigrations,
  type Database,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const workspace = { id: randomUUID(), dir: "" };
const second = randomUUID();
let first: string;
let db: Database;
let pool: ReturnType<typeof createPool>;
let documents: DocumentService;
let knowledge: KnowledgeService;
let teardown: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const fixture = await createTestDatabase();
  pool = createPool(fixture.config, {
    applicationName: "founderos-test-records",
    max: 10,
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
  first = registered.initialProject.id;
  await projects.createProject({
    id: second,
    workspaceId: workspace.id,
    name: "Second",
  });
  const store = createDocumentStore(db);
  documents = createDocumentService({
    workspace,
    store,
    projects: () => projects.listProjects(workspace.id),
  });
  knowledge = createKnowledgeService({
    db,
    workspaceId: workspace.id,
    workspaceDir: workspace.dir,
    store,
    documents,
    redact: (text) => text,
  });
});

afterAll(async () => {
  await teardown?.();
  if (workspace.dir) await rm(workspace.dir, { recursive: true, force: true });
});

const HOSTILE = "---\ntitle: x\n---\n<script>x</script> [go](http://bad.test)";

/** Each helper makes one record of the first project. */
async function insight(status: "supported" | "unverified" = "unverified") {
  const signals = createSignalStore(db);
  const scope = { workspaceId: workspace.id, projectId: first };
  const captured = await signals.capture(scope, {
    content: `We doubled revenue. ${randomUUID()}`,
    title: "Post",
  });
  if (captured.status === "rejected") throw new Error(captured.reason);
  const claim = await signals.addClaim(scope, captured.id, {
    id: randomUUID(),
    statement: "Revenue doubled",
    excerpt: "doubled revenue",
    kind: "fact",
    status,
    evidence: [{ note: "Seen in the post." }],
  });
  if (claim.status !== "saved") throw new Error(claim.status);
  const found = (await signals.get(scope, captured.id))!;
  const saved = await signals.addInsight(scope, captured.id, {
    id: randomUUID(),
    statement: HOSTILE,
    implications: "```\n<b>out</b>",
    claimIds: [found.claims[0]!.id],
  });
  if (saved.status !== "saved") throw new Error(saved.status);
  const after = (await signals.get(scope, captured.id))!;
  return {
    ref: { record: "insight", id: after.insights[0]!.id } as const,
    async change(status: "contradicted" | "supported" = "contradicted") {
      const corrected = await signals.correctClaim(
        scope,
        captured.id,
        after.claims[0]!.id,
        {
          expectedVersion: 1,
          statement: "Revenue doubled",
          excerpt: "doubled revenue",
          kind: "fact",
          status,
          evidence: [{ note: "Accounts say no." }],
          reason: "Checked",
        },
      );
      if (corrected.status !== "saved") throw new Error(corrected.status);
    },
  };
}

async function opportunity() {
  const store = createOpportunityStore(db);
  const id = randomUUID();
  await store.create(first, { id, fields: { name: HOSTILE } });
  return { store, id };
}

async function decision() {
  const { store, id } = await opportunity();
  const made = await store.decide(first, id, {
    to: "screening",
    expectedDecision: 0,
    rationale: "Worth a look",
    alternatives: "Wait",
  });
  if (made.status !== "ok") throw new Error(made.status);
  return { ref: { record: "decision", id, seq: 1 } as const };
}

async function correctedClaim(
  status: "supported" | "unverified" = "supported",
) {
  const signals = createSignalStore(db);
  const scope = { workspaceId: workspace.id, projectId: first };
  const captured = await signals.capture(scope, {
    content: `We doubled revenue. ${randomUUID()}`,
    title: "Post",
  });
  if (captured.status === "rejected") throw new Error(captured.reason);
  const id = randomUUID();
  await signals.addClaim(scope, captured.id, {
    id,
    statement: "Revenue doubled",
    kind: "fact",
  });
  let version = 1;
  const correct = async (next: "supported" | "unverified" | "contradicted") => {
    const saved = await signals.correctClaim(scope, captured.id, id, {
      expectedVersion: version,
      statement: HOSTILE,
      kind: "fact",
      status: next,
      evidence: [{ note: "Read the accounts." }],
      reason: `Accounts, ${version}`,
    });
    if (saved.status !== "saved") throw new Error(saved.status);
    version += 1;
  };
  await correct(status);
  return {
    ref: { record: "claim", id, seq: 2 } as const,
    signalId: captured.id,
    correct,
  };
}

async function source(ref: Parameters<KnowledgeService["source"]>[1]) {
  const found = await knowledge.source(first, ref);
  if (!found || !("sha256" in found) || !found.sha256)
    throw new Error("No source.");
  return { ...found, sha256: found.sha256 };
}

async function propose(ref: Extract<ProposalSource, { record: string }>) {
  const made = await knowledge.create(first, {
    id: randomUUID(),
    source: ref,
    text: (await source(ref)).text,
    kind: "research_note",
    reason: "",
    target: {
      mode: "create",
      scope: "project",
      path: `knowledge/${randomUUID()}.md`,
      title: "Learned",
    },
  });
  if (!made.ok) throw new Error(made.code);
  return made.id;
}

async function approve(id: string) {
  const found = (await knowledge.detail(first, id))!;
  return knowledge.approve(
    first,
    id,
    {
      version: found.version,
      textSha256: found.textSha256,
      path: found.target.path,
      expectedRevision: found.target.expectedRevision,
    },
    "",
  );
}

const written = async (id: string) =>
  readFile(
    join(workspace.dir, (await knowledge.detail(first, id))!.target.path),
    "utf8",
  );

/** Nothing recorded is left as markup outside a fence or escape. */
function expectHarmless(text: string) {
  // Fenced blocks and code spans are shown literally.
  const outside = text
    .replace(/^(`{3,})text\n[\s\S]*?\n\1$/gm, "")
    .replace(/(`+) [^\n]*? \1/g, "");
  expect(outside).not.toContain("<script>");
  expect(outside).not.toContain("](http");
  expect(text.startsWith("---")).toBe(false);
}

describe("knowledge from records", () => {
  it.each([
    ["insight", () => insight()],
    ["decision", decision],
    ["claim", correctedClaim],
  ] as const)("proposes a %s within its project", async (_kind, make) => {
    const { ref } = await make();
    const found = await source(ref);
    expectHarmless(found.text);
    expect(await knowledge.source(second, ref)).toBeNull();
    const foreign = await knowledge.create(second, {
      id: randomUUID(),
      source: { ...ref, sha256: found.sha256 },
      text: found.text,
      kind: "fact",
      reason: "",
      target: {
        mode: "create",
        scope: "project",
        path: "knowledge/a.md",
        title: "a",
      },
    });
    expect(foreign).toEqual({ ok: false, code: "source_unavailable" });
    // The database refuses it too.
    await expect(
      pool.query(
        `INSERT INTO knowledge_proposals (id, project_id, source_kind, source_record_id, source_record_seq, source_sha256, state, version)
         VALUES ($1, $2, $3, $4, $5, $6, 'proposed', 1)`,
        [
          randomUUID(),
          second,
          ref.record,
          ref.id,
          "seq" in ref ? ref.seq : null,
          found.sha256,
        ],
      ),
    ).rejects.toThrow(/not (a correction )?of this project/);

    const id = await propose({ ...ref, sha256: found.sha256 });
    expect((await approve(id)).ok).toBe(true);
    expect(await written(id)).toContain(found.text);
    // An insight has no number.
    if (ref.record === "insight")
      expect(await knowledge.source(first, { ...ref, seq: 1 })).toBeNull();
    expect((await knowledge.detail(first, id))!.source.record).toMatchObject({
      changed: false,
    });
  });

  it("proposes an unfavourable completed experiment only", async () => {
    const { store, id } = await opportunity();
    const hypothesisId = randomUUID();
    const hypothesis = { id: hypothesisId, statement: HOSTILE };
    expect((await store.addHypothesis(first, id, hypothesis)).status).toBe(
      "ok",
    );
    const added = await store.addExperiment(first, id, {
      id: randomUUID(),
      fields: {
        population: "",
        method: "",
        hypothesisId,
        type: "interview",
        measure: "Yes answers",
        successThreshold: "5 of 10",
        plannedStart: null,
        plannedEnd: null,
        costCeilingMinor: null,
        currency: null,
      },
    });
    expect(added.status).toBe("ok");
    const experiment = async () =>
      (await store.get(first, id))!.experiments[0]!;
    const ref = { record: "experiment", id: (await experiment()).id } as const;
    const move = async (to: string, outcome?: string) => {
      const moved = await store.moveExperiment(first, id, {
        experimentId: ref.id,
        expectedRevision: (await experiment()).revision,
        to,
        ...(outcome && { outcome }),
      });
      expect(moved.status).toBe("ok");
    };
    await move("planned");
    await move("running");
    await store.observe(first, id, {
      id: randomUUID(),
      experimentId: ref.id,
      observedOn: "2026-01-02",
      what: HOSTILE,
      source: "Call",
      quantity: 2,
      kind: "said",
    });
    expect(await knowledge.source(first, ref)).toBeNull();
    await move("completed", "not_met");
    const found = await source(ref);
    expect(found.text).toContain("Outcome: not met.");
    expect(found.text).toContain("Success threshold");
    expectHarmless(found.text);
    expect(await knowledge.source(second, ref)).toBeNull();
    const earlier = await propose({ ...ref, sha256: found.sha256 });

    // Becoming a venture changes no source, and its decision is one too.
    await pool.query(
      "UPDATE opportunities SET stage = 'validated' WHERE id = $1",
      [id],
    );
    const converted = await store.decide(first, id, {
      to: "venture",
      expectedDecision: 0,
      rationale: "It pays.",
    });
    expect(converted.status).toBe("ok");
    expect(await source(ref)).toEqual(found);
    expect((await approve(earlier)).ok).toBe(true);
    const conversion = { record: "decision", id, seq: 1 } as const;
    const { text, sha256 } = await source(conversion);
    expect(text).toContain("Changed from validated to venture.");
    for (const made of [
      { ...ref, sha256: found.sha256 },
      { ...conversion, sha256 },
    ])
      expect((await approve(await propose(made))).ok).toBe(true);
  });

  it("labels unsupported claims and says when the source changed", async () => {
    const made = await insight();
    const found = await source(made.ref);
    expect(found.outside).toBe(true);
    const id = await propose({ ...made.ref, sha256: found.sha256 });
    await made.change();
    const review = (await knowledge.detail(first, id))!;
    expect(review.source.record).toMatchObject({ changed: true });
    expect(review.after).toContain(`${OUTSIDE_LABEL}\n\n\`\`\``);
    // A stale copy of the source cannot start a proposal.
    await expect(
      propose({ ...made.ref, sha256: found.sha256 }),
    ).rejects.toThrow("review_outdated");
    expect((await approve(id)).ok).toBe(true);
    expect(await written(id)).toContain(OUTSIDE_LABEL);
  });

  it("labels a claim contradicted while the change is approved", async () => {
    const made = await insight("supported");
    const found = await source(made.ref);
    expect(found.outside).toBe(false);
    const id = await propose({ ...made.ref, sha256: found.sha256 });
    const review = (await knowledge.detail(first, id))!;
    let corrected = false;
    const racing = createKnowledgeService({
      db,
      workspaceId: workspace.id,
      workspaceDir: workspace.dir,
      store: createDocumentStore(db),
      redact: (text) => text,
      documents: {
        ...documents,
        reconcile: async () => {
          if (!corrected) await made.change();
          corrected = true;
          return documents.reconcile();
        },
      },
    });
    const outcome = await racing.approve(
      first,
      id,
      {
        version: review.version,
        textSha256: review.textSha256,
        path: review.target.path,
        expectedRevision: null,
      },
      "",
    );
    expect(outcome).toEqual({ ok: false, code: "review_outdated" });
    expect((await knowledge.detail(first, id))!.outside).toBe(true);
    expect((await approve(id)).ok).toBe(true);
    expect(await written(id)).toContain(OUTSIDE_LABEL);
  });

  it("proposes a corrected claim with both texts and the reason", async () => {
    const made = await correctedClaim();
    const found = await source(made.ref);
    expect(found).toMatchObject({
      author: "owner",
      outside: false,
      label: "Claim, version 2, from Post",
    });
    for (const part of ["Revenue doubled", HOSTILE, "Accounts, 1"])
      expect(found.text).toContain(part);
    // The first version corrected nothing, and there is no third.
    for (const seq of [1, 3])
      expect(await knowledge.source(first, { ...made.ref, seq })).toBeNull();
    const { record, id: claimId } = made.ref;
    expect(await knowledge.source(first, { record, id: claimId })).toBeNull();
    for (const [project, seq] of [
      [first, 1],
      [first, 3],
      [second, 2],
    ] as const)
      await expect(
        pool.query(
          `INSERT INTO knowledge_proposals (id, project_id, source_kind, source_record_id, source_record_seq, source_sha256, state, version)
           VALUES ($1, $2, 'claim', $3, $4, $5, 'proposed', 1)`,
          [randomUUID(), project, claimId, seq, found.sha256],
        ),
      ).rejects.toThrow(/not a correction of this project/);

    const id = await propose({ ...made.ref, sha256: found.sha256 });
    expect((await knowledge.detail(first, id))!.source.record).toMatchObject({
      changed: false,
      href: `/signals/${made.signalId}`,
    });
    // A later correction is seen, and its status asks for the label.
    await made.correct("contradicted");
    expect((await knowledge.detail(first, id))!.source.record).toMatchObject({
      changed: true,
    });
    expect(await approve(id)).toEqual({ ok: false, code: "review_outdated" });
    expect((await knowledge.detail(first, id))!.outside).toBe(true);
    // Supported again, the label stays.
    await made.correct("supported");
    expect((await approve(id)).ok).toBe(true);
    expect(await written(id)).toContain(OUTSIDE_LABEL);
  });

  it("labels a corrected claim that is not supported", async () => {
    const made = await correctedClaim("unverified");
    expect((await source(made.ref)).outside).toBe(true);
  });

  it("keeps the label through two documents and into the profile", async () => {
    const made = await insight();
    const found = await source(made.ref);
    const origin = await propose({ ...made.ref, sha256: found.sha256 });
    expect((await approve(origin)).ok).toBe(true);
    const store = createDocumentStore(db);
    /** An excerpt, without the fence around it, of what a proposal wrote. */
    async function excerpt(
      from: string,
      target: ProposalDraft["target"],
    ): Promise<string> {
      const path = (await knowledge.detail(first, from))!.target.path;
      const document = (await store.list(workspace.id)).find(
        (item) => item.path === path,
      )!;
      const next = await knowledge.create(first, {
        id: randomUUID(),
        source: {
          documentId: document.id,
          sha256: document.currentRevision,
        },
        text: "<b>out</b>",
        kind: "fact",
        reason: "",
        target,
      });
      if (!next.ok) throw new Error(next.code);
      const review = (await knowledge.detail(first, next.id))!;
      expect(review.outside).toBe(true);
      expect(review.after).toContain(
        `${OUTSIDE_LABEL}\n\n\`\`\`text\n<b>out</b>\n\`\`\``,
      );
      expect((await approve(next.id)).ok).toBe(true);
      return next.id;
    }
    const fresh = () =>
      ({
        mode: "create",
        scope: "project",
        path: `knowledge/${randomUUID()}.md`,
        title: "Copy",
      }) as const;
    const one = await excerpt(origin, fresh());
    const two = await excerpt(one, fresh());
    await excerpt(two, {
      mode: "create",
      scope: "owner",
      path: "brain/founder.md",
      title: "Owner profile",
    });
    const profile = await readFile(
      join(workspace.dir, "brain/founder.md"),
      "utf8",
    );
    expect(profile).toContain(OUTSIDE_LABEL);
  });

  it("keeps the label on an edit after the claims become supported", async () => {
    const made = await insight();
    const found = await source(made.ref);
    const id = await propose({ ...made.ref, sha256: found.sha256 });
    await made.change("supported");
    expect((await source(made.ref)).outside).toBe(false);
    const review = (await knowledge.detail(first, id))!;
    const edited = await knowledge.edit(first, id, 1, {
      text: "Rewritten.",
      kind: "fact",
      reason: "",
      target: {
        mode: "create",
        scope: "project",
        path: review.target.path.replace(/^projects\/[^/]+\//, ""),
        title: "Learned",
      },
    });
    expect(edited.ok).toBe(true);
    expect((await knowledge.detail(first, id))!.outside).toBe(true);
  });

  it("refuses another project's experiment in the database", async () => {
    await expect(
      pool.query(
        `INSERT INTO knowledge_proposals (id, project_id, source_kind, source_record_id, source_sha256, state, version)
         VALUES ($1, $2, 'experiment', $3, $4, 'proposed', 1)`,
        [randomUUID(), second, randomUUID(), "0".repeat(64)],
      ),
    ).rejects.toThrow(/not a completed one/);
  });
});
