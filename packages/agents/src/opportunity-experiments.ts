import { schema, type Database } from "@founderos/database/connection";
import { and, asc, count, eq, exists, inArray, sql } from "drizzle-orm";
import {
  experimentAddSchema,
  experimentEditSchema,
  experimentMoveSchema,
  hypothesisSchema,
  hypothesisStatusSchema,
  observationSchema,
} from "./opportunity-inputs.js";
import {
  experimentTargets,
  type ExperimentState,
} from "./opportunity-rules.js";
import {
  lockOpportunity,
  rejected,
  type Source,
  type Tx,
} from "./opportunity-shared.js";

/* Hypotheses, experiments and observations of one opportunity. */

const {
  opportunities,
  opportunityHypotheses: hypotheses,
  opportunityExperiments: experiments,
  opportunityThresholdChanges: thresholdChanges,
  opportunityObservations: observations,
} = schema;

/** Completed experiments with at least one observation: what can validate. */
export async function evidenceOf(tx: Tx, opportunityId: string) {
  const rows = await tx
    .select({ id: experiments.id })
    .from(experiments)
    .where(
      and(
        eq(experiments.opportunityId, opportunityId),
        eq(experiments.state, "completed"),
        exists(
          tx
            .select({ one: sql`1` })
            .from(observations)
            .where(eq(observations.experimentId, experiments.id)),
        ),
      ),
    )
    .orderBy(asc(experiments.createdAt), asc(experiments.id));
  return rows.map((row) => row.id);
}

export async function experimentsOf(tx: Source, opportunityId: string) {
  const hypothesisRows = await tx
    .select()
    .from(hypotheses)
    .where(eq(hypotheses.opportunityId, opportunityId))
    .orderBy(asc(hypotheses.createdAt), asc(hypotheses.id));
  const experimentRows = await tx
    .select()
    .from(experiments)
    .where(eq(experiments.opportunityId, opportunityId))
    .orderBy(asc(experiments.createdAt), asc(experiments.id));
  const ids = experimentRows.map((row) => row.id);
  const observationRows = ids.length
    ? await tx
        .select()
        .from(observations)
        .where(inArray(observations.experimentId, ids))
        .orderBy(asc(observations.observedOn), asc(observations.createdAt))
    : [];
  const changeRows = ids.length
    ? await tx
        .select()
        .from(thresholdChanges)
        .where(inArray(thresholdChanges.experimentId, ids))
        .orderBy(asc(thresholdChanges.revision))
    : [];
  return {
    hypotheses: hypothesisRows.map((row) => ({
      id: row.id,
      statement: row.statement,
      status: row.status,
    })),
    experiments: experimentRows.map((row) => ({
      id: row.id,
      hypothesisId: row.hypothesisId,
      state: row.state as ExperimentState,
      targets: experimentTargets(row.state as ExperimentState),
      type: row.type,
      population: row.population,
      method: row.method,
      measure: row.measure,
      successThreshold: row.successThreshold,
      plannedStart: row.plannedStart,
      plannedEnd: row.plannedEnd,
      costCeilingMinor: row.costCeilingMinor,
      currency: row.currency,
      outcome: row.outcome,
      revision: row.revision,
      endedAt: row.endedAt?.toISOString() ?? null,
      observations: observationRows
        .filter((o) => o.experimentId === row.id)
        .map((o) => ({
          id: o.id,
          observedOn: o.observedOn,
          what: o.what,
          source: o.source,
          quantity: o.quantity,
          kind: o.kind,
        })),
      thresholdChanges: changeRows
        .filter((c) => c.experimentId === row.id)
        .map((c) => ({
          previous: c.previousThreshold,
          next: c.newThreshold,
          reason: c.reason,
          createdAt: c.createdAt.toISOString(),
        })),
    })),
  };
}

export function createExperimentStore(db: Database) {
  /** Runs a change under the opportunity's lock and marks it updated. */
  async function change<T extends { status: string }>(
    projectId: string,
    opportunityId: string,
    run: (tx: Tx) => Promise<T>,
  ) {
    return db.transaction(async (tx) => {
      const locked = await lockOpportunity(tx, projectId, opportunityId);
      if (locked.status === "rejected") return locked;
      const result = await run(tx);
      if (result.status === "ok") {
        await tx
          .update(opportunities)
          .set({ updatedAt: sql`now()` })
          .where(eq(opportunities.id, opportunityId));
      }
      return result;
    });
  }

  async function experimentRow(
    tx: Tx,
    opportunityId: string,
    experimentId: string,
  ) {
    const [row] = await tx
      .select()
      .from(experiments)
      .where(
        and(
          eq(experiments.id, experimentId),
          eq(experiments.opportunityId, opportunityId),
        ),
      );
    return row;
  }

  async function hasHypothesis(
    tx: Tx,
    opportunityId: string,
    hypothesisId: string,
  ) {
    const [row] = await tx
      .select({ id: hypotheses.id })
      .from(hypotheses)
      .where(
        and(
          eq(hypotheses.id, hypothesisId),
          eq(hypotheses.opportunityId, opportunityId),
        ),
      );
    return row !== undefined;
  }

  return {
    async addHypothesis(projectId: string, id: string, input: unknown) {
      const parsed = hypothesisSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const hypothesisId = parsed.data.id.toLowerCase();
      const { statement } = parsed.data;
      return change(projectId, id, async (tx) => {
        const [added] = await tx
          .insert(hypotheses)
          .values({ id: hypothesisId, opportunityId: id, statement })
          .onConflictDoNothing()
          .returning({ id: hypotheses.id });
        if (added) return { status: "ok" as const, id: hypothesisId };
        const [kept] = await tx
          .select()
          .from(hypotheses)
          .where(eq(hypotheses.id, hypothesisId));
        return kept?.opportunityId === id && kept.statement === statement
          ? { status: "ok" as const, id: hypothesisId }
          : rejected("conflict");
      });
    },

    async setHypothesisStatus(projectId: string, id: string, input: unknown) {
      const parsed = hypothesisStatusSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { hypothesisId, status } = parsed.data;
      return change(projectId, id, async (tx) => {
        if (!(await hasHypothesis(tx, id, hypothesisId))) {
          return rejected("not_found");
        }
        await tx
          .update(hypotheses)
          .set({ status, updatedAt: sql`now()` })
          .where(eq(hypotheses.id, hypothesisId));
        return { status: "ok" as const };
      });
    },

    async addExperiment(projectId: string, id: string, input: unknown) {
      const parsed = experimentAddSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const experimentId = parsed.data.id.toLowerCase();
      const { fields } = parsed.data;
      return change(projectId, id, async (tx) => {
        if (!(await hasHypothesis(tx, id, fields.hypothesisId))) {
          return rejected("not_found");
        }
        const [added] = await tx
          .insert(experiments)
          .values({ id: experimentId, opportunityId: id, ...fields })
          .onConflictDoNothing()
          .returning({ id: experiments.id });
        if (added) return { status: "ok" as const, id: experimentId };
        const [kept] = await tx
          .select()
          .from(experiments)
          .where(eq(experiments.id, experimentId));
        if (kept?.opportunityId !== id) return rejected("conflict");
        const same = (Object.keys(fields) as (keyof typeof fields)[]).every(
          (field) => kept[field] === fields[field],
        );
        // The first content is not kept, so an edit since then and a changed
        // request look the same.
        return same
          ? { status: "ok" as const, id: experimentId }
          : rejected("already_added");
      });
    },

    async editExperiment(projectId: string, id: string, input: unknown) {
      const parsed = experimentEditSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { experimentId, expectedRevision, fields, thresholdReason } =
        parsed.data;
      return change(projectId, id, async (tx) => {
        const row = await experimentRow(tx, id, experimentId);
        if (!row) return rejected("not_found");
        if (row.revision !== expectedRevision) return rejected("stale");
        if (row.state === "completed" || row.state === "abandoned") {
          return rejected("not_allowed");
        }
        if (!(await hasHypothesis(tx, id, fields.hypothesisId))) {
          return rejected("not_found");
        }
        const revision = row.revision + 1;
        if (row.state !== "draft") {
          if (fields.hypothesisId !== row.hypothesisId) {
            return rejected("hypothesis_fixed");
          }
          if (fields.measure !== row.measure) return rejected("measure_fixed");
          if (fields.successThreshold !== row.successThreshold) {
            if (fields.successThreshold === "") {
              return rejected("measure_required");
            }
            if (thresholdReason === "") return rejected("reason_required");
            await tx.insert(thresholdChanges).values({
              experimentId,
              revision,
              previousThreshold: row.successThreshold,
              newThreshold: fields.successThreshold,
              reason: thresholdReason,
            });
          }
        }
        await tx
          .update(experiments)
          .set({ ...fields, revision, updatedAt: sql`now()` })
          .where(eq(experiments.id, experimentId));
        return { status: "ok" as const };
      });
    },

    async moveExperiment(projectId: string, id: string, input: unknown) {
      const parsed = experimentMoveSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { experimentId, expectedRevision, to, outcome } = parsed.data;
      return change(projectId, id, async (tx) => {
        const row = await experimentRow(tx, id, experimentId);
        if (!row) return rejected("not_found");
        if (row.revision !== expectedRevision) return rejected("stale");
        if (!experimentTargets(row.state as ExperimentState).includes(to)) {
          return rejected("not_allowed");
        }
        if (to === "planned" && (!row.measure || !row.successThreshold)) {
          return rejected("measure_required");
        }
        if (to === "completed") {
          if (!outcome) return rejected("outcome_required");
          const [seen] = await tx
            .select({ total: count() })
            .from(observations)
            .where(eq(observations.experimentId, experimentId));
          if (seen!.total === 0) return rejected("observation_required");
        }
        await tx
          .update(experiments)
          .set({
            state: to,
            outcome: to === "completed" ? outcome! : null,
            endedAt:
              to === "completed" || to === "abandoned" ? sql`now()` : null,
            revision: row.revision + 1,
            updatedAt: sql`now()`,
          })
          .where(eq(experiments.id, experimentId));
        return { status: "ok" as const };
      });
    },

    async observe(projectId: string, id: string, input: unknown) {
      const parsed = observationSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const sent = { ...parsed.data, id: parsed.data.id.toLowerCase() };
      return change(projectId, id, async (tx) => {
        const row = await experimentRow(tx, id, sent.experimentId);
        if (!row) return rejected("not_found");
        // A repeat is answered as before, also after the experiment finished.
        const repeated = async () => {
          const [kept] = await tx
            .select()
            .from(observations)
            .where(eq(observations.id, sent.id));
          if (!kept) return null;
          const fields = [
            "experimentId",
            "observedOn",
            "what",
            "source",
            "quantity",
            "kind",
          ] as const;
          return fields.every((field) => kept[field] === sent[field])
            ? { status: "ok" as const }
            : rejected("conflict");
        };
        const before = await repeated();
        if (before) return before;
        if (row.state !== "running") return rejected("not_allowed");
        const [added] = await tx
          .insert(observations)
          .values(sent)
          .onConflictDoNothing()
          .returning({ id: observations.id });
        // Only another opportunity can have taken the ID meanwhile.
        return added ? { status: "ok" as const } : (await repeated())!;
      });
    },
  };
}
