import { schema, type Database } from "@founderos/database/connection";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  max,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { inProject } from "./project-scope.js";
import type { RunState } from "./runs.js";

/*
 * Read-only lists of a project's runs and approvals. The caller has
 * checked the project ID against the workspace. Pages are keyed on the time and ID of the last row, so
 * rows that arrive while paging never shift or repeat an older page.
 */

const {
  runs,
  runEvents,
  conversations,
  conversationBranches,
  messages,
  approvalRequests,
  approvalDecisions,
  projects,
} = schema;

export const HISTORY_PAGE_SIZE = 25;
/** Most pending approvals listed at once; the count stays exact. */
export const MAX_PENDING_LISTED = 100;

/** `at` keeps the database's microseconds, which a Date would drop. */
export type HistoryCursor = { at: string; id: string };

const cursorPattern = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)_([0-9a-f-]+)$/;

export function encodeCursor({ at, id }: HistoryCursor) {
  return `${at}_${id}`;
}

/** Whether PostgreSQL takes it: a date that exists, and it has no year 0. */
function isStorableTime(at: string) {
  const time = new Date(at);
  return (
    !Number.isNaN(time.getTime()) &&
    // An impossible day would become a day of the next month.
    time.toISOString().slice(0, 19) === at.slice(0, 19) &&
    !at.startsWith("0000")
  );
}

export function decodeCursor(value: string): HistoryCursor | null {
  const match = cursorPattern.exec(value);
  if (!match) return null;
  const [, at, id] = match;
  if (!z.uuid().safeParse(id).success || !isStorableTime(at!)) return null;
  return { at: at!, id: id! };
}

export type RunHistoryFilter = {
  states?: readonly RunState[];
  /** Created at or after. */
  since?: Date;
  /** Created before. */
  until?: Date;
  before?: HistoryCursor;
  limit?: number;
};

const exact = (
  column: typeof runs.createdAt | typeof approvalRequests.requestedAt,
) =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const pendingNow = sql`${approvalRequests.state} = 'pending' AND ${approvalRequests.expiresAt} > clock_timestamp()`;

export function createRunHistoryStore(db: Database) {
  async function approvalPage(
    projectId: string,
    pending: boolean,
    before: HistoryCursor | undefined,
    limit: number,
  ) {
    const at = exact(approvalRequests.requestedAt);
    const rows = await db
      .select({
        id: approvalRequests.id,
        runId: runs.id,
        conversationId: runs.conversationId,
        branchId: runs.branchId,
        conversationTitle: conversations.title,
        at,
      })
      .from(approvalRequests)
      .innerJoin(runs, eq(runs.id, approvalRequests.runId))
      .leftJoin(conversations, eq(conversations.id, runs.conversationId))
      .where(
        and(
          inProject(runs.projectId, projectId),
          pending ? pendingNow : sql`NOT (${pendingNow})`,
          before
            ? sql`(${approvalRequests.requestedAt}, ${approvalRequests.id}) < (${before.at}::timestamptz, ${before.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(
        ...(pending
          ? [asc(approvalRequests.expiresAt), asc(approvalRequests.id)]
          : [desc(approvalRequests.requestedAt), desc(approvalRequests.id)]),
      )
      .limit(limit + 1);
    return rows;
  }

  return {
    async listRuns(projectId: string, filter: RunHistoryFilter = {}) {
      const limit = filter.limit ?? HISTORY_PAGE_SIZE;
      const rows = await db
        .select({
          id: runs.id,
          state: runs.state,
          providerId: runs.providerId,
          conversationId: runs.conversationId,
          branchId: runs.branchId,
          conversationTitle: conversations.title,
          createdAt: runs.createdAt,
          startedAt: runs.startedAt,
          endedAt: runs.endedAt,
          at: exact(runs.createdAt),
        })
        .from(runs)
        .leftJoin(conversations, eq(conversations.id, runs.conversationId))
        .where(
          and(
            inProject(runs.projectId, projectId),
            filter.states ? inArray(runs.state, [...filter.states]) : undefined,
            filter.since ? gte(runs.createdAt, filter.since) : undefined,
            filter.until ? lt(runs.createdAt, filter.until) : undefined,
            filter.before
              ? sql`(${runs.createdAt}, ${runs.id}) < (${filter.before.at}::timestamptz, ${filter.before.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        runs: page.map((row) => ({
          id: row.id,
          state: row.state,
          providerId: row.providerId,
          conversationId: row.conversationId,
          branchId: row.branchId,
          conversationTitle: row.conversationTitle,
          createdAt: row.createdAt.toISOString(),
          startedAt: row.startedAt?.toISOString() ?? null,
          endedAt: row.endedAt?.toISOString() ?? null,
        })),
        next:
          rows.length > limit && last
            ? encodeCursor({ at: last.at, id: last.id })
            : null,
      };
    },

    async conversationTitle(conversationId: string): Promise<string | null> {
      const [row] = await db
        .select({ title: conversations.title })
        .from(conversations)
        .where(eq(conversations.id, conversationId));
      return row?.title ?? null;
    },

    /**
     * A conversation's branches, a parent before its children, with how many
     * messages each holds now. Messages are only ever added at the end, so
     * the count and last position describe a set that no longer changes.
     */
    async branchOutline(conversationId: string) {
      const parent = alias(messages, "parent");
      return db
        .select({
          id: conversationBranches.id,
          parentMessageId: conversationBranches.parentMessageId,
          parentBranchId: parent.branchId,
          createdAt: conversationBranches.createdAt,
          messageCount: count(messages.id),
          lastPosition: max(messages.position),
        })
        .from(conversationBranches)
        .leftJoin(parent, eq(parent.id, conversationBranches.parentMessageId))
        .leftJoin(messages, eq(messages.branchId, conversationBranches.id))
        .where(eq(conversationBranches.conversationId, conversationId))
        .groupBy(conversationBranches.id, parent.branchId)
        .orderBy(
          asc(conversationBranches.createdAt),
          asc(conversationBranches.id),
        );
    },

    /**
     * One page of a branch's own messages in order, without their text: its
     * size, the run that wrote it and the model the provider reported.
     */
    async messageIndex(
      branchId: string,
      range: { after: number; upTo: number },
      limit = HISTORY_PAGE_SIZE,
    ) {
      return db
        .select({
          id: messages.id,
          position: messages.position,
          bytes: sql<number>`octet_length(${messages.content})`,
          runId: runs.id,
          reportedModelId: sql<string | null>`(
            SELECT ${runEvents.event} -> 'payload' ->> 'modelId'
            FROM ${runEvents}
            WHERE ${runEvents.runId} = ${runs.id}
              AND ${runEvents.type} = 'session.started'
            ORDER BY ${runEvents.seq} LIMIT 1)`,
        })
        .from(messages)
        .leftJoin(runs, eq(runs.assistantMessageId, messages.id))
        .where(
          and(
            eq(messages.branchId, branchId),
            gt(messages.position, range.after),
            lte(messages.position, range.upTo),
          ),
        )
        .orderBy(asc(messages.position))
        .limit(limit);
    },

    /** Pending approvals, the first to expire first. */
    async pendingApprovals(projectId: string) {
      const rows = await approvalPage(
        projectId,
        true,
        undefined,
        MAX_PENDING_LISTED,
      );
      return {
        items: rows.slice(0, MAX_PENDING_LISTED),
        more: rows.length > MAX_PENDING_LISTED,
      };
    },

    /** Approvals no longer waiting, newest request first. */
    async pastApprovals(
      projectId: string,
      before?: HistoryCursor,
      limit = HISTORY_PAGE_SIZE,
    ) {
      const rows = await approvalPage(projectId, false, before, limit);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        next:
          rows.length > limit && last
            ? encodeCursor({ at: last.at, id: last.id })
            : null,
      };
    },

    async countPendingApprovals(projectId: string): Promise<number> {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(approvalRequests)
        .innerJoin(runs, eq(runs.id, approvalRequests.runId))
        .where(and(inProject(runs.projectId, projectId), pendingNow));
      return row?.count ?? 0;
    },

    /**
     * Pending approvals in all open projects of a workspace, and the project
     * of the one that expires first, or null when none is waiting.
     */
    async pendingInWorkspace(
      workspaceId: string,
    ): Promise<{ count: number; firstProjectId: string | null }> {
      const [row] = await db
        .select({
          count: sql<number>`count(*)::int`,
          first: sql<
            string | null
          >`(array_agg(${runs.projectId} ORDER BY ${approvalRequests.expiresAt}, ${approvalRequests.id}))[1]`,
        })
        .from(approvalRequests)
        .innerJoin(runs, eq(runs.id, approvalRequests.runId))
        .innerJoin(projects, eq(projects.id, runs.projectId))
        .where(
          and(
            eq(projects.workspaceId, workspaceId),
            isNull(projects.archivedAt),
            pendingNow,
          ),
        );
      return { count: row?.count ?? 0, firstProjectId: row?.first ?? null };
    },

    /** The recorded approve or deny of each approval that has one. */
    async decisions(approvalIds: readonly string[]) {
      if (approvalIds.length === 0)
        return new Map<
          string,
          { decision: "approved" | "denied"; at: string }
        >();
      const rows = await db
        .select({
          approvalId: approvalDecisions.approvalId,
          toState: approvalDecisions.toState,
          recordedAt: approvalDecisions.recordedAt,
        })
        .from(approvalDecisions)
        .where(
          and(
            inArray(approvalDecisions.approvalId, [...approvalIds]),
            inArray(approvalDecisions.toState, ["approved", "denied"]),
          ),
        );
      return new Map(
        rows.map((row) => [
          row.approvalId,
          {
            decision: row.toState as "approved" | "denied",
            at: row.recordedAt.toISOString(),
          },
        ]),
      );
    },
  };
}

export type RunHistoryStore = ReturnType<typeof createRunHistoryStore>;
