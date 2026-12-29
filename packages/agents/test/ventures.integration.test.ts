import { randomUUID } from "node:crypto";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createOpportunityStore,
  type OpportunityStore,
} from "../src/opportunities.js";
import { createProjectStore } from "../src/projects.js";
import { createSignalStore } from "../src/signals.js";
import { createVentureStore, type VentureStore } from "../src/ventures.js";
import { storedOpportunity } from "./venture-fixtures.js";

let pool: pg.Pool;
let store: VentureStore;
let opportunities: OpportunityStore;
let signals: ReturnType<typeof createSignalStore>;
let projects: ReturnType<typeof createProjectStore>;
let drop: () => Promise<void>;
const workspaceId = randomUUID();
/** Another project, which has its own venture. */
const other = randomUUID();
let otherVenture: string;
let project: string;

const refused = (reason: string) => ({ status: "rejected", reason });
const ok = expect.objectContaining({ status: "ok" }) as unknown;

async function newProject(id = randomUUID()) {
  await projects.createProject({ id, workspaceId, name: id });
  return id;
}

const convert = (id: string, projectId = project, rationale = "It pays.") =>
  opportunities.decide(projectId, id, {
    to: "venture",
    expectedDecision: 1,
    rationale,
  });

async function newVenture(projectId = project) {
  const opportunityId = await storedOpportunity(pool, projectId);
  expect(await convert(opportunityId, projectId)).toEqual(ok);
  const [venture] = await store.list(projectId);
  return { id: venture!.id, opportunityId };
}

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-ventures",
    max: 10,
  });
  await runMigrations(pool);
  const db = createDatabase(pool);
  store = createVentureStore(db);
  opportunities = createOpportunityStore(db);
  signals = createSignalStore(db);
  projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspaceId);
  if (registered.status !== "registered") throw new Error(registered.reason);
  await newProject(other);
  otherVenture = (await newVenture(other)).id;
});

beforeEach(async () => {
  project = await newProject();
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

describe("a validated opportunity", () => {
  it("becomes a venture by a decision with a rationale, and keeps its record", async () => {
    const id = await storedOpportunity(pool, project);
    expect(await convert(id, project, "")).toEqual(refused("invalid_input"));
    expect(await store.list(project)).toEqual([]);
    const before = (await opportunities.get(project, id))!;
    expect(before.ventureId).toBeNull();
    expect(await convert(id)).toEqual(ok);

    const [venture] = await store.list(project);
    expect(venture).toMatchObject({
      opportunityId: id,
      revision: 1,
      fields: {
        name: "Invoices",
        businessModel: "Subscription",
        objective: "",
        market: "",
      },
    });
    const after = (await opportunities.get(project, id))!;
    expect(after).toMatchObject({
      stage: "venture",
      targets: [],
      ventureId: venture!.id,
      fields: before.fields,
      decisions: [{ from: "validated", to: "venture", rationale: "It pays." }],
    });
  });

  it("is the only one that can, and then counts as active no more", async () => {
    for (const stage of ["captured", "validating"]) {
      const id = await storedOpportunity(pool, project, stage);
      expect(await convert(id)).toEqual(refused("not_allowed"));
    }
    const active = await opportunities.countOpenOpportunities(
      workspaceId,
      project,
    );
    expect(active).toBe(2);
    await newVenture();
    expect(
      await opportunities.countOpenOpportunities(workspaceId, project),
    ).toBe(2);
  });

  it("no longer changes once it is a venture, in the store and the database", async () => {
    const { opportunityId: id } = await newVenture();
    const attempts = [
      opportunities.edit(project, id, {
        expectedRevision: 1,
        fields: { name: "x" },
      }),
      opportunities.decide(project, id, {
        to: "parked",
        expectedDecision: 2,
        rationale: "x",
      }),
      opportunities.addHypothesis(project, id, {
        id: randomUUID(),
        statement: "x",
      }),
      opportunities.link(project, id, {
        signalId: randomUUID(),
        insightId: null,
        role: "supports",
        note: "",
      }),
      opportunities.unlink(project, id, { linkId: randomUUID() }),
    ];
    for (const result of await Promise.all(attempts)) {
      expect(result).toEqual(refused("converted"));
    }
    await expect(
      pool.query("UPDATE opportunities SET stage = 'parked' WHERE id = $1", [
        id,
      ]),
    ).rejects.toMatchObject({ code: "23001" });
  });

  it("keeps its links, and its signal can start another opportunity", async () => {
    const scope = { workspaceId, projectId: project };
    const captured = await signals.capture(scope, { content: "They pay." });
    if (captured.status === "rejected") throw new Error(captured.reason);
    const insight = {
      id: randomUUID(),
      statement: "They pay.",
      implications: "Sell it.",
    };
    const saved = await signals.addInsight(scope, captured.id, insight);
    expect(saved.status).toBe("saved");
    const evidence = (insightId: string | null) => ({
      id: randomUUID(),
      fields: { name: "Invoices" },
      link: { signalId: captured.id, insightId, role: "supports", note: "" },
    });
    const first = evidence(insight.id);
    expect(await opportunities.createFromEvidence(project, first)).toEqual(ok);
    await pool.query(
      "UPDATE opportunities SET stage = 'validated', decision_seq = 1 WHERE id = $1",
      [first.id],
    );
    const before = (await opportunities.get(project, first.id))!;
    expect(await convert(first.id)).toEqual(ok);

    // The links are read from both sides; new ones go to a new opportunity.
    const after = (await opportunities.get(project, first.id))!;
    expect(after.links).toEqual(before.links);
    expect(
      await opportunities.link(project, first.id, evidence(null).link),
    ).toEqual(refused("converted"));
    expect(await opportunities.createFromEvidence(project, first)).toEqual(ok);
    const second = evidence(null);
    expect(await opportunities.createFromEvidence(project, second)).toEqual(ok);
    const { links } = await opportunities.linkOverview(project);
    expect(links.map((link) => link.opportunityId)).toEqual([
      first.id,
      second.id,
    ]);
    expect(await opportunities.get(project, first.id)).toEqual(after);
  });

  it("becomes one venture when converted twice at once", async () => {
    const id = await storedOpportunity(pool, project);
    const results = await Promise.all([convert(id), convert(id)]);
    expect(results.map((r) => r.status).sort()).toEqual(["ok", "rejected"]);
    expect(await store.list(project)).toHaveLength(1);
    expect((await opportunities.get(project, id))!.decisions).toHaveLength(1);
  });

  it("does not become a second venture of its project", async () => {
    const pair = [
      await storedOpportunity(pool, project),
      await storedOpportunity(pool, project),
    ];
    const results = await Promise.all(pair.map((id) => convert(id)));
    expect(results).toContainEqual(refused("venture_exists"));
    expect(results).toContainEqual(ok);
    // The refused one is as it was.
    const left = pair[results.findIndex((r) => r.status === "rejected")]!;
    expect(await opportunities.get(project, left)).toMatchObject({
      stage: "validated",
      ventureId: null,
      decisions: [],
    });
    await expect(
      pool.query(
        "INSERT INTO ventures (id, project_id, opportunity_id) VALUES ($1, $2, $3)",
        [randomUUID(), project, left],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("cannot give a venture to another project, in the database", async () => {
    const id = await storedOpportunity(pool, project);
    await expect(
      pool.query(
        "INSERT INTO ventures (id, project_id, opportunity_id) VALUES ($1, $2, $3)",
        [randomUUID(), await newProject(), id],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
});

const task = {
  title: "Call ten customers",
  notes: "",
  status: "open",
  priority: "normal",
  dueOn: null,
};
const milestone = { title: "First sale", targetOn: null, status: "planned" };
const decision = {
  decidedOn: "2026-01-02",
  decision: "Sell yearly plans",
  rationale: "Fewer invoices.",
  alternatives: "",
};

const metric = { name: "Revenue", meaning: "", currency: "EUR", unit: "" };
const value = {
  periodStart: "2026-01-01",
  periodEnd: "2026-01-31",
  kind: "actual",
  amount: "1",
  source: "Bank",
};

async function newMetric(ventureId: string) {
  const id = randomUUID();
  expect(
    await store.addMetric(project, ventureId, { id, fields: metric }),
  ).toEqual(ok);
  return id;
}

describe("venture store", () => {
  it("adds versions and refuses an outdated edit with the current text", async () => {
    const { id } = await newVenture();
    const edit = (name: string) =>
      store.edit(project, id, {
        expectedRevision: 1,
        fields: { name, objective: "Grow", businessModel: "", market: "EU" },
      });
    const results = await Promise.all([edit("A"), edit("B")]);
    expect(results.map((r) => r.status).sort()).toEqual(["ok", "rejected"]);
    const found = (await store.get(project, id))!;
    expect(results.find((r) => r.status === "rejected")).toEqual({
      ...refused("stale"),
      currentRevision: 2,
      currentFields: found.fields,
    });
    expect(found.revisions.map((r) => r.fields.name)).toEqual([
      "Invoices",
      found.fields.name,
    ]);
  });

  it("adds a repeated record once and refuses an outdated or changed one", async () => {
    const { id } = await newVenture();
    for (const [add, edit, fields] of [
      [store.addTask, store.editTask, task],
      [store.addMilestone, store.editMilestone, milestone],
    ] as const) {
      const item = randomUUID();
      const sent = { id: item, fields };
      const twice = await Promise.all([
        add(project, id, sent),
        add(project, id, sent),
      ]);
      expect(twice).toEqual([ok, ok]);
      const change = (title: string) =>
        edit(project, id, {
          id: item,
          expectedRevision: 1,
          fields: { ...fields, title },
        });
      const changed = await Promise.all([change("A"), change("B")]);
      expect(changed).toContainEqual({ status: "ok" });
      expect(changed).toContainEqual(refused("stale"));
      expect(await add(project, id, sent)).toEqual(refused("already_added"));
      // The other project's venture cannot take the record or its ID.
      expect(await add(other, otherVenture, sent)).toEqual(refused("conflict"));
      expect(
        await edit(other, otherVenture, {
          id: item,
          expectedRevision: 2,
          fields,
        }),
      ).toEqual(refused("not_found"));
    }
    const found = (await store.get(project, id))!;
    expect(found.tasks).toMatchObject([{ revision: 2 }]);
    expect(found.milestones).toMatchObject([{ revision: 2 }]);
  });

  it("keeps decisions as recorded, by the day they were made", async () => {
    const { id } = await newVenture();
    const later = { ...decision, id: randomUUID(), decidedOn: "2026-03-01" };
    const sent = { ...decision, id: randomUUID() };
    expect(await store.decide(project, id, later)).toEqual(ok);
    expect(await store.decide(project, id, sent)).toEqual(ok);
    expect(await store.decide(project, id, sent)).toEqual(ok);
    expect(
      await store.decide(project, id, { ...sent, rationale: "Other." }),
    ).toEqual(refused("conflict"));
    const { decisions } = (await store.get(project, id))!;
    expect(decisions.map((d) => d.id)).toEqual([sent.id, later.id]);
  });

  it("names a metric once and keeps its currency", async () => {
    const { id } = await newVenture();
    const revenue = await newMetric(id);
    const fields = { ...metric, name: "revenue" };
    expect(
      await store.addMetric(project, id, { id: randomUUID(), fields }),
    ).toEqual(refused("name_taken"));
    const edit = (changed: object) =>
      store.editMetric(project, id, {
        id: revenue,
        expectedRevision: 1,
        fields: { ...metric, ...changed },
      });
    expect(await edit({ currency: "USD" })).toEqual(refused("unit_fixed"));
    expect(await edit({ unit: "%" })).toEqual(refused("invalid_input"));
    expect(await edit({ name: "Net revenue" })).toEqual({ status: "ok" });
  });

  it("corrects a value by adding a version, and only the current one", async () => {
    const { id } = await newVenture();
    const metricId = await newMetric(id);
    const record = (amount: string | null, expectedVersion: number) =>
      store.recordValue(project, id, {
        ...value,
        metricId,
        amount,
        expectedVersion,
      });
    expect(await Promise.all([record("10.50", 0), record("10.50", 0)])).toEqual(
      [{ status: "ok" }, { status: "ok" }],
    );
    expect(await record("11", 0)).toEqual(refused("already_recorded"));
    expect(await record("1.234", 1)).toEqual(refused("invalid_amount"));
    const corrected = await Promise.all([record("11", 1), record("12", 1)]);
    expect(corrected).toContainEqual({ status: "ok" });
    expect(corrected).toContainEqual(refused("stale"));
    expect(await record(null, 2)).toEqual({ status: "ok" });
    const [period] = (await store.get(project, id))!.metrics[0]!.periods;
    expect(period!.actual.map((v) => v.amount)).toEqual([
      null,
      expect.stringMatching(/^1[12]$/),
      "10.5",
    ]);
    expect(period!.forecast).toEqual([]);
    expect(
      await store.recordValue(other, otherVenture, {
        ...value,
        metricId,
        expectedVersion: 0,
      }),
    ).toEqual(refused("not_found"));
  });

  it("imports a previewed file completely, once, or not at all", async () => {
    const { id } = await newVenture();
    await newMetric(id);
    const header = "metric,unit,period_start,period_end,kind,amount,source\n";
    const row = (month: string, amount: string) =>
      `Revenue,EUR,2026-${month}-01,2026-${month}-28,actual,${amount},Bank\n`;
    const amounts = async () =>
      (await store.get(project, id))!.metrics[0]!.periods.map(
        (period) => period.actual[0]!.amount,
      );
    const preview = async (csv: string) => {
      const result = await store.previewImport(project, id, { csv });
      if (result.status !== "ok") throw new Error(result.reason);
      return result;
    };

    const bad = header + row("01", "1") + row("02", "x");
    const { plan: badPlan } = await preview(bad);
    expect(
      await store.applyImport(project, id, { csv: bad, plan: badPlan }),
    ).toEqual(refused("import_refused"));
    expect(await amounts()).toEqual([]);

    const csv = header + row("01", "1") + row("02", "2.5");
    const { plan } = await preview(csv);
    expect(await amounts()).toEqual([]);
    const twice = await Promise.all([
      store.applyImport(project, id, { csv, plan }),
      store.applyImport(project, id, { csv, plan }),
    ]);
    expect(twice).toContainEqual({ status: "ok", added: 2 });
    // The second would no longer do what its preview showed.
    expect(twice).toContainEqual(refused("stale"));
    const again = await preview(csv);
    expect(
      await store.applyImport(project, id, { csv, plan: again.plan }),
    ).toEqual({ status: "ok", added: 0 });
    const exported = (await store.exportValues(project, id))!;
    expect((await preview(exported)).rows.map((r) => r.status)).toEqual([
      "known",
      "known",
    ]);
    expect(await amounts()).toEqual(["2.5", "1"]);
  });

  it("keeps recorded values and rejects impossible ones in the database", async () => {
    const { id } = await newVenture();
    const metricId = await newMetric(id);
    const insert = (amount: string, start = "2026-01-01") =>
      pool.query(
        `INSERT INTO venture_metric_values (metric_id, period_start, period_end, kind, version, amount, source)
         VALUES ($1, $2, '2026-01-31', 'actual', 1, $3, 'x')`,
        [metricId, start, amount],
      );
    for (const amount of ["NaN", "Infinity", "1e15", "0.0000001"]) {
      await expect(insert(amount), amount).rejects.toMatchObject({
        code: "23514",
      });
    }
    await expect(insert("1", "2026-02-01")).rejects.toMatchObject({
      code: "23514",
    });
    await insert("1");
    for (const statement of [
      "UPDATE venture_metric_values SET amount = 2",
      "DELETE FROM venture_metric_values",
      "UPDATE venture_metrics SET currency = 'USD'",
      "DELETE FROM venture_metrics",
      "TRUNCATE venture_metric_values",
      "TRUNCATE venture_metrics CASCADE",
    ]) {
      await expect(pool.query(statement), statement).rejects.toMatchObject({
        code: "23001",
      });
    }
  });

  it("answers not found for another project's venture", async () => {
    const { id } = await newVenture();
    expect(await store.get(other, id)).toBeNull();
    expect(await store.exportValues(other, id)).toBeNull();
    expect((await store.list(other)).map((v) => v.id)).toEqual([otherVenture]);
    const attempts = [
      store.edit(other, id, {
        expectedRevision: 1,
        fields: { name: "x", objective: "", businessModel: "", market: "" },
      }),
      store.addTask(other, id, { id: randomUUID(), fields: task }),
      store.addMilestone(other, id, { id: randomUUID(), fields: milestone }),
      store.decide(other, id, { ...decision, id: randomUUID() }),
      store.addMetric(other, id, { id: randomUUID(), fields: metric }),
      store.previewImport(other, id, { csv: "" }),
      store.applyImport(other, id, { csv: "", plan: "" }),
    ];
    for (const result of await Promise.all(attempts)) {
      expect(result).toEqual(refused("not_found"));
    }
  });

  it("refuses to rewrite, move or delete records in the database", async () => {
    const { id } = await newVenture();
    await store.addTask(project, id, { id: randomUUID(), fields: task });
    await store.addMilestone(project, id, {
      id: randomUUID(),
      fields: milestone,
    });
    await store.decide(project, id, { ...decision, id: randomUUID() });
    for (const statement of [
      `UPDATE ventures SET project_id = '${other}'`,
      `UPDATE ventures SET opportunity_id = '${randomUUID()}'`,
      "DELETE FROM ventures",
      'UPDATE venture_revisions SET fields = \'{"name":"x"}\'',
      "DELETE FROM venture_revisions",
      "UPDATE venture_decisions SET rationale = 'x'",
      "DELETE FROM venture_decisions",
      `UPDATE venture_tasks SET venture_id = '${randomUUID()}'`,
      "DELETE FROM venture_tasks",
      `UPDATE venture_milestones SET venture_id = '${randomUUID()}'`,
      "DELETE FROM venture_milestones",
      "TRUNCATE ventures CASCADE",
      "TRUNCATE venture_revisions",
      "TRUNCATE venture_tasks",
      "TRUNCATE venture_milestones",
      "TRUNCATE venture_decisions",
    ]) {
      const table = /venture\w+/.exec(statement)![0];
      const { rowCount } = await pool.query(`SELECT 1 FROM ${table} LIMIT 1`);
      // A row trigger proves nothing on an empty table.
      expect(rowCount, table).toBe(1);
      await expect(pool.query(statement), statement).rejects.toMatchObject({
        code: "23001",
      });
    }
  });
});
