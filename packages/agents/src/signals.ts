import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { schema, type Database } from "@founderos/database/connection";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  assessmentSchema,
  captureSchema,
  claimSchema,
  claimSupport,
  correctionSchema,
  findExcerpt,
  insightSchema,
  SCORE_WEIGHTS,
  SIGNAL_PAGE_SIZE,
  weightedScore,
  type CheckStatus,
  type Evidence,
  type Scores,
} from "./signal-rules.js";
import type { RunState } from "./runs.js";
import { isUuid } from "./project-scope.js";
import { activeLinks } from "./opportunity-links.js";

/*
 * Signals: outside texts the owner judges, with claims, assessments and
 * insights. Every call names the workspace and project; a signal of another
 * one is not found. The original and every version are never changed
 * (migration 0011).
 */

const {
  signals,
  signalClaims,
  signalClaimVersions,
  signalAssessments,
  signalInsights,
  signalInsightClaims,
  conversationBranches,
  conversations,
  messages,
  runs,
} = schema;

export type SignalScope = { workspaceId: string; projectId: string };
export type SignalState = "inbox" | "assessed" | "archived";

export type SignalRejection =
  | "invalid_input"
  | "not_found"
  | "excerpt_not_found"
  | "evidence_required"
  | "run_not_from_signal";
type Rejected = {
  status: "rejected";
  reason: SignalRejection | "stale" | "conflict";
};
const rejected = (reason: Rejected["reason"]): Rejected => ({
  status: "rejected",
  reason,
});

/** A search for the text itself, not a pattern. */
const contains = (query: string) => `%${query.replace(/[\\%_]/g, "\\$&")}%`;

const hasAssessment = (db: Database) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(signalAssessments)
      .where(eq(signalAssessments.signalId, signals.id)),
  );

/**
 * Whether a version may contain a model's words: it, or an earlier one it may
 * repeat, was accepted from a run. Versions are newest first.
 */
const fromModel = (versions: { sourceRunId: string | null }[], index: number) =>
  versions.slice(index).some((version) => version.sourceRunId !== null);

const inScope = (scope: SignalScope) =>
  and(
    eq(signals.workspaceId, scope.workspaceId),
    eq(signals.projectId, scope.projectId),
  );

const stateOf = (archivedAt: Date | null, assessed: boolean): SignalState =>
  archivedAt ? "archived" : assessed ? "assessed" : "inbox";

/** Signals that are not archived, in one project or the whole workspace. */
export async function countSignals(
  db: Database,
  workspaceId: string,
  projectId?: string,
): Promise<number> {
  if (!isUuid(workspaceId) || (projectId !== undefined && !isUuid(projectId))) {
    return 0;
  }
  const [row] = await db
    .select({ total: count() })
    .from(signals)
    .where(
      and(
        eq(signals.workspaceId, workspaceId),
        projectId === undefined ? undefined : eq(signals.projectId, projectId),
        isNull(signals.archivedAt),
      ),
    );
  return row!.total;
}

/** The newest signals not archived, with the current verdict or null. */
export async function recentSignals(
  db: Database,
  workspaceId: string,
  projectId?: string,
) {
  if (!isUuid(workspaceId) || (projectId !== undefined && !isUuid(projectId))) {
    return [];
  }
  const rows = await db
    .select({
      id: signals.id,
      projectId: signals.projectId,
      title: signals.title,
      verdict: sql<
        string | null
      >`(SELECT a.verdict FROM ${signalAssessments} a WHERE a.signal_id = ${signals}.id ORDER BY a.version DESC LIMIT 1)`,
    })
    .from(signals)
    .where(
      and(
        eq(signals.workspaceId, workspaceId),
        projectId === undefined ? undefined : eq(signals.projectId, projectId),
        isNull(signals.archivedAt),
      ),
    )
    .orderBy(desc(signals.createdAt), desc(signals.id))
    .limit(5);
  return rows;
}

export function createSignalStore(db: Database) {
  async function signalRow(
    source: Pick<Database, "select">,
    scope: SignalScope,
    id: string,
    lock = false,
  ) {
    if (![scope.workspaceId, scope.projectId, id].every(isUuid)) return null;
    const query = source
      .select()
      .from(signals)
      .where(and(inScope(scope), eq(signals.id, id)));
    const [row] = await (lock ? query.for("no key update") : query);
    return row ?? null;
  }

  /** The first message of a conversation. */
  const asked = alias(messages, "asked");

  /** Runs of conversations started from the signal. */
  const fromSignal = (scope: SignalScope, signalId: string) =>
    and(
      eq(conversations.signalId, signalId),
      eq(runs.projectId, scope.projectId),
    );

  /** Whether a record may name the run as its source; null names none. */
  async function mayName(
    tx: Pick<Database, "select">,
    scope: SignalScope,
    signalId: string,
    runId: string | null,
  ) {
    if (runId === null) return true;
    const [run] = await tx
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(conversations, eq(conversations.id, runs.conversationId))
      .where(
        and(
          fromSignal(scope, signalId),
          eq(runs.id, runId),
          eq(runs.state, "succeeded"),
        ),
      );
    return run !== undefined;
  }

  /** The claim's text position and rules, or why it is refused. */
  function checkClaim(
    content: string,
    claim: { excerpt: string; status: CheckStatus; evidence: Evidence[] },
  ) {
    const found = claim.excerpt ? findExcerpt(content, claim.excerpt) : null;
    if (claim.excerpt && !found) return rejected("excerpt_not_found");
    if (claim.status !== "unverified" && claim.evidence.length === 0) {
      return rejected("evidence_required");
    }
    return {
      status: "ok" as const,
      excerptStart: found?.start ?? null,
      excerptEnd: found?.end ?? null,
    };
  }

  /** Each claim with its versions, newest first; claims oldest first. */
  async function claimsOf(signalIds: string[]) {
    if (signalIds.length === 0) return [];
    const rows = await db
      .select({
        version: signalClaimVersions,
        claimedAt: signalClaims.createdAt,
      })
      .from(signalClaimVersions)
      .innerJoin(signalClaims, eq(signalClaims.id, signalClaimVersions.claimId))
      .where(inArray(signalClaimVersions.signalId, signalIds))
      .orderBy(
        asc(signalClaims.createdAt),
        asc(signalClaims.id),
        desc(signalClaimVersions.version),
      );
    const claims = new Map<
      string,
      (typeof signalClaimVersions.$inferSelect)[]
    >();
    for (const { version } of rows) {
      const versions = claims.get(version.claimId);
      if (versions) versions.push(version);
      else claims.set(version.claimId, [version]);
    }
    return [...claims].map(([id, versions]) => ({
      id,
      versions: versions.map((row, index) => ({
        version: row.version,
        statement: row.statement,
        excerpt: row.excerpt,
        excerptStart: row.excerptStart,
        excerptEnd: row.excerptEnd,
        kind: row.kind,
        status: row.status,
        evidence: row.evidence as Evidence[],
        reason: row.reason,
        sourceRunId: row.sourceRunId,
        model: fromModel(versions, index),
        createdAt: row.createdAt.toISOString(),
      })),
    }));
  }

  /** Insights with the current check status of their linked claims. */
  async function withSupport(rows: (typeof signalInsights.$inferSelect)[]) {
    if (rows.length === 0) return [];
    const links = await db
      .select()
      .from(signalInsightClaims)
      .where(
        inArray(
          signalInsightClaims.insightId,
          rows.map((row) => row.id),
        ),
      );
    const claims = await claimsOf([...new Set(rows.map((r) => r.signalId))]);
    return rows.map((row) => {
      const linked = claims.filter((claim) =>
        links.some(
          (link) => link.insightId === row.id && link.claimId === claim.id,
        ),
      );
      return {
        id: row.id,
        signalId: row.signalId,
        statement: row.statement,
        implications: row.implications,
        tags: row.tags,
        sourceRunId: row.sourceRunId,
        /** Its own text, or that of a claim shown with it. */
        model:
          row.sourceRunId !== null ||
          linked.some((claim) => claim.versions[0]!.model),
        createdAt: row.createdAt.toISOString(),
        claims: linked.map((claim) => ({
          id: claim.id,
          statement: claim.versions[0]!.statement,
          status: claim.versions[0]!.status,
        })),
        support: claimSupport(linked.map((c) => c.versions[0]!.status)),
      };
    });
  }

  return {
    /** The same text in the project is kept once; `existing` names it. */
    async capture(scope: SignalScope, input: unknown) {
      const parsed = captureSchema.safeParse(input);
      if (!parsed.success || !Object.values(scope).every(isUuid)) {
        return rejected("invalid_input");
      }
      const { content, ...meta } = parsed.data;
      const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
      const [created] = await db
        .insert(signals)
        .values({
          id: randomUUID(),
          ...scope,
          content,
          sha256,
          title: meta.title,
          sourceUrl: meta.sourceUrl || null,
          author: meta.author,
          publishedOn: meta.publishedOn || null,
          question: meta.question,
        })
        .onConflictDoNothing({ target: [signals.projectId, signals.sha256] })
        .returning({ id: signals.id });
      if (created) return { status: "captured" as const, id: created.id };
      const [existing] = await db
        .select({ id: signals.id })
        .from(signals)
        .where(and(inScope(scope), eq(signals.sha256, sha256)));
      return existing
        ? { status: "existing" as const, id: existing.id }
        : rejected("not_found");
    },

    /** Newest first. `query` is looked for in titles and texts. */
    async list(
      scope: SignalScope,
      options: {
        /** `active` is every signal that is not archived. */
        state?: SignalState | "active";
        query?: string;
        offset?: number;
      } = {},
    ) {
      const assessed = hasAssessment(db);
      const { state, query, offset = 0 } = options;
      const where = and(
        inScope(scope),
        state === "archived" ? isNotNull(signals.archivedAt) : undefined,
        state === "active" ? isNull(signals.archivedAt) : undefined,
        state === "inbox" || state === "assessed"
          ? and(
              isNull(signals.archivedAt),
              state === "assessed" ? assessed : not(assessed),
            )
          : undefined,
        query
          ? or(
              ilike(signals.title, contains(query)),
              ilike(signals.content, contains(query)),
            )
          : undefined,
      );
      const [total] = await db
        .select({ total: count() })
        .from(signals)
        .where(where);
      const rows = await db
        .select({
          id: signals.id,
          title: signals.title,
          author: signals.author,
          excerpt: sql<string>`left(${signals.content}, 200)`,
          archivedAt: signals.archivedAt,
          createdAt: signals.createdAt,
          assessed: sql<boolean>`${assessed}`,
        })
        .from(signals)
        .where(where)
        .orderBy(desc(signals.createdAt), desc(signals.id))
        .limit(SIGNAL_PAGE_SIZE)
        .offset(offset);
      return {
        total: total!.total,
        offset,
        pageSize: SIGNAL_PAGE_SIZE,
        signals: rows.map(({ archivedAt, assessed, createdAt, ...row }) => ({
          ...row,
          state: stateOf(archivedAt, assessed),
          createdAt: createdAt.toISOString(),
        })),
      };
    },

    /** Opportunities linked to the signal or to one of its insights. */
    async linkedOpportunities(scope: SignalScope, id: string) {
      return (await signalRow(db, scope, id))
        ? activeLinks(db, scope.projectId, id)
        : [];
    },

    /** Everything about one signal, or null. */
    async get(scope: SignalScope, id: string) {
      const row = await signalRow(db, scope, id);
      if (!row) return null;
      const assessments = await db
        .select()
        .from(signalAssessments)
        .where(eq(signalAssessments.signalId, row.id))
        .orderBy(desc(signalAssessments.version));
      const insights = await db
        .select()
        .from(signalInsights)
        .where(eq(signalInsights.signalId, row.id))
        .orderBy(asc(signalInsights.createdAt), asc(signalInsights.id));
      return {
        signal: {
          id: row.id,
          title: row.title,
          content: row.content,
          sha256: row.sha256,
          sourceUrl: row.sourceUrl,
          author: row.author,
          publishedOn: row.publishedOn,
          question: row.question,
          state: stateOf(row.archivedAt, assessments.length > 0),
          createdAt: row.createdAt.toISOString(),
        },
        claims: await claimsOf([row.id]),
        assessments: assessments.map((assessment, index) => {
          const scores = assessment.scores as Scores;
          const weights = assessment.weights as Record<string, number>;
          return {
            version: assessment.version,
            verdict: assessment.verdict,
            summary: assessment.summary,
            limitations: assessment.limitations,
            scores,
            weights,
            ...weightedScore(scores, weights),
            sourceRunId: assessment.sourceRunId,
            model: fromModel(assessments, index),
            createdAt: assessment.createdAt.toISOString(),
          };
        }),
        insights: await withSupport(insights),
      };
    },

    /** Archiving keeps everything; restoring returns the signal to its list. */
    async setArchived(scope: SignalScope, id: string, archived: boolean) {
      if (![scope.workspaceId, scope.projectId, id].every(isUuid)) {
        return rejected("not_found");
      }
      const [row] = await db
        .update(signals)
        .set({
          archivedAt: archived
            ? sql`coalesce(${signals.archivedAt}, now())`
            : null,
        })
        .where(and(inScope(scope), eq(signals.id, id)))
        .returning({ id: signals.id });
      return row ? { status: "saved" as const } : rejected("not_found");
    },

    /** A repeated request adds nothing; other content with its ID is refused. */
    async addClaim(scope: SignalScope, signalId: string, input: unknown) {
      const parsed = claimSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { id: claimId, ...claim } = parsed.data;
      return db.transaction(async (tx) => {
        const signal = await signalRow(tx, scope, signalId);
        if (!signal) return rejected("not_found");
        if (!(await mayName(tx, scope, signalId, claim.sourceRunId)))
          return rejected("run_not_from_signal");
        const checked = checkClaim(signal.content, claim);
        if (checked.status === "rejected") return checked;
        const [added] = await tx
          .insert(signalClaims)
          .values({ id: claimId, signalId })
          .onConflictDoNothing()
          .returning({ id: signalClaims.id });
        if (!added) {
          const [first] = await tx
            .select()
            .from(signalClaimVersions)
            .where(
              and(
                eq(signalClaimVersions.signalId, signalId),
                eq(signalClaimVersions.claimId, claimId),
                eq(signalClaimVersions.version, 1),
              ),
            );
          const same =
            first &&
            first.statement === claim.statement &&
            (first.excerpt ?? "") === claim.excerpt &&
            first.kind === claim.kind &&
            first.status === claim.status &&
            first.sourceRunId === claim.sourceRunId &&
            isDeepStrictEqual(first.evidence, claim.evidence);
          return same
            ? { status: "saved" as const, id: claimId }
            : rejected("conflict");
        }
        await tx.insert(signalClaimVersions).values({
          ...claim,
          claimId,
          signalId,
          version: 1,
          excerpt: claim.excerpt || null,
          excerptStart: checked.excerptStart,
          excerptEnd: checked.excerptEnd,
        });
        return { status: "saved" as const, id: claimId };
      });
    },

    /** Adds a version. The earlier ones stay, with the reason for the change. */
    async correctClaim(
      scope: SignalScope,
      signalId: string,
      claimId: string,
      input: unknown,
    ) {
      const parsed = correctionSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { expectedVersion, ...claim } = parsed.data;
      return db.transaction(async (tx) => {
        // The lock orders corrections of one signal's claims.
        const signal = await signalRow(tx, scope, signalId, true);
        if (!signal || !isUuid(claimId)) return rejected("not_found");
        if (!(await mayName(tx, scope, signalId, claim.sourceRunId)))
          return rejected("run_not_from_signal");
        const [latest] = await tx
          .select({ version: signalClaimVersions.version })
          .from(signalClaimVersions)
          .where(
            and(
              eq(signalClaimVersions.signalId, signalId),
              eq(signalClaimVersions.claimId, claimId),
            ),
          )
          .orderBy(desc(signalClaimVersions.version))
          .limit(1);
        if (!latest) return rejected("not_found");
        if (latest.version !== expectedVersion) return rejected("stale");
        const checked = checkClaim(signal.content, claim);
        if (checked.status === "rejected") return checked;
        await tx.insert(signalClaimVersions).values({
          ...claim,
          claimId,
          signalId,
          version: latest.version + 1,
          excerpt: claim.excerpt || null,
          excerptStart: checked.excerptStart,
          excerptEnd: checked.excerptEnd,
        });
        return { status: "saved" as const, id: claimId };
      });
    },

    /**
     * Adds the next assessment version with the current weights. It names the
     * version it was made from. A repeated request adds nothing.
     */
    async addAssessment(scope: SignalScope, signalId: string, input: unknown) {
      const parsed = assessmentSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { expectedVersion, ...assessment } = parsed.data;
      const version = expectedVersion + 1;
      return db.transaction(async (tx) => {
        if (!(await signalRow(tx, scope, signalId, true))) {
          return rejected("not_found");
        }
        if (!(await mayName(tx, scope, signalId, assessment.sourceRunId)))
          return rejected("run_not_from_signal");
        const [latest] = await tx
          .select({ version: signalAssessments.version })
          .from(signalAssessments)
          .where(eq(signalAssessments.signalId, signalId))
          .orderBy(desc(signalAssessments.version))
          .limit(1);
        if ((latest?.version ?? 0) !== expectedVersion) {
          const [next] = await tx
            .select()
            .from(signalAssessments)
            .where(
              and(
                eq(signalAssessments.signalId, signalId),
                eq(signalAssessments.version, version),
              ),
            );
          const same =
            next &&
            next.verdict === assessment.verdict &&
            next.summary === assessment.summary &&
            next.limitations === assessment.limitations &&
            next.sourceRunId === assessment.sourceRunId &&
            isDeepStrictEqual(next.scores, assessment.scores);
          return same
            ? { status: "saved" as const, version }
            : rejected("stale");
        }
        await tx.insert(signalAssessments).values({
          ...assessment,
          signalId,
          version,
          weights: SCORE_WEIGHTS,
        });
        return { status: "saved" as const, version };
      });
    },

    /** A repeated request adds nothing; other content with its ID is refused. */
    async addInsight(scope: SignalScope, signalId: string, input: unknown) {
      const parsed = insightSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { id, claimIds, ...insight } = parsed.data;
      return db.transaction(async (tx) => {
        if (!(await signalRow(tx, scope, signalId))) {
          return rejected("not_found");
        }
        if (!(await mayName(tx, scope, signalId, insight.sourceRunId)))
          return rejected("run_not_from_signal");
        if (claimIds.length > 0) {
          const [own] = await tx
            .select({ total: count() })
            .from(signalClaims)
            .where(
              and(
                eq(signalClaims.signalId, signalId),
                inArray(signalClaims.id, claimIds),
              ),
            );
          if (own!.total !== claimIds.length) return rejected("not_found");
        }
        const [added] = await tx
          .insert(signalInsights)
          .values({ ...insight, id, signalId })
          .onConflictDoNothing()
          .returning({ id: signalInsights.id });
        if (!added) {
          const [kept] = await tx
            .select()
            .from(signalInsights)
            .where(
              and(
                eq(signalInsights.id, id),
                eq(signalInsights.signalId, signalId),
              ),
            );
          const links = await tx
            .select({ claimId: signalInsightClaims.claimId })
            .from(signalInsightClaims)
            .where(eq(signalInsightClaims.insightId, id));
          const same =
            kept &&
            kept.statement === insight.statement &&
            kept.implications === insight.implications &&
            kept.sourceRunId === insight.sourceRunId &&
            isDeepStrictEqual(kept.tags, insight.tags) &&
            isDeepStrictEqual(
              links.map((link) => link.claimId).sort(),
              [...claimIds].sort(),
            );
          return same ? { status: "saved" as const, id } : rejected("conflict");
        }
        if (claimIds.length > 0) {
          await tx
            .insert(signalInsightClaims)
            .values(
              claimIds.map((claimId) => ({ insightId: id, claimId, signalId })),
            );
        }
        return { status: "saved" as const, id };
      });
    },

    /**
     * The newest runs that answer the request a conversation was started with.
     * Later questions in it are ordinary chat.
     */
    async analyses(scope: SignalScope, id: string) {
      if (!(await signalRow(db, scope, id))) return [];
      const rows = await db
        .select({
          runId: runs.id,
          conversationId: conversations.id,
          state: runs.state,
          providerId: runs.providerId,
          createdAt: runs.createdAt,
        })
        .from(runs)
        .innerJoin(conversations, eq(conversations.id, runs.conversationId))
        .innerJoin(messages, eq(messages.id, runs.userMessageId))
        .innerJoin(
          conversationBranches,
          and(
            eq(conversationBranches.conversationId, conversations.id),
            isNull(conversationBranches.parentMessageId),
          ),
        )
        .innerJoin(
          asked,
          and(
            eq(asked.branchId, conversationBranches.id),
            eq(asked.position, 1),
          ),
        )
        // Running it again repeats the message.
        .where(and(fromSignal(scope, id), eq(messages.content, asked.content)))
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(SIGNAL_PAGE_SIZE);
      return rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      }));
    },

    /** One of those runs, with its reply once it succeeded, or null. */
    async analysis(
      scope: SignalScope,
      id: string,
      runId: string,
    ): Promise<{
      state: RunState;
      content: string;
      reply: string | null;
    } | null> {
      const signal = await signalRow(db, scope, id);
      if (!signal || !isUuid(runId)) return null;
      const [row] = await db
        .select({ state: runs.state, reply: messages.content })
        .from(runs)
        .innerJoin(conversations, eq(conversations.id, runs.conversationId))
        .innerJoin(messages, eq(messages.id, runs.assistantMessageId))
        .where(and(fromSignal(scope, id), eq(runs.id, runId)));
      return row
        ? {
            state: row.state,
            content: signal.content,
            reply: row.state === "succeeded" ? row.reply : null,
          }
        : null;
    },

    /** The project's insights, newest first. */
    async listInsights(
      scope: SignalScope,
      options: { query?: string; offset?: number } = {},
    ) {
      const { query, offset = 0 } = options;
      const where = and(
        inScope(scope),
        query
          ? or(
              ilike(signalInsights.statement, contains(query)),
              ilike(signalInsights.implications, contains(query)),
              sql`array_to_string(${signalInsights.tags}, ' ') ILIKE ${contains(query)}`,
            )
          : undefined,
      );
      const [total] = await db
        .select({ total: count() })
        .from(signalInsights)
        .innerJoin(signals, eq(signals.id, signalInsights.signalId))
        .where(where);
      const rows = await db
        .select({ insight: signalInsights, signalTitle: signals.title })
        .from(signalInsights)
        .innerJoin(signals, eq(signals.id, signalInsights.signalId))
        .where(where)
        .orderBy(desc(signalInsights.createdAt), desc(signalInsights.id))
        .limit(SIGNAL_PAGE_SIZE)
        .offset(offset);
      const insights = await withSupport(rows.map((row) => row.insight));
      return {
        total: total!.total,
        offset,
        pageSize: SIGNAL_PAGE_SIZE,
        insights: insights.map((insight, index) => ({
          ...insight,
          signalTitle: rows[index]!.signalTitle,
        })),
      };
    },
  };
}

export type SignalStore = ReturnType<typeof createSignalStore>;
export type SignalDetail = NonNullable<Awaited<ReturnType<SignalStore["get"]>>>;
