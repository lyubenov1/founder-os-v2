import { randomUUID } from "node:crypto";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOpportunityStore,
  type OpportunityStore,
} from "../src/opportunities.js";
import { createProjectStore } from "../src/projects.js";
import { createSignalStore, type SignalStore } from "../src/signals.js";

let pool: pg.Pool;
let store: OpportunityStore;
let signals: SignalStore;
let drop: () => Promise<void>;
const workspaceId = randomUUID();
const second = randomUUID();
let first: string;

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-links",
    max: 10,
  });
  await runMigrations(pool);
  const db = createDatabase(pool);
  store = createOpportunityStore(db);
  signals = createSignalStore(db);
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspaceId);
  if (registered.status !== "registered") throw new Error(registered.reason);
  first = registered.initialProject.id;
  await projects.createProject({ id: second, workspaceId, name: "Second" });
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

async function evidence(projectId: string) {
  const scope = { workspaceId, projectId };
  const captured = await signals.capture(scope, { content: randomUUID() });
  if (captured.status === "rejected") throw new Error(captured.reason);
  const insight = await signals.addInsight(scope, captured.id, {
    id: randomUUID(),
    statement: "People wait.",
    implications: "Speed matters.",
    tags: [],
    claimIds: [],
  });
  if (insight.status !== "saved") throw new Error("insight");
  return {
    scope,
    signalId: captured.id,
    insightId: (insight as { id: string }).id,
  };
}

const request = (link: { signalId: string; insightId: string | null }) => ({
  id: randomUUID(),
  fields: { name: "Queues" },
  link: { ...link, role: "supports", note: "" },
});

const refused = (reason: string) => ({ status: "rejected", reason });
const count = async (table: string) => {
  const { rows } = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM ${table}`,
  );
  return rows[0]!.total;
};

describe("opportunity links", () => {
  it("creates one opportunity with its first link however often it is sent", async () => {
    const { signalId, insightId } = await evidence(first);
    const sent = request({ signalId, insightId });
    const create = () => store.createFromEvidence(first, sent);
    for (const result of await Promise.all([create(), create(), create()])) {
      expect(result).toEqual({ status: "ok", id: sent.id });
    }
    const found = (await store.get(first, sent.id))!;
    expect(found.links).toHaveLength(1);
    expect(found.links[0]).toMatchObject({
      statement: "People wait.",
      verdict: null,
      support: "unsupported",
      changes: [],
    });
    for (const changed of [
      { ...sent, link: { ...sent.link, insightId: null } },
      { ...sent, link: { ...sent.link, role: "contradicts" } },
      { ...sent, link: { ...sent.link, note: "Later" } },
      { ...sent, fields: { name: "Queues, edited" } },
      { ...sent, fields: { ...sent.fields, problem: "Edited" } },
    ]) {
      expect(await store.createFromEvidence(first, changed)).toEqual(
        refused("conflict"),
      );
    }
    // Later edits of the record do not turn the first request into another.
    await store.edit(first, sent.id, {
      expectedRevision: 1,
      fields: { name: "Renamed" },
    });
    expect(await create()).toEqual({ status: "ok", id: sent.id });
  });

  it("keeps the signal label while the claims of its insight are not all supported", async () => {
    const { scope, signalId } = await evidence(first);
    const claimIds = [randomUUID(), randomUUID()];
    const claim = {
      statement: "Claim",
      excerpt: "",
      kind: "fact",
      status: "unverified",
      evidence: [],
    };
    for (const id of claimIds)
      await signals.addClaim(scope, signalId, { ...claim, id });
    const insightId = randomUUID();
    await signals.addInsight(scope, signalId, {
      id: insightId,
      statement: "Both hold.",
      implications: "Go.",
      tags: [],
      claimIds,
    });
    const start = async (insight: string | null) => {
      const sent = request({ signalId, insightId: insight });
      await store.createFromEvidence(first, sent);
      return sent.id;
    };
    const fromInsight = await start(insightId);
    const fromSignal = await start(null);
    const written = randomUUID();
    await store.create(first, { id: written, fields: { name: "Mine" } });
    await store.link(first, written, {
      signalId,
      insightId,
      role: "supports",
      note: "",
    });
    const originOf = async (id: string) => (await store.get(first, id))!.origin;
    const correct = (
      claimId: string,
      expectedVersion: number,
      status: string,
    ) =>
      signals.correctClaim(scope, signalId, claimId, {
        ...claim,
        status,
        evidence: [{ note: "Checked." }],
        expectedVersion,
        reason: "Checked",
      });
    const labelled = { signalId, insightId, model: false, outside: true };

    // New words and a removed link change nothing.
    await store.edit(first, fromInsight, {
      expectedRevision: 1,
      fields: { name: "Mine" },
    });
    const [link] = (await store.get(first, fromInsight))!.links;
    await store.unlink(first, fromInsight, { linkId: link!.id });
    expect(await originOf(fromInsight)).toEqual(labelled);
    await correct(claimIds[0]!, 1, "supported");
    expect(await originOf(fromInsight)).toEqual(labelled);
    await correct(claimIds[1]!, 1, "supported");
    expect(await originOf(fromInsight)).toBeNull();
    // The captured text itself is never checked as a whole.
    expect(await originOf(fromSignal)).toEqual({
      ...labelled,
      insightId: null,
    });
    await correct(claimIds[1]!, 2, "contradicted");
    expect(await originOf(fromInsight)).toEqual(labelled);
    // A link alone gives no label.
    expect(await originOf(written)).toBeNull();
  });

  it("creates nothing and links nothing across projects", async () => {
    const mine = await evidence(first);
    const theirs = await evidence(second);
    const before = await count("opportunities");
    for (const link of [
      { signalId: theirs.signalId, insightId: null },
      { signalId: mine.signalId, insightId: theirs.insightId },
    ]) {
      expect(await store.createFromEvidence(first, request(link))).toEqual(
        refused("not_found"),
      );
    }
    expect(await count("opportunities")).toBe(before);
    const sent = request({ signalId: mine.signalId, insightId: null });
    await store.createFromEvidence(first, sent);
    expect(
      await store.link(first, sent.id, {
        ...sent.link,
        signalId: theirs.signalId,
      }),
    ).toEqual(refused("not_found"));
    expect(await store.link(second, sent.id, sent.link)).toEqual(
      refused("not_found"),
    );
    // Own signal with another project's insight: refused by the database.
    await expect(
      pool.query(
        `INSERT INTO opportunity_links (id, project_id, opportunity_id, signal_id, insight_id, role, note) VALUES ($1, $2, $3, $4, $5, 'supports', '')`,
        [randomUUID(), first, sent.id, mine.signalId, theirs.insightId],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    // The database refuses another project's signal too, whichever project the
    // row names.
    for (const project of [first, second]) {
      await expect(
        pool.query(
          `INSERT INTO opportunity_links (id, project_id, opportunity_id, signal_id, role, note) VALUES ($1, $2, $3, $4, 'supports', '')`,
          [randomUUID(), project, sent.id, theirs.signalId],
        ),
      ).rejects.toMatchObject({ code: "23503" });
    }
  });

  it("shows that a signal was archived after it was linked", async () => {
    const { scope, signalId } = await evidence(first);
    const sent = request({ signalId, insightId: null });
    await store.createFromEvidence(first, sent);
    await signals.setArchived(scope, signalId, true);
    expect((await store.get(first, sent.id))!.links[0]!.changes).toEqual([
      "archived",
    ]);
  });

  it("records removal, shows later changes and keeps every link", async () => {
    const { scope, signalId } = await evidence(first);
    const sent = request({ signalId, insightId: null });
    await store.createFromEvidence(first, sent);
    await signals.addClaim(scope, signalId, {
      id: randomUUID(),
      statement: "Later claim",
      excerpt: "",
      kind: "fact",
      status: "unverified",
      evidence: [],
    });
    await signals.addAssessment(scope, signalId, {
      expectedVersion: 0,
      verdict: "promotional",
      summary: "An ad.",
      limitations: "",
      scores: {},
    });
    const [link] = (await store.get(first, sent.id))!.links;
    expect(link).toMatchObject({
      verdict: "promotional",
      changes: ["claims", "assessment"],
    });
    expect(await signals.linkedOpportunities(scope, signalId)).toMatchObject([
      { name: "Queues", role: "supports" },
    ]);
    const unlink = () => store.unlink(first, sent.id, { linkId: link!.id });
    expect(await unlink()).toEqual({ status: "ok" });
    expect(await unlink()).toEqual({ status: "ok" });
    expect(await signals.linkedOpportunities(scope, signalId)).toEqual([]);
    expect(await store.link(first, sent.id, sent.link)).toEqual({
      status: "ok",
    });
    const links = (await store.get(first, sent.id))!.links;
    expect(links.map((l) => l.removedAt === null)).toEqual([false, true]);
    expect(
      await store.link(first, sent.id, { ...sent.link, role: "contradicts" }),
    ).toEqual(refused("conflict"));
    for (const statement of [
      "DELETE FROM opportunity_links",
      "UPDATE opportunity_links SET note = 'x'",
      "UPDATE opportunity_links SET removed_at = NULL WHERE removed_at IS NOT NULL",
      "TRUNCATE opportunity_links",
    ]) {
      await expect(pool.query(statement), statement).rejects.toMatchObject({
        code: "23001",
      });
    }
  });
});
