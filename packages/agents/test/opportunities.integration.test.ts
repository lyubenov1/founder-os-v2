import { randomUUID } from "node:crypto";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOpportunityStore,
  type OpportunityStore,
} from "../src/opportunities.js";
import {
  DEFAULT_WEIGHTS,
  OPPORTUNITY_DIMENSIONS,
  type Stage,
} from "../src/opportunity-rules.js";
import { createProjectStore } from "../src/projects.js";

let pool: pg.Pool;
let store: OpportunityStore;
let drop: () => Promise<void>;
const workspaceId = randomUUID();
let first: string;
const second = randomUUID();

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-opportunities",
    max: 10,
  });
  await runMigrations(pool);
  const db = createDatabase(pool);
  store = createOpportunityStore(db);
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

async function capture(project = first, name = "Invoices") {
  const id = randomUUID();
  expect(await store.create(project, { id, fields: { name } })).toEqual({
    status: "ok",
    id,
  });
  return id;
}

const read = async (id: string) => (await store.get(first, id))!;

async function move(id: string, to: Stage, extra: object = {}) {
  const { decisionSeq } = await read(id);
  return store.decide(first, id, {
    to,
    expectedDecision: decisionSeq,
    rationale: "Because.",
    ...extra,
  });
}

const experiment = (hypothesisId: string) => ({
  hypothesisId,
  type: "interview",
  population: "Owners",
  method: "Call",
  measure: "Yes answers",
  successThreshold: "3 of 5",
  plannedStart: null,
  plannedEnd: null,
  costCeilingMinor: 5000,
  currency: "EUR",
});

async function newExperiment(id: string) {
  const hypothesisId = randomUUID();
  const added = await store.addHypothesis(first, id, {
    id: hypothesisId,
    statement: "They pay.",
  });
  if (added.status !== "ok") throw new Error(added.reason);
  const experimentId = randomUUID();
  const made = await store.addExperiment(first, id, {
    id: experimentId,
    fields: experiment(hypothesisId),
  });
  if (made.status !== "ok") throw new Error(made.reason);
  return { experimentId, hypothesisId };
}

const latest = async (id: string, experimentId: string) =>
  (await read(id)).experiments.find((e) => e.id === experimentId)!;

async function moveExperiment(
  id: string,
  experimentId: string,
  to: string,
  extra: object = {},
) {
  const { revision } = await latest(id, experimentId);
  return store.moveExperiment(first, id, {
    experimentId,
    expectedRevision: revision,
    to,
    ...extra,
  });
}

const observation = (experimentId: string) => ({
  id: randomUUID(),
  experimentId,
  observedOn: "2026-01-02",
  what: "Two of five paid.",
  source: "Call notes",
  quantity: 2,
  kind: "did",
});

const refused = (reason: string) => ({ status: "rejected", reason });

describe("opportunity store", () => {
  it("answers not found for another project's records and counts by scope", async () => {
    const mine = await capture(first);
    const theirs = await capture(second, "Theirs");
    expect(await store.get(first, theirs)).toBeNull();
    expect((await store.list(first)).map((o) => o.id)).not.toContain(theirs);
    const attempts = [
      store.edit(first, theirs, {
        expectedRevision: 1,
        fields: { name: "Mine now" },
      }),
      store.decide(first, theirs, {
        to: "screening",
        expectedDecision: 0,
        rationale: "x",
      }),
      store.addHypothesis(first, theirs, { id: randomUUID(), statement: "x" }),
    ];
    for (const result of await Promise.all(attempts)) {
      expect(result).toEqual(refused("not_found"));
    }
    // A hypothesis of another opportunity cannot be borrowed.
    const { hypothesisId } = await newExperiment(mine);
    const other = await capture();
    expect(
      await store.addExperiment(first, other, {
        id: randomUUID(),
        fields: experiment(hypothesisId),
      }),
    ).toEqual(refused("not_found"));
    const all = await store.countOpenOpportunities(workspaceId);
    expect(await store.countOpenOpportunities(workspaceId, second)).toBe(1);
    expect(await store.countOpenOpportunities(workspaceId, first)).toBe(
      all - 1,
    );
    expect(await store.countOpenOpportunities(randomUUID(), second)).toBe(0);
    await move(mine, "parked");
    expect(await store.countOpenOpportunities(workspaceId)).toBe(all - 1);
  });

  it("refuses a stale edit with the current text and keeps revisions", async () => {
    const id = await capture();
    const edit = (name: string) =>
      store.edit(first, id, { expectedRevision: 1, fields: { name } });
    const results = await Promise.all([edit("A"), edit("B")]);
    expect(results.map((r) => r.status).sort()).toEqual(["ok", "rejected"]);
    const found = await read(id);
    expect(results.find((r) => r.status === "rejected")).toEqual({
      ...refused("stale"),
      currentRevision: 2,
      currentFields: found.fields,
    });
    expect(found.revisions.map((r) => r.fields.name)).toEqual([
      "Invoices",
      found.name,
    ]);
    expect(found.fields.customer).toBe("");
  });

  it("compares a repeated capture with what was first captured", async () => {
    const sent = {
      id: randomUUID(),
      fields: { name: "Once", problem: "Late payment" },
    };
    const create = (fields: object = sent.fields) =>
      store.create(first, { id: sent.id, fields });
    const ok = { status: "ok", id: sent.id };
    expect(await Promise.all([create(), create()])).toEqual([ok, ok]);
    expect(await create({ ...sent.fields, problem: "Other" })).toEqual(
      refused("conflict"),
    );
    const edited = { name: "Renamed", problem: "Other" };
    await store.edit(first, sent.id, { expectedRevision: 1, fields: edited });
    expect(await create()).toEqual(ok);
    expect(await create(edited)).toEqual(refused("conflict"));
    expect((await read(sent.id)).revisions).toHaveLength(2);
    expect(await store.create(second, sent)).toEqual(refused("conflict"));
  });

  it("applies one of two concurrent decisions", async () => {
    const id = await capture();
    const decide = (to: string) =>
      store.decide(first, id, { to, expectedDecision: 0, rationale: "x" });
    const results = await Promise.all([decide("screening"), decide("parked")]);
    expect(results.map((r) => r.status).sort()).toEqual(["ok", "rejected"]);
    expect((await read(id)).decisions).toHaveLength(1);
    expect(await move(id, "validating")).toEqual(refused("not_allowed"));
  });

  it("needs confirmed evidence to validate, and reopening keeps the rule", async () => {
    const id = await capture();
    for (const stage of ["screening", "researching", "validating"] as const) {
      expect(await move(id, stage)).toEqual({ status: "ok" });
    }
    expect(await move(id, "validated")).toEqual(refused("evidence_required"));

    const { experimentId } = await newExperiment(id);
    await moveExperiment(id, experimentId, "planned");
    await moveExperiment(id, experimentId, "running");
    expect(
      await moveExperiment(id, experimentId, "completed", { outcome: "met" }),
    ).toEqual(refused("observation_required"));
    await store.observe(first, id, observation(experimentId));
    expect(await moveExperiment(id, experimentId, "completed")).toEqual(
      refused("outcome_required"),
    );
    await moveExperiment(id, experimentId, "completed", { outcome: "not_met" });

    expect(await move(id, "validated")).toEqual(
      refused("confirmation_required"),
    );
    const confirmed = { confirmedEvidence: [experimentId] };
    expect(await move(id, "validated", confirmed)).toEqual({ status: "ok" });
    await move(id, "rejected");
    expect(await move(id, "validated")).toEqual(
      refused("confirmation_required"),
    );
    expect(await move(id, "validated", confirmed)).toEqual({ status: "ok" });
  });

  it("keeps an earlier threshold, needs a reason, and freezes results", async () => {
    const id = await capture();
    const { experimentId, hypothesisId } = await newExperiment(id);
    const edit = async (fields: object, thresholdReason = "") =>
      store.editExperiment(first, id, {
        experimentId,
        expectedRevision: (await latest(id, experimentId)).revision,
        fields: { ...experiment(hypothesisId), ...fields },
        thresholdReason,
      });
    await edit({ measure: "" });
    expect(await moveExperiment(id, experimentId, "planned")).toEqual(
      refused("measure_required"),
    );
    await edit({});
    await moveExperiment(id, experimentId, "planned");
    expect(await edit({ successThreshold: "1 of 5" })).toEqual(
      refused("reason_required"),
    );
    expect(await edit({ measure: "Other" }, "x")).toEqual(
      refused("measure_fixed"),
    );
    // The result must count for the belief it was planned to test.
    const otherId = randomUUID();
    await store.addHypothesis(first, id, { id: otherId, statement: "Other." });
    expect(await edit({ hypothesisId: otherId })).toEqual(
      refused("hypothesis_fixed"),
    );
    expect(
      await edit({
        hypothesisId: hypothesisId.toUpperCase(),
        method: "Visit",
      }),
    ).toEqual({ status: "ok" });
    await edit({ successThreshold: "1 of 5" }, "Fewer calls.");
    expect((await latest(id, experimentId)).thresholdChanges).toMatchObject([
      { previous: "3 of 5", next: "1 of 5", reason: "Fewer calls." },
    ]);
    await moveExperiment(id, experimentId, "abandoned");
    expect(await edit({})).toEqual(refused("not_allowed"));
    expect(await store.observe(first, id, observation(experimentId))).toEqual(
      refused("not_allowed"),
    );
  });

  it("records a repeated observation once", async () => {
    const id = await capture();
    const { experimentId } = await newExperiment(id);
    await moveExperiment(id, experimentId, "planned");
    await moveExperiment(id, experimentId, "running");
    const sent = observation(experimentId);
    const twice = await Promise.all([
      store.observe(first, id, sent),
      store.observe(first, id, sent),
    ]);
    expect(twice).toEqual([{ status: "ok" }, { status: "ok" }]);
    expect((await latest(id, experimentId)).observations).toHaveLength(1);
    expect(
      await store.observe(first, id, { ...sent, what: "Another." }),
    ).toEqual(refused("conflict"));
    await moveExperiment(id, experimentId, "completed", { outcome: "met" });
    expect(await store.observe(first, id, sent)).toEqual({ status: "ok" });
  });

  it("refuses text and dates the database cannot store", async () => {
    const id = await capture();
    const { experimentId, hypothesisId } = await newExperiment(id);
    const attempts = [
      store.create(first, { id: randomUUID(), fields: { name: "\ud800" } }),
      store.addExperiment(first, id, {
        id: randomUUID(),
        fields: { ...experiment(hypothesisId), plannedStart: "0000-01-01" },
      }),
      store.observe(first, id, {
        ...observation(experimentId),
        observedOn: "0000-01-01",
      }),
    ];
    for (const result of await Promise.all(attempts)) {
      expect(result).toEqual(refused("invalid_input"));
    }
  });

  it("adds a repeated hypothesis and experiment once", async () => {
    const id = await capture();
    const other = await capture();
    const hypothesis = { id: randomUUID(), statement: "Once." };
    const add = () => store.addHypothesis(first, id, hypothesis);
    for (const result of await Promise.all([add(), add()])) {
      expect(result).toEqual({ status: "ok", id: hypothesis.id });
    }
    const made = { id: randomUUID(), fields: experiment(hypothesis.id) };
    await store.addExperiment(first, id, made);
    await store.addExperiment(first, id, made);
    const found = await read(id);
    expect(found.hypotheses).toHaveLength(1);
    expect(found.experiments).toHaveLength(1);
    expect(await store.addHypothesis(first, other, hypothesis)).toEqual(
      refused("conflict"),
    );
    expect(
      await store.addHypothesis(first, id, {
        ...hypothesis,
        statement: "Changed.",
      }),
    ).toEqual(refused("conflict"));
    expect((await read(id)).hypotheses[0]?.statement).toBe("Once.");
  });

  it("says that an experiment sent again with other content exists already", async () => {
    const id = await capture();
    const { experimentId, hypothesisId } = await newExperiment(id);
    const original = experiment(hypothesisId);
    const add = (fields: object, opportunity = id) =>
      store.addExperiment(first, opportunity, { id: experimentId, fields });
    // A changed repeat.
    expect(await add({ ...original, method: "Other" })).toEqual(
      refused("already_added"),
    );
    // The first request again, after the draft was edited.
    await store.editExperiment(first, id, {
      experimentId,
      expectedRevision: 1,
      fields: { ...original, method: "Visit" },
    });
    expect(await add(original)).toEqual(refused("already_added"));
    expect((await latest(id, experimentId)).method).toBe("Visit");
    expect((await read(id)).experiments).toHaveLength(1);
    // Another opportunity's experiment is not named.
    const other = await capture();
    const own = await newExperiment(other);
    expect(await add(experiment(own.hypothesisId), other)).toEqual(
      refused("conflict"),
    );
  });

  it("refuses every child action from another project", async () => {
    const mine = await capture();
    const { experimentId, hypothesisId } = await newExperiment(mine);
    await moveExperiment(mine, experimentId, "planned");
    await moveExperiment(mine, experimentId, "running");
    const sent = observation(experimentId);
    await store.observe(first, mine, sent);
    const dimensions = Object.fromEntries(
      OPPORTUNITY_DIMENSIONS.map((d) => [d, { score: null, reason: "" }]),
    );
    const { revision } = await latest(mine, experimentId);
    const attempts = [
      store.score(second, mine, {
        expectedVersion: 0,
        expectedWeights: 1,
        dimensions,
      }),
      store.observe(second, mine, observation(experimentId)),
      store.moveExperiment(second, mine, {
        experimentId,
        expectedRevision: revision,
        to: "abandoned",
      }),
      store.editExperiment(second, mine, {
        experimentId,
        expectedRevision: revision,
        fields: experiment(hypothesisId),
      }),
      store.setHypothesisStatus(second, mine, {
        hypothesisId,
        status: "supported",
      }),
    ];
    for (const result of await Promise.all(attempts)) {
      expect(result).toEqual(refused("not_found"));
    }
    // Another opportunity can neither use the experiment nor the ID.
    const theirs = await capture(second);
    expect(await store.observe(second, theirs, sent)).toEqual(
      refused("not_found"),
    );
    const own = await capture();
    const next = await newExperiment(own);
    await moveExperiment(own, next.experimentId, "planned");
    await moveExperiment(own, next.experimentId, "running");
    expect(
      await store.observe(first, own, {
        ...observation(next.experimentId),
        id: sent.id,
      }),
    ).toEqual(refused("conflict"));
  });

  it("takes no evidence from an abandoned experiment", async () => {
    const id = await capture();
    for (const stage of ["screening", "researching", "validating"] as const) {
      await move(id, stage);
    }
    const { experimentId } = await newExperiment(id);
    await moveExperiment(id, experimentId, "planned");
    await moveExperiment(id, experimentId, "running");
    await store.observe(first, id, observation(experimentId));
    await moveExperiment(id, experimentId, "abandoned");
    expect(
      await move(id, "validated", { confirmedEvidence: [experimentId] }),
    ).toEqual(refused("evidence_required"));
  });

  it("keeps the stage to return to when parked is then rejected", async () => {
    const id = await capture();
    await move(id, "screening");
    await move(id, "parked");
    await move(id, "rejected");
    expect((await read(id)).targets).toEqual([
      "captured",
      "screening",
      "parked",
    ]);
    expect(await move(id, "researching")).toEqual(refused("not_allowed"));
    expect(await move(id, "screening")).toEqual({ status: "ok" });
  });

  it("keeps observing and completing at the same time consistent", async () => {
    const id = await capture();
    for (let round = 0; round < 5; round += 1) {
      const { experimentId } = await newExperiment(id);
      await moveExperiment(id, experimentId, "planned");
      await moveExperiment(id, experimentId, "running");
      const [observed, completed] = await Promise.all([
        store.observe(first, id, observation(experimentId)),
        moveExperiment(id, experimentId, "completed", { outcome: "met" }),
      ]);
      // Completion either saw the observation or was refused without it.
      expect(observed).toEqual({ status: "ok" });
      const found = await latest(id, experimentId);
      expect(found.observations).toHaveLength(1);
      expect([found.state, completed]).toEqual(
        completed.status === "ok"
          ? ["completed", { status: "ok" }]
          : ["running", refused("observation_required")],
      );
    }
  });

  it("keeps each score with the weights it was made with", async () => {
    const id = await capture(second);
    const dimensions = Object.fromEntries(
      OPPORTUNITY_DIMENSIONS.map((d) => [
        d,
        d === "pain"
          ? { score: 6, reason: "Often." }
          : { score: null, reason: "" },
      ]),
    );
    const score = (expectedVersion: number, expectedWeights: number) =>
      store.score(second, id, { expectedVersion, expectedWeights, dimensions });
    expect(await score(0, 1)).toEqual({ status: "ok" });
    const weights = { ...DEFAULT_WEIGHTS, pain: 30, reach: 10 };
    await store.setWeights(second, { expectedVersion: 1, weights });
    expect(
      await store.setWeights(second, { expectedVersion: 1, weights }),
    ).toEqual(refused("stale"));
    expect(await score(0, 2)).toEqual(refused("stale"));
    // The owner saw the earlier weights.
    expect(await score(1, 1)).toEqual(refused("stale"));
    expect(await score(1, 2)).toEqual({ status: "ok" });
    const found = (await store.get(second, id))!;
    expect(
      found.scores.map((s) => [s.weightsVersion, s.scoredWeight, s.mean]),
    ).toEqual([
      [1, 25, 6],
      [2, 30, 6],
    ]);
    expect((await store.weights(first)).version).toBe(1);
    expect((await store.list(second)).find((o) => o.id === id)!.score).toEqual({
      mean: 6,
      scoredWeight: 30,
    });
  });

  it("refuses to rewrite or delete history in the database", async () => {
    const id = await capture();
    const { experimentId } = await newExperiment(id);
    await move(id, "screening");
    await moveExperiment(id, experimentId, "planned");
    await moveExperiment(id, experimentId, "running");
    await store.observe(first, id, observation(experimentId));
    await moveExperiment(id, experimentId, "completed", { outcome: "met" });
    for (const statement of [
      'UPDATE opportunity_revisions SET fields = \'{"name":"x"}\'',
      "UPDATE opportunity_decisions SET rationale = 'x'",
      "DELETE FROM opportunity_observations",
      "UPDATE opportunity_experiments SET outcome = 'not_met' WHERE state = 'completed'",
      "DELETE FROM opportunities",
      "TRUNCATE opportunity_scores",
      `UPDATE opportunities SET project_id = '${second}'`,
      "UPDATE opportunity_hypotheses SET statement = 'x'",
      "DELETE FROM opportunity_hypotheses",
      "DELETE FROM opportunity_experiments",
      "UPDATE opportunity_experiments SET created_at = now() WHERE state = 'completed'",
      `UPDATE opportunity_experiments SET opportunity_id = '${randomUUID()}'`,
      "UPDATE opportunity_weights SET weights = '{}'",
      "DELETE FROM opportunity_weights",
      "UPDATE opportunity_threshold_changes SET reason = 'x'",
      "DELETE FROM opportunity_threshold_changes",
      "TRUNCATE opportunity_weights",
      "TRUNCATE opportunity_threshold_changes",
      "TRUNCATE opportunity_hypotheses CASCADE",
      "TRUNCATE opportunity_experiments CASCADE",
    ]) {
      const table = /opportunit\w+/.exec(statement)![0];
      const { rowCount } = await pool.query(`SELECT 1 FROM ${table} LIMIT 1`);
      // A row trigger proves nothing on an empty table.
      expect(rowCount, table).toBe(1);
      await expect(pool.query(statement), statement).rejects.toMatchObject({
        code: "23001",
      });
    }
  });
});
