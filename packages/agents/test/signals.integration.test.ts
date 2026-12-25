import { createHash, randomUUID } from "node:crypto";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProjectStore } from "../src/projects.js";
import {
  countSignals,
  createSignalStore,
  type SignalScope,
  type SignalStore,
} from "../src/signals.js";

let pool: pg.Pool;
let db: ReturnType<typeof createDatabase>;
let store: SignalStore;
let drop: () => Promise<void>;
let first: SignalScope;
let second: SignalScope;

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-signals",
    max: 10,
  });
  await runMigrations(pool);
  db = createDatabase(pool);
  store = createSignalStore(db);
  const projects = createProjectStore(db);
  const workspaceId = randomUUID();
  const registered = await projects.registerWorkspace(workspaceId);
  if (registered.status !== "registered") throw new Error(registered.reason);
  const other = randomUUID();
  await projects.createProject({ id: other, workspaceId, name: "Other" });
  first = { workspaceId, projectId: registered.initialProject.id };
  second = { workspaceId, projectId: other };
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

async function captured(content: string, scope = first) {
  const outcome = await store.capture(scope, { content });
  if (outcome.status === "rejected") throw new Error(outcome.reason);
  return outcome.id;
}

async function claimed(signalId: string, input: Record<string, unknown> = {}) {
  const outcome = await store.addClaim(first, signalId, {
    id: randomUUID(),
    statement: "A claim",
    kind: "fact",
    ...input,
  });
  if (outcome.status === "rejected") throw new Error(outcome.reason);
  return outcome.id;
}

describe("signal store", () => {
  it("keeps one copy of a text per project, also under concurrency", async () => {
    const content = "Same text, captured at once.";
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => store.capture(first, { content })),
    );
    expect(outcomes.filter((o) => o.status === "captured")).toHaveLength(1);
    expect(
      new Set(outcomes.map((o) => (o.status === "rejected" ? "" : o.id))).size,
    ).toBe(1);
    const id = await captured(content);
    expect((await store.get(first, id))?.signal.sha256).toBe(
      createHash("sha256").update(content).digest("hex"),
    );
    expect(await captured(content, second)).not.toBe(id);
  });

  it("refuses a publication date the database cannot store", async () => {
    expect(
      await store.capture(first, {
        content: "Dated text.",
        publishedOn: "0000-01-01",
      }),
    ).toEqual({ status: "rejected", reason: "invalid_input" });
  });

  it("answers not found across projects", async () => {
    const id = await captured("Scoped text about pelicans.");
    const claimId = await claimed(id);
    const notFound = { status: "rejected", reason: "not_found" };
    expect(await store.get(second, id)).toBeNull();
    expect(await store.setArchived(second, id, true)).toEqual(notFound);
    expect(
      await store.addClaim(second, id, {
        id: randomUUID(),
        statement: "x",
        kind: "fact",
      }),
    ).toEqual(notFound);
    expect(
      await store.addAssessment(second, id, {
        expectedVersion: 0,
        verdict: "actionable",
        summary: "x",
      }),
    ).toEqual(notFound);
    expect((await store.list(second, { query: "pelicans" })).total).toBe(0);
    // A claim of one signal cannot be used through another.
    const otherId = await captured("Another text.");
    const insight = {
      id: randomUUID(),
      statement: "s",
      implications: "i",
      claimIds: [claimId],
    };
    expect(await store.addInsight(first, otherId, insight)).toEqual(notFound);
    expect(
      await store.correctClaim(first, otherId, claimId, {
        statement: "x",
        kind: "fact",
        reason: "r",
        expectedVersion: 1,
      }),
    ).toEqual(notFound);
  });

  it("keeps claim and assessment versions and reports current support", async () => {
    const id = await captured("Revenue grew 40% last year.");
    expect(
      await store.addClaim(first, id, {
        id: randomUUID(),
        statement: "x",
        kind: "fact",
        excerpt: "not there",
      }),
    ).toEqual({ status: "rejected", reason: "excerpt_not_found" });
    expect(
      await store.addClaim(first, id, {
        id: randomUUID(),
        statement: "x",
        kind: "fact",
        status: "supported",
      }),
    ).toEqual({ status: "rejected", reason: "evidence_required" });
    const claimId = await claimed(id, { excerpt: "grew 40%" });
    await store.addInsight(first, id, {
      id: randomUUID(),
      statement: "Growth",
      implications: "Look closer",
      tags: ["growth"],
      claimIds: [claimId],
    });
    expect((await store.get(first, id))?.insights[0]?.support).toBe(
      "unsupported",
    );

    const correction = {
      statement: "Better claim",
      kind: "fact",
      status: "supported",
      evidence: [{ note: "Checked the filing" }],
      reason: "Verified",
      expectedVersion: 1,
    };
    const results = await Promise.all(
      [1, 2].map(() => store.correctClaim(first, id, claimId, correction)),
    );
    expect(results.map((r) => r.status).sort()).toEqual(["rejected", "saved"]);

    for (const expectedVersion of [0, 1]) {
      await store.addAssessment(first, id, {
        expectedVersion,
        verdict: "actionable",
        summary: "Worth a look",
      });
    }
    const detail = (await store.get(first, id))!;
    expect(detail.claims[0]!.versions.map((v) => v.statement)).toEqual([
      "Better claim",
      "A claim",
    ]);
    expect(detail.claims[0]!.versions[1]).toMatchObject({
      excerptStart: 8,
      excerptEnd: 16,
    });
    expect(detail.assessments.map((a) => a.version)).toEqual([2, 1]);
    expect(detail.assessments[0]).toMatchObject({ mean: null, coverage: 0 });
    expect(detail.signal.state).toBe("assessed");
    const insights = await store.listInsights(first, { query: "growth" });
    expect(insights.insights[0]?.support).toBe("supported");
    expect((await store.listInsights(second)).total).toBe(0);
  });

  it("records a repeated claim and insight once and refuses a changed one", async () => {
    const id = await captured("Repeated requests about herons.");
    const other = await captured("Another text about herons.");
    const conflict = { status: "rejected", reason: "conflict" };
    const claim = {
      id: randomUUID(),
      statement: "Herons wait",
      excerpt: "herons",
      kind: "fact",
      status: "supported",
      evidence: [{ note: "Seen", stance: "supports" }],
    };
    const addClaim = (change = {}) =>
      store.addClaim(first, id, { ...claim, ...change });
    for (const result of await Promise.all([addClaim(), addClaim()])) {
      expect(result).toEqual({ status: "saved", id: claim.id });
    }
    for (const change of [
      { statement: "Herons hurry" },
      { excerpt: "" },
      { kind: "opinion" },
      { evidence: [{ note: "Heard" }] },
    ]) {
      expect(await addClaim(change)).toEqual(conflict);
    }
    expect(
      await store.addClaim(first, other, { ...claim, excerpt: "herons" }),
    ).toEqual(conflict);
    // A later correction does not turn the first request into another.
    await store.correctClaim(first, id, claim.id, {
      statement: "Herons stand",
      kind: "fact",
      reason: "Clearer",
      expectedVersion: 1,
    });
    expect(await addClaim()).toEqual({ status: "saved", id: claim.id });

    const second = await claimed(id);
    const insight = {
      id: randomUUID(),
      statement: "Patience",
      implications: "Wait",
      tags: ["birds"],
      claimIds: [second, claim.id],
    };
    const addInsight = (change = {}) =>
      store.addInsight(first, id, { ...insight, ...change });
    for (const result of await Promise.all([addInsight(), addInsight()])) {
      expect(result).toEqual({ status: "saved", id: insight.id });
    }
    for (const change of [
      { implications: "Hurry" },
      { tags: [] },
      { claimIds: [claim.id] },
      { claimIds: [] },
    ]) {
      expect(await addInsight(change)).toEqual(conflict);
    }
    const found = (await store.get(first, id))!;
    expect(found.claims.map((entry) => entry.id)).toEqual([claim.id, second]);
    expect(found.insights).toHaveLength(1);
    expect(found.insights[0]?.claims).toHaveLength(2);
  });

  it("records a repeated assessment once and refuses one made from an older version", async () => {
    const id = await captured("Assessed twice.");
    const stale = { status: "rejected", reason: "stale" };
    const assessment = {
      expectedVersion: 0,
      verdict: "actionable",
      summary: "First",
      scores: { novelty: { score: 4, reason: "New" } },
    };
    const assess = (change = {}) =>
      store.addAssessment(first, id, { ...assessment, ...change });
    expect(await assess({ expectedVersion: 1 })).toEqual(stale);
    for (const result of await Promise.all([assess(), assess()])) {
      expect(result).toEqual({ status: "saved", version: 1 });
    }
    expect(await assess({ summary: "Changed" })).toEqual(stale);
    expect(
      await assess({ scores: { novelty: { score: 5, reason: "New" } } }),
    ).toEqual(stale);
    expect(await assess({ expectedVersion: 1, summary: "Second" })).toEqual({
      status: "saved",
      version: 2,
    });
    // Still the first request, after a newer version.
    expect(await assess()).toEqual({ status: "saved", version: 1 });
    expect((await store.get(first, id))!.assessments).toHaveLength(2);
  });

  it("filters by state, archives, restores, searches and counts", async () => {
    const id = await captured("A 100% unique_marker text.");
    const found = async (state: "inbox" | "archived") =>
      (await store.list(first, { state, query: "0% unique_" })).signals.map(
        (signal) => signal.id,
      );
    expect(await found("inbox")).toEqual([id]);
    const before = await countSignals(db, first.workspaceId, first.projectId);
    await store.setArchived(first, id, true);
    expect(await found("inbox")).toEqual([]);
    expect(await found("archived")).toEqual([id]);
    expect(await countSignals(db, first.workspaceId, first.projectId)).toBe(
      before - 1,
    );
    expect(await countSignals(db, first.workspaceId)).toBeGreaterThan(
      before - 1,
    );
    await store.setArchived(first, id, false);
    expect(await found("inbox")).toEqual([id]);
  });

  it("refuses in the database to change or remove what was stored", async () => {
    const id = await captured("Immutable original.");
    await claimed(id);
    await store.addAssessment(first, id, {
      expectedVersion: 0,
      verdict: "promotional",
      summary: "s",
    });
    await store.addInsight(first, id, {
      id: randomUUID(),
      statement: "s",
      implications: "i",
    });
    for (const statement of [
      "UPDATE signals SET content = 'changed'",
      "UPDATE signals SET title = 'changed'",
      "DELETE FROM signals",
      "UPDATE signal_claim_versions SET statement = 'changed'",
      "DELETE FROM signal_claim_versions",
      "UPDATE signal_assessments SET summary = 'changed'",
      "DELETE FROM signal_insights",
      "TRUNCATE signal_assessments",
      "TRUNCATE signals CASCADE",
    ]) {
      await expect(pool.query(statement), statement).rejects.toThrow(
        /never changed or deleted|immutable/,
      );
    }
  });

  it("refuses in the database a claim linked across signals", async () => {
    const a = await captured("Signal A.");
    const b = await captured("Signal B.");
    const claimId = await claimed(a);
    await store.addInsight(first, b, {
      id: randomUUID(),
      statement: "s",
      implications: "i",
    });
    const insightId = (await store.get(first, b))!.insights[0]!.id;
    await expect(
      pool.query("INSERT INTO signal_insight_claims VALUES ($1, $2, $3)", [
        insightId,
        claimId,
        b,
      ]),
    ).rejects.toThrow(/foreign key/);
  });
});
