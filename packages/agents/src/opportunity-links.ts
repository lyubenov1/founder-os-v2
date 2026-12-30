import { randomUUID } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";
import {
  fromEvidenceSchema,
  linkSchema,
  RECORD_FIELDS,
  type OpportunityFields,
  unlinkSchema,
} from "./opportunity-inputs.js";
import {
  lockOpportunity,
  rejected,
  type Source,
  type Tx,
} from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";
import { claimSupport, type CheckStatus } from "./signal-rules.js";

/*
 * Links between opportunities and the signals and insights of the same
 * project. Verdicts and claim support are read as they are now.
 */

const {
  opportunities,
  opportunityRevisions: revisions,
  opportunityLinks: links,
  signals,
  signalClaimVersions: claimVersions,
  signalAssessments: assessments,
  signalInsights: insights,
  signalInsightClaims: insightClaims,
} = schema;

const nameOf = sql<string>`${revisions.fields} ->> 'name'`;
const currentRevision = and(
  eq(revisions.opportunityId, opportunities.id),
  eq(revisions.seq, opportunities.revision),
);

export type ModelOrigin = { signalId: string; insightId: string };

/**
 * The opportunities that may contain a model's words, each with the insight it
 * was started from: one that carried the label then, as its own text or that
 * of a claim shown with it was accepted from a run.
 *
 * Only `createFromEvidence` writes an opportunity and a link in one
 * transaction, so only its link has exactly the opportunity's time; a link
 * added later never has. Neither time can change (migrations 0012 and 0016),
 * and a removed link is kept, so the label stays.
 */
export async function modelOrigins(source: Source, opportunityIds: string[]) {
  if (opportunityIds.length === 0) return new Map<string, ModelOrigin>();
  const rows = await source
    .select({
      opportunityId: links.opportunityId,
      signalId: links.signalId,
      insightId: insights.id,
    })
    .from(links)
    // Compared in the database: a JavaScript date drops the microseconds.
    .innerJoin(
      opportunities,
      and(
        eq(opportunities.id, links.opportunityId),
        eq(opportunities.createdAt, links.createdAt),
      ),
    )
    .innerJoin(insights, eq(insights.id, links.insightId))
    .where(
      and(
        inArray(links.opportunityId, opportunityIds),
        or(
          isNotNull(insights.sourceRunId),
          exists(
            source
              .select({ one: sql`1` })
              .from(insightClaims)
              .innerJoin(
                claimVersions,
                eq(claimVersions.claimId, insightClaims.claimId),
              )
              .where(
                and(
                  eq(insightClaims.insightId, insights.id),
                  isNotNull(claimVersions.sourceRunId),
                  lte(claimVersions.createdAt, opportunities.createdAt),
                ),
              ),
          ),
        ),
      ),
    );
  return new Map<string, ModelOrigin>(
    rows.map(({ opportunityId, ...origin }) => [opportunityId, origin]),
  );
}

/** The target exists in the project, and an insight belongs to the signal. */
async function targetExists(
  tx: Tx,
  projectId: string,
  target: { signalId: string; insightId: string | null },
) {
  const [signal] = await tx
    .select({ id: signals.id })
    .from(signals)
    .where(
      and(eq(signals.id, target.signalId), eq(signals.projectId, projectId)),
    );
  if (!signal) return false;
  if (target.insightId === null) return true;
  const [insight] = await tx
    .select({ id: insights.id })
    .from(insights)
    .where(
      and(
        eq(insights.id, target.insightId),
        eq(insights.signalId, target.signalId),
      ),
    );
  return insight !== undefined;
}

/**
 * Every link of one opportunity, removed ones too, with what the linked record
 * says now and whether it changed after the link was made.
 */
export async function linksOf(tx: Source, opportunityId: string) {
  const rows = await tx
    .select()
    .from(links)
    .where(eq(links.opportunityId, opportunityId))
    .orderBy(asc(links.createdAt), asc(links.id));
  if (rows.length === 0) return [];
  const signalIds = [...new Set(rows.map((row) => row.signalId))];
  const signalRows = await tx
    .select()
    .from(signals)
    .where(inArray(signals.id, signalIds));
  const insightRows = await tx
    .select()
    .from(insights)
    .where(inArray(insights.signalId, signalIds));
  const restOn = insightRows.length
    ? await tx
        .select()
        .from(insightClaims)
        .where(
          inArray(
            insightClaims.insightId,
            insightRows.map((row) => row.id),
          ),
        )
    : [];
  const versions = await tx
    .select()
    .from(claimVersions)
    .where(inArray(claimVersions.signalId, signalIds))
    .orderBy(desc(claimVersions.version));
  const assessed = await tx
    .select()
    .from(assessments)
    .where(inArray(assessments.signalId, signalIds))
    .orderBy(desc(assessments.version));

  return rows.map((row) => {
    const signal = signalRows.find((s) => s.id === row.signalId)!;
    const insight = insightRows.find((i) => i.id === row.insightId);
    // An insight rests on its own claims, a signal on all of its claims.
    const own = versions.filter(
      (v) =>
        v.signalId === row.signalId &&
        (!insight ||
          restOn.some(
            (c) => c.insightId === insight.id && c.claimId === v.claimId,
          )),
    );
    const latest = new Map<string, CheckStatus>();
    for (const v of own) {
      if (!latest.has(v.claimId)) latest.set(v.claimId, v.status);
    }
    const verdicts = assessed.filter((a) => a.signalId === row.signalId);
    const since = (at: Date | null) => at !== null && at > row.createdAt;
    const changes = [
      own.some((v) => since(v.createdAt)) && "claims",
      verdicts.some((a) => since(a.createdAt)) && "assessment",
      since(signal.archivedAt) && "archived",
    ].filter((change): change is string => change !== false);
    return {
      id: row.id,
      signalId: row.signalId,
      insightId: row.insightId,
      role: row.role,
      note: row.note,
      createdAt: row.createdAt.toISOString(),
      removedAt: row.removedAt?.toISOString() ?? null,
      signalTitle: signal.title,
      statement: insight?.statement ?? null,
      /** The insight shown may contain a model's words. */
      model:
        insight !== undefined &&
        (insight.sourceRunId !== null ||
          own.some((v) => v.sourceRunId !== null)),
      verdict: verdicts[0]?.verdict ?? null,
      support: claimSupport([...latest.values()]),
      changes,
    };
  });
}

/** The project's active links with the opportunities' current names. */
export async function activeLinks(
  source: Source,
  projectId: string,
  signalId?: string,
) {
  if (!isUuid(projectId) || (signalId !== undefined && !isUuid(signalId))) {
    return [];
  }
  const rows = await source
    .select({
      id: links.id,
      opportunityId: links.opportunityId,
      name: nameOf,
      signalId: links.signalId,
      insightId: links.insightId,
      role: links.role,
    })
    .from(links)
    .innerJoin(opportunities, eq(opportunities.id, links.opportunityId))
    .innerJoin(revisions, currentRevision)
    .where(
      and(
        eq(links.projectId, projectId),
        isNull(links.removedAt),
        signalId === undefined ? undefined : eq(links.signalId, signalId),
      ),
    )
    .orderBy(asc(links.createdAt), asc(links.id));
  const origins = await modelOrigins(source, [
    ...new Set(rows.map((row) => row.opportunityId)),
  ]);
  return rows.map((row) => ({
    ...row,
    /** The name may contain a model's words. */
    model: origins.has(row.opportunityId),
  }));
}

export function createLinkStore(db: Database) {
  const values = (
    projectId: string,
    opportunityId: string,
    link: z.output<typeof linkSchema>,
  ) => ({ ...link, id: randomUUID(), projectId, opportunityId });

  return {
    /** Active links, and what the project has that could be linked. */
    async linkOverview(projectId: string) {
      if (!isUuid(projectId)) {
        return { links: [], signals: [], insights: [] };
      }
      return {
        links: await activeLinks(db, projectId),
        signals: await db
          .select({ id: signals.id, title: signals.title })
          .from(signals)
          .where(eq(signals.projectId, projectId))
          .orderBy(desc(signals.createdAt)),
        insights: await db
          .select({
            id: insights.id,
            signalId: insights.signalId,
            statement: insights.statement,
          })
          .from(insights)
          .innerJoin(signals, eq(signals.id, insights.signalId))
          .where(eq(signals.projectId, projectId))
          .orderBy(desc(insights.createdAt)),
      };
    },

    async link(projectId: string, id: string, input: unknown) {
      const parsed = linkSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const sent = parsed.data;
      return db.transaction(async (tx) => {
        const locked = await lockOpportunity(tx, projectId, id);
        if (locked.status === "rejected") return locked;
        if (!(await targetExists(tx, projectId, sent))) {
          return rejected("not_found");
        }
        const [active] = await tx
          .select()
          .from(links)
          .where(
            and(
              eq(links.opportunityId, id),
              eq(links.signalId, sent.signalId),
              sent.insightId === null
                ? isNull(links.insightId)
                : eq(links.insightId, sent.insightId),
              isNull(links.removedAt),
            ),
          );
        if (active) {
          // A repeated request changes nothing; another role or note would.
          return active.role === sent.role && active.note === sent.note
            ? { status: "ok" as const }
            : rejected("conflict");
        }
        await tx.insert(links).values(values(projectId, id, sent));
        await tx
          .update(opportunities)
          .set({ updatedAt: sql`now()` })
          .where(eq(opportunities.id, id));
        return { status: "ok" as const };
      });
    },

    /** Records the removal; the link stays in the history. */
    async unlink(projectId: string, id: string, input: unknown) {
      const parsed = unlinkSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { linkId } = parsed.data;
      return db.transaction(async (tx) => {
        const locked = await lockOpportunity(tx, projectId, id);
        if (locked.status === "rejected") return locked;
        const own = and(eq(links.id, linkId), eq(links.opportunityId, id));
        const [row] = await tx.select().from(links).where(own);
        if (!row) return rejected("not_found");
        if (row.removedAt === null) {
          await tx
            .update(links)
            .set({ removedAt: sql`now()` })
            .where(own);
          await tx
            .update(opportunities)
            .set({ updatedAt: sql`now()` })
            .where(eq(opportunities.id, id));
        }
        return { status: "ok" as const };
      });
    },

    /**
     * Creates an opportunity with its first link, both or neither. A repeated
     * request with the same ID and content creates nothing; other content is a
     * conflict. One transaction, and so one time, for both: `modelOrigins`
     * knows by it what the opportunity was started from.
     */
    async createFromEvidence(projectId: string, input: unknown) {
      const parsed = fromEvidenceSchema.safeParse(input);
      if (!parsed.success || !isUuid(projectId)) {
        return rejected("invalid_input");
      }
      const { fields, link } = parsed.data;
      const id = parsed.data.id.toLowerCase();
      return db.transaction(async (tx) => {
        if (!(await targetExists(tx, projectId, link))) {
          return rejected("not_found");
        }
        const [created] = await tx
          .insert(opportunities)
          .values({ id, projectId })
          .onConflictDoNothing()
          .returning({ id: opportunities.id });
        if (!created) {
          // The same request: compared with what it first wrote.
          const [first] = await tx
            .select()
            .from(links)
            .where(
              and(eq(links.opportunityId, id), eq(links.projectId, projectId)),
            )
            .orderBy(asc(links.createdAt), asc(links.id))
            .limit(1);
          if (!first) return rejected("conflict");
          const [original] = await tx
            .select({ fields: revisions.fields })
            .from(revisions)
            .where(and(eq(revisions.opportunityId, id), eq(revisions.seq, 1)));
          const written = original!.fields as OpportunityFields;
          const same =
            first.signalId === link.signalId &&
            first.insightId === link.insightId &&
            first.role === link.role &&
            first.note === link.note &&
            RECORD_FIELDS.every((field) => written[field] === fields[field]);
          return same ? { status: "ok" as const, id } : rejected("conflict");
        }
        await tx
          .insert(revisions)
          .values({ opportunityId: id, seq: 1, fields });
        await tx.insert(links).values(values(projectId, id, link));
        return { status: "ok" as const, id };
      });
    },
  };
}
