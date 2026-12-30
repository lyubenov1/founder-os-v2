import { schema, type Database } from "@founderos/database/connection";
import { and, asc, count, desc, eq, inArray, max, sql } from "drizzle-orm";
import {
  createSchema,
  decisionSchema,
  editSchema,
  RECORD_FIELDS,
  scoreSchema,
  weightsSchema,
  type OpportunityFields,
} from "./opportunity-inputs.js";
import {
  createExperimentStore,
  evidenceOf,
  experimentsOf,
} from "./opportunity-experiments.js";
import {
  createLinkStore,
  linksOf,
  modelOrigins,
  type ModelOrigin,
} from "./opportunity-links.js";
import {
  DEFAULT_WEIGHTS,
  DEFAULT_WEIGHTS_VERSION,
  OPEN_STAGES,
  stageTargets,
  summarizeScore,
  type DimensionScores,
  type PipelineStage,
  type Stage,
  type Weights,
} from "./opportunity-rules.js";
import {
  lockOpportunity,
  rejected,
  type Source,
} from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";
import { startVenture, ventureOf } from "./ventures.js";

/*
 * The opportunity pipeline. Every read and write names a project, and a record
 * of another project is not found. Writes lock the opportunity row, so checks
 * and changes happen on the same state.
 */

const {
  projects,
  opportunities,
  opportunityRevisions: revisions,
  opportunityDecisions: decisions,
  opportunityWeights,
  opportunityScores: scores,
} = schema;

async function currentWeights(source: Source, projectId: string) {
  const [row] = await source
    .select()
    .from(opportunityWeights)
    .where(eq(opportunityWeights.projectId, projectId))
    .orderBy(desc(opportunityWeights.version))
    .limit(1);
  return row
    ? { version: row.version, weights: row.weights as Weights }
    : { version: DEFAULT_WEIGHTS_VERSION, weights: DEFAULT_WEIGHTS };
}

function toScore(row: typeof scores.$inferSelect) {
  const dimensions = row.dimensions as DimensionScores;
  const weights = row.weights as Weights;
  return {
    version: row.version,
    weightsVersion: row.weightsVersion,
    weights,
    dimensions,
    ...summarizeScore(dimensions, weights),
    createdAt: row.createdAt.toISOString(),
  };
}

function toSummary(
  row: typeof opportunities.$inferSelect,
  fields: unknown,
  origins: Map<string, ModelOrigin>,
) {
  const stage = row.stage as Stage;
  const record = fields as OpportunityFields;
  return {
    id: row.id,
    stage,
    targets: stageTargets(stage, row.resumeStage as PipelineStage | null),
    revision: row.revision,
    decisionSeq: row.decisionSeq,
    name: record.name,
    customer: record.customer,
    problem: record.problem,
    nextAction: record.nextAction,
    /** Set when every version may contain a model's words. */
    modelOrigin: origins.get(row.id) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createOpportunityStore(db: Database) {
  /** The row and its current record, or null outside the project. */
  async function find(source: Source, projectId: string, id: string) {
    if (!isUuid(projectId) || !isUuid(id)) return null;
    const [row] = await source
      .select({ opportunity: opportunities, fields: revisions.fields })
      .from(opportunities)
      .innerJoin(
        revisions,
        and(
          eq(revisions.opportunityId, opportunities.id),
          eq(revisions.seq, opportunities.revision),
        ),
      )
      .where(
        and(eq(opportunities.id, id), eq(opportunities.projectId, projectId)),
      );
    return row ?? null;
  }

  return {
    ...createExperimentStore(db),
    ...createLinkStore(db),

    async create(projectId: string, input: unknown) {
      const parsed = createSchema.safeParse(input);
      if (!parsed.success || !isUuid(projectId)) {
        return rejected("invalid_input");
      }
      const { fields } = parsed.data;
      const id = parsed.data.id.toLowerCase();
      return db.transaction(async (tx) => {
        const [created] = await tx
          .insert(opportunities)
          .values({ id, projectId })
          .onConflictDoNothing()
          .returning();
        // A repeated request creates nothing new.
        if (!created) {
          // Compared with the first revision: later edits do not count.
          const [first] = await tx
            .select({ fields: revisions.fields })
            .from(revisions)
            .innerJoin(
              opportunities,
              eq(opportunities.id, revisions.opportunityId),
            )
            .where(
              and(
                eq(opportunities.id, id),
                eq(opportunities.projectId, projectId),
                eq(revisions.seq, 1),
              ),
            );
          const written = first?.fields as OpportunityFields | undefined;
          const same =
            written &&
            RECORD_FIELDS.every((field) => written[field] === fields[field]);
          return same ? { status: "ok" as const, id } : rejected("conflict");
        }
        await tx
          .insert(revisions)
          .values({ opportunityId: id, seq: 1, fields });
        return { status: "ok" as const, id };
      });
    },

    async list(projectId: string) {
      if (!isUuid(projectId)) return [];
      const rows = await db
        .select({ opportunity: opportunities, fields: revisions.fields })
        .from(opportunities)
        .innerJoin(
          revisions,
          and(
            eq(revisions.opportunityId, opportunities.id),
            eq(revisions.seq, opportunities.revision),
          ),
        )
        .where(eq(opportunities.projectId, projectId))
        .orderBy(asc(opportunities.createdAt), asc(opportunities.id));
      const ids = rows.map((row) => row.opportunity.id);
      const latest = ids.length
        ? await db
            .selectDistinctOn([scores.opportunityId])
            .from(scores)
            .where(inArray(scores.opportunityId, ids))
            .orderBy(scores.opportunityId, desc(scores.version))
        : [];
      const byId = new Map(latest.map((row) => [row.opportunityId, row]));
      const origins = await modelOrigins(db, ids);
      return rows.map(({ opportunity, fields }) => {
        const score = byId.get(opportunity.id);
        const summary = score ? toScore(score) : null;
        return {
          ...toSummary(opportunity, fields, origins),
          score:
            summary && summary.mean !== null
              ? { mean: summary.mean, scoredWeight: summary.scoredWeight }
              : null,
        };
      });
    },

    /** Everything about one opportunity, read from one snapshot. */
    async get(projectId: string, id: string) {
      return db.transaction(
        async (tx) => {
          const found = await find(tx, projectId, id);
          if (!found) return null;
          const { opportunity, fields } = found;
          const revisionRows = await tx
            .select()
            .from(revisions)
            .where(eq(revisions.opportunityId, id))
            .orderBy(asc(revisions.seq));
          const decisionRows = await tx
            .select()
            .from(decisions)
            .where(eq(decisions.opportunityId, id))
            .orderBy(asc(decisions.seq));
          const scoreRows = await tx
            .select()
            .from(scores)
            .where(eq(scores.opportunityId, id))
            .orderBy(asc(scores.version));
          return {
            ...toSummary(opportunity, fields, await modelOrigins(tx, [id])),
            fields: fields as OpportunityFields,
            revisions: revisionRows.map((row) => ({
              seq: row.seq,
              fields: row.fields as OpportunityFields,
              createdAt: row.createdAt.toISOString(),
            })),
            decisions: decisionRows.map((row) => ({
              seq: row.seq,
              from: row.fromStage as Stage,
              to: row.toStage as Stage,
              rationale: row.rationale,
              alternatives: row.alternatives,
              evidence: row.evidence as string[] | null,
              createdAt: row.createdAt.toISOString(),
            })),
            scores: scoreRows.map(toScore),
            weights: await currentWeights(tx, projectId),
            ...(await experimentsOf(tx, id)),
            links: await linksOf(tx, id),
            ventureId: await ventureOf(tx, id),
          };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },

    async edit(projectId: string, id: string, input: unknown) {
      const parsed = editSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { expectedRevision, fields } = parsed.data;
      return db.transaction(async (tx) => {
        const locked = await lockOpportunity(tx, projectId, id);
        if (locked.status === "rejected") return locked;
        const { row } = locked;
        if (row.revision !== expectedRevision) {
          const current = (await find(tx, projectId, id))!;
          return {
            ...rejected("stale"),
            currentRevision: row.revision,
            currentFields: current.fields as OpportunityFields,
          };
        }
        const seq = row.revision + 1;
        await tx.insert(revisions).values({ opportunityId: id, seq, fields });
        await tx
          .update(opportunities)
          .set({ revision: seq, updatedAt: sql`now()` })
          .where(eq(opportunities.id, id));
        return { status: "ok" as const, revision: seq };
      });
    },

    async decide(projectId: string, id: string, input: unknown) {
      const parsed = decisionSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { to, expectedDecision, rationale, alternatives } = parsed.data;
      return db.transaction(async (tx) => {
        const locked = await lockOpportunity(tx, projectId, id);
        if (locked.status === "rejected") return locked;
        const { row } = locked;
        if (row.decisionSeq !== expectedDecision) return rejected("stale");
        const from = row.stage as Stage;
        const resume = row.resumeStage as PipelineStage | null;
        if (!stageTargets(from, resume).includes(to)) {
          return rejected("not_allowed");
        }
        let evidence: string[] | null = null;
        if (to === "validated") {
          evidence = await evidenceOf(tx, id);
          if (evidence.length === 0) return rejected("evidence_required");
          const confirmed = new Set(parsed.data.confirmedEvidence ?? []);
          if (
            confirmed.size !== evidence.length ||
            !evidence.every((experiment) => confirmed.has(experiment))
          ) {
            return rejected("confirmation_required");
          }
        }
        if (to === "venture") {
          const { fields } = (await find(tx, projectId, id))!;
          const { name, businessModel } = fields as OpportunityFields;
          const started = await startVenture(tx, projectId, id, {
            name,
            businessModel,
            objective: "",
            market: "",
          });
          if (!started) return rejected("venture_exists");
        }
        const seq = row.decisionSeq + 1;
        await tx.insert(decisions).values({
          opportunityId: id,
          seq,
          fromStage: from,
          toStage: to,
          rationale,
          alternatives,
          evidence,
        });
        const aside = to === "parked" || to === "rejected";
        await tx
          .update(opportunities)
          .set({
            stage: to,
            resumeStage: aside ? (resume ?? from) : null,
            decisionSeq: seq,
            updatedAt: sql`now()`,
          })
          .where(eq(opportunities.id, id));
        return { status: "ok" as const };
      });
    },

    async score(projectId: string, id: string, input: unknown) {
      const parsed = scoreSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { expectedVersion, expectedWeights, dimensions } = parsed.data;
      return db.transaction(async (tx) => {
        const locked = await lockOpportunity(tx, projectId, id);
        if (locked.status === "rejected") return locked;
        const [last] = await tx
          .select({ version: max(scores.version) })
          .from(scores)
          .where(eq(scores.opportunityId, id));
        const current = last?.version ?? 0;
        if (current !== expectedVersion) return rejected("stale");
        const weights = await currentWeights(tx, projectId);
        if (weights.version !== expectedWeights) return rejected("stale");
        await tx.insert(scores).values({
          opportunityId: id,
          version: current + 1,
          weightsVersion: weights.version,
          weights: weights.weights,
          dimensions,
        });
        await tx
          .update(opportunities)
          .set({ updatedAt: sql`now()` })
          .where(eq(opportunities.id, id));
        return { status: "ok" as const };
      });
    },

    async weights(projectId: string) {
      return currentWeights(db, projectId);
    },

    async setWeights(projectId: string, input: unknown) {
      const parsed = weightsSchema.safeParse(input);
      if (!parsed.success || !isUuid(projectId)) {
        return rejected("invalid_input");
      }
      const { expectedVersion, weights } = parsed.data;
      return db.transaction(async (tx) => {
        const [project] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, projectId))
          .for("no key update");
        if (!project) return rejected("not_found");
        const current = await currentWeights(tx, projectId);
        if (current.version !== expectedVersion) return rejected("stale");
        await tx.insert(opportunityWeights).values({
          projectId,
          version: current.version + 1,
          weights,
        });
        return { status: "ok" as const };
      });
    },

    /** Opportunities still before validation. */
    async countOpenOpportunities(workspaceId: string, projectId?: string) {
      if (!isUuid(workspaceId)) return 0;
      if (projectId !== undefined && !isUuid(projectId)) return 0;
      const [row] = await db
        .select({ total: count() })
        .from(opportunities)
        .innerJoin(projects, eq(projects.id, opportunities.projectId))
        .where(
          and(
            eq(projects.workspaceId, workspaceId),
            projectId ? eq(projects.id, projectId) : undefined,
            inArray(opportunities.stage, [...OPEN_STAGES]),
          ),
        );
      return row!.total;
    },
  };
}

export type OpportunityStore = ReturnType<typeof createOpportunityStore>;
export type OpportunityDetail = NonNullable<
  Awaited<ReturnType<OpportunityStore["get"]>>
>;
export type OpportunitySummary = Awaited<
  ReturnType<OpportunityStore["list"]>
>[number];
