import { randomUUID } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import { and, asc, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { modelOrigins, type ModelOrigin } from "./opportunity-links.js";
import { rejected, type Source, type Tx } from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";
import {
  itemAddSchema,
  itemEditSchema,
  metricSchema,
  milestoneSchema,
  taskSchema,
  ventureDecisionSchema,
  ventureEditSchema,
  type VentureFields,
} from "./venture-inputs.js";
import {
  checkMetric,
  createMetricValueStore,
  metricsOf,
} from "./venture-metrics.js";
import { changeVenture, holds } from "./venture-shared.js";

/*
 * Ventures. Every read and write names a project, and a venture of another
 * project is not found. Writes lock the venture's row, so checks and changes
 * happen on the same state.
 */

const {
  ventures,
  ventureRevisions: revisions,
  ventureTasks: tasks,
  ventureMilestones: milestones,
  ventureDecisions: decisions,
  ventureMetrics: metrics,
} = schema;

/** Makes the project's venture, or answers false when it already has one. */
export async function startVenture(
  tx: Tx,
  projectId: string,
  opportunityId: string,
  fields: VentureFields,
) {
  const id = randomUUID();
  const [started] = await tx
    .insert(ventures)
    .values({ id, projectId, opportunityId })
    .onConflictDoNothing({ target: ventures.projectId })
    .returning({ id: ventures.id });
  if (!started) return false;
  await tx.insert(revisions).values({ ventureId: id, seq: 1, fields });
  return true;
}

/** The venture an opportunity became, or null. */
export async function ventureOf(tx: Source, opportunityId: string) {
  const [row] = await tx
    .select({ id: ventures.id })
    .from(ventures)
    .where(eq(ventures.opportunityId, opportunityId));
  return row?.id ?? null;
}

const currentRevision = and(
  eq(revisions.ventureId, ventures.id),
  eq(revisions.seq, ventures.revision),
);

function toSummary(
  row: typeof ventures.$inferSelect,
  fields: unknown,
  origins: Map<string, ModelOrigin>,
) {
  return {
    id: row.id,
    opportunityId: row.opportunityId,
    revision: row.revision,
    fields: fields as VentureFields,
    /** That of its opportunity, whose text it started with. */
    modelOrigin: origins.get(row.opportunityId) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createVentureStore(db: Database) {
  /** Records added with the sender's ID and edited by version. */
  function itemStore(
    table: typeof tasks | typeof milestones | typeof metrics,
    fieldsSchema: z.ZodObject,
    /** What else can refuse the fields. */
    check?: typeof checkMetric,
  ) {
    // Only columns that every such table has are named below.
    const items = table as typeof tasks;
    const addSchema = itemAddSchema(fieldsSchema);
    const editSchema = itemEditSchema(fieldsSchema);
    return {
      add: async (projectId: string, ventureId: string, input: unknown) => {
        const parsed = addSchema.safeParse(input);
        if (!parsed.success) return rejected("invalid_input");
        const { id, fields } = parsed.data;
        return changeVenture(db, projectId, ventureId, async (tx, venture) => {
          const refusal = await check?.(tx, venture.id, id, fields);
          if (refusal) return refusal;
          const [added] = await tx
            .insert(items)
            .values({
              ...(fields as z.output<typeof taskSchema>),
              id,
              ventureId: venture.id,
            })
            .onConflictDoNothing()
            .returning({ id: items.id });
          if (added) return { status: "ok" as const, id };
          const [kept] = await tx.select().from(items).where(eq(items.id, id));
          if (kept?.ventureId !== venture.id) return rejected("conflict");
          // The first content is not kept, so an edit since then and a changed
          // request look the same.
          return holds(kept, fields)
            ? { status: "ok" as const, id }
            : rejected("already_added");
        });
      },

      edit: async (projectId: string, ventureId: string, input: unknown) => {
        const parsed = editSchema.safeParse(input);
        if (!parsed.success) return rejected("invalid_input");
        const { id, expectedRevision, fields } = parsed.data;
        return changeVenture(db, projectId, ventureId, async (tx, venture) => {
          const own = and(eq(items.id, id), eq(items.ventureId, venture.id));
          const [row] = await tx.select().from(items).where(own);
          if (!row) return rejected("not_found");
          if (row.revision !== expectedRevision) return rejected("stale");
          const refusal = await check?.(tx, venture.id, id, fields);
          if (refusal) return refusal;
          await tx
            .update(items)
            .set({
              ...(fields as z.output<typeof taskSchema>),
              revision: row.revision + 1,
              updatedAt: sql`now()`,
            })
            .where(own);
          return { status: "ok" as const };
        });
      },
    };
  }
  const taskStore = itemStore(tasks, taskSchema);
  const milestoneStore = itemStore(milestones, milestoneSchema);
  const metricStore = itemStore(metrics, metricSchema, checkMetric);

  return {
    addTask: taskStore.add,
    editTask: taskStore.edit,
    addMilestone: milestoneStore.add,
    editMilestone: milestoneStore.edit,
    addMetric: metricStore.add,
    editMetric: metricStore.edit,
    ...createMetricValueStore(db),

    /** The project's venture, in a list that has one entry at most. */
    async list(projectId: string) {
      if (!isUuid(projectId)) return [];
      const rows = await db
        .select({ venture: ventures, fields: revisions.fields })
        .from(ventures)
        .innerJoin(revisions, currentRevision)
        .where(eq(ventures.projectId, projectId));
      const origins = await modelOrigins(
        db,
        rows.map((row) => row.venture.opportunityId),
      );
      return rows.map((row) => toSummary(row.venture, row.fields, origins));
    },

    /** Everything about one venture, read from one snapshot. */
    async get(projectId: string, id: string) {
      if (!isUuid(projectId) || !isUuid(id)) return null;
      return db.transaction(
        async (tx) => {
          const [found] = await tx
            .select({ venture: ventures, fields: revisions.fields })
            .from(ventures)
            .innerJoin(revisions, currentRevision)
            .where(and(eq(ventures.id, id), eq(ventures.projectId, projectId)));
          if (!found) return null;
          const revisionRows = await tx
            .select()
            .from(revisions)
            .where(eq(revisions.ventureId, id))
            .orderBy(asc(revisions.seq));
          const taskRows = await tx
            .select()
            .from(tasks)
            .where(eq(tasks.ventureId, id))
            .orderBy(asc(tasks.createdAt), asc(tasks.id));
          const milestoneRows = await tx
            .select()
            .from(milestones)
            .where(eq(milestones.ventureId, id))
            .orderBy(asc(milestones.createdAt), asc(milestones.id));
          const decisionRows = await tx
            .select()
            .from(decisions)
            .where(eq(decisions.ventureId, id))
            .orderBy(
              asc(decisions.decidedOn),
              asc(decisions.createdAt),
              asc(decisions.id),
            );
          return {
            ...toSummary(
              found.venture,
              found.fields,
              await modelOrigins(tx, [found.venture.opportunityId]),
            ),
            revisions: revisionRows.map((row) => ({
              seq: row.seq,
              fields: row.fields as VentureFields,
              createdAt: row.createdAt.toISOString(),
            })),
            tasks: taskRows.map((row) => ({
              id: row.id,
              revision: row.revision,
              title: row.title,
              notes: row.notes,
              status: row.status,
              priority: row.priority,
              dueOn: row.dueOn,
            })),
            milestones: milestoneRows.map((row) => ({
              id: row.id,
              revision: row.revision,
              title: row.title,
              targetOn: row.targetOn,
              status: row.status,
            })),
            decisions: decisionRows.map((row) => ({
              id: row.id,
              decidedOn: row.decidedOn,
              decision: row.decision,
              rationale: row.rationale,
              alternatives: row.alternatives,
              createdAt: row.createdAt.toISOString(),
            })),
            metrics: await metricsOf(tx, id),
          };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },

    async edit(projectId: string, id: string, input: unknown) {
      const parsed = ventureEditSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { expectedRevision, fields } = parsed.data;
      return changeVenture(db, projectId, id, async (tx, venture) => {
        if (venture.revision !== expectedRevision) {
          const [current] = await tx
            .select({ fields: revisions.fields })
            .from(revisions)
            .where(
              and(
                eq(revisions.ventureId, venture.id),
                eq(revisions.seq, venture.revision),
              ),
            );
          return {
            ...rejected("stale"),
            currentRevision: venture.revision,
            currentFields: current!.fields as VentureFields,
          };
        }
        const seq = venture.revision + 1;
        await tx
          .insert(revisions)
          .values({ ventureId: venture.id, seq, fields });
        await tx
          .update(ventures)
          .set({ revision: seq })
          .where(eq(ventures.id, venture.id));
        return { status: "ok" as const, revision: seq };
      });
    },

    async decide(projectId: string, ventureId: string, input: unknown) {
      const parsed = ventureDecisionSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { id } = parsed.data;
      return changeVenture(db, projectId, ventureId, async (tx, venture) => {
        const sent = { ...parsed.data, ventureId: venture.id };
        const [added] = await tx
          .insert(decisions)
          .values(sent)
          .onConflictDoNothing()
          .returning({ id: decisions.id });
        if (added) return { status: "ok" as const, id };
        const [kept] = await tx
          .select()
          .from(decisions)
          .where(eq(decisions.id, id));
        return kept && holds(kept, sent)
          ? { status: "ok" as const, id }
          : rejected("conflict");
      });
    },
  };
}

export type VentureStore = ReturnType<typeof createVentureStore>;
export type VentureDetail = NonNullable<
  Awaited<ReturnType<VentureStore["get"]>>
>;
export type VentureSummary = Awaited<ReturnType<VentureStore["list"]>>[number];
