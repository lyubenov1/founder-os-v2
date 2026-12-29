import {
  decodeCursor,
  openRunStates,
  type ApprovalStore,
  type ContextStore,
  type ConversationStore,
  type ProjectStore,
  type RunHistoryStore,
  type RunRecord,
  type RunStore,
} from "@founderos/agents";
import { branchSandboxDir } from "@founderos/core/workspace-location";
import type { LocalWebConfig, OwnerStore } from "@founderos/security";
import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { liveIsolationMessage } from "../chat/refusals";
import { createRouteGuard, failure, json } from "../route-guard";
import {
  browserApproval,
  browserRun,
  browserRunContext,
  createEventProjector,
  type Redact,
} from "../chat/projection";
import { requestedProject } from "../project-scope";
import { readConversationExport } from "./conversation-export";
import {
  createEventBudget,
  exportRedactor,
  exportResponse,
  runExport,
  type Place,
} from "./export";
import { stateFilters } from "./view";

/*
 * Read-only routes of the Runs and Approvals pages, and the exports. The project comes from
 * `?project=` and is checked against the current workspace on every request.
 * Stopping, deciding and running again stay with the chat API.
 */

export type HistoryApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly history: () => RunHistoryStore;
  readonly runs: () => Pick<RunStore, "get" | "eventReader">;
  readonly approvals: () => Pick<ApprovalStore, "get" | "listForRun">;
  readonly projects: () => Pick<
    ProjectStore,
    "getProject" | "getInitialProject" | "listProjects"
  >;
  readonly context: () => Pick<ContextStore, "forRuns">;
  readonly conversations: () => Pick<
    ConversationStore,
    "getConversation" | "getMessage"
  >;
  readonly workspace: () => Promise<{ id: string; dir: string } | null>;
  readonly redact: Redact;
  /** The app's own checkout, which an export names by a marker. */
  readonly checkout?: string | undefined;
};

const instant = z.iso
  .datetime()
  // PostgreSQL has no year 0.
  .refine((value) => !value.startsWith("0000"))
  .transform((value) => new Date(value));
const listQuery = z.object({
  state: z.enum(stateFilters).optional(),
  since: instant.optional(),
  until: instant.optional(),
});

export function createHistoryApi(options: HistoryApiOptions) {
  const { redact } = options;
  const route = createRouteGuard(options.config, options.owners);

  function cursor(request: Request) {
    const value = new URL(request.url).searchParams.get("before");
    if (value === null) return undefined;
    return decodeCursor(value) ?? failure(400, "invalid_cursor");
  }

  /** The folders an export replaces, besides those the browser never sees. */
  async function places(workspaceDir: string): Promise<Place[]> {
    // The folder that holds every branch sandbox of this workspace.
    const sandboxes = dirname(dirname(branchSandboxDir(workspaceDir, "any")));
    const found = [
      { path: workspaceDir, marker: "[workspace]" },
      { path: sandboxes, marker: "[sandboxes]" },
    ];
    if (options.checkout) {
      const real = await realpath(options.checkout).catch(() => null);
      for (const path of new Set([options.checkout, real]))
        if (path) found.push({ path, marker: "[checkout]" });
    }
    return found;
  }

  const title = (value: string | null) =>
    value === null ? null : redact(value);

  async function contextOf(
    current: { workspace: { id: string }; projectId: string },
    run: RunRecord,
  ) {
    const found = await options
      .context()
      .forRuns(current.workspace.id, current.projectId, [run.id]);
    return browserRunContext(found.get(run.id), redact);
  }

  /** The run and its approval list, only within the requested project. */
  async function scopedRun(request: Request, runId: string) {
    const current = await requestedProject(request, options);
    if (current instanceof Response) return current;
    const run = await options.runs().get(runId, current.projectId);
    if (!run) return failure(404, "not_found");
    return { current, run };
  }

  async function approvalItems(
    current: { projectId: string },
    rows: Awaited<ReturnType<RunHistoryStore["pastApprovals"]>>["items"],
  ) {
    const decisions = await options
      .history()
      .decisions(rows.map((row) => row.id));
    const items = await Promise.all(
      rows.map(async (row) => {
        const record = await options.approvals().get(row.id, current.projectId);
        return record
          ? {
              ...browserApproval(record, redact),
              conversationId: row.conversationId,
              branchId: row.branchId,
              conversationTitle: title(row.conversationTitle),
              decision: decisions.get(row.id)?.decision ?? null,
              decidedAt: decisions.get(row.id)?.at ?? null,
            }
          : null;
      }),
    );
    return items.filter((item) => item !== null);
  }

  return {
    listRuns: route(false, async (request) => {
      const parameters = new URL(request.url).searchParams;
      const query = listQuery.safeParse(Object.fromEntries(parameters));
      if (!query.success) return failure(400, "invalid_input");
      const before = cursor(request);
      if (before instanceof Response) return before;
      const current = await requestedProject(request, options);
      if (current instanceof Response) return current;
      const { state, since, until } = query.data;
      const page = await options.history().listRuns(current.projectId, {
        ...(state === undefined
          ? {}
          : { states: state === "active" ? openRunStates : [state] }),
        ...(since === undefined ? {} : { since }),
        ...(until === undefined ? {} : { until }),
        ...(before === undefined ? {} : { before }),
      });
      return json(200, {
        runs: page.runs.map((run) => ({
          ...run,
          conversationTitle: title(run.conversationTitle),
        })),
        next: page.next,
      });
    }),

    getRun: route<{ runId: string }>(
      false,
      async (request, _owner, { runId }) => {
        const found = await scopedRun(request, runId);
        if (found instanceof Response) return found;
        const { current, run } = found;
        const approvals = await options.approvals().listForRun(run.id);
        const projects = await options
          .projects()
          .listProjects(current.workspace.id);
        const conversationTitle = run.conversationId
          ? await options.history().conversationTitle(run.conversationId)
          : null;
        return json(200, {
          run: {
            ...browserRun(run, redact),
            billingMode: run.billingMode,
            agentVersionId: run.agentVersionId,
            skillVersionIds: run.skillVersionIds,
            policyVersionId: run.policyVersionId,
            context: await contextOf(current, run),
            conversationTitle: title(conversationTitle),
            blockedReason:
              run.state === "queued" &&
              run.providerId !== "fixture" &&
              projects.filter((project) => project.archivedAt === null).length >
                1
                ? liveIsolationMessage
                : null,
          },
          approvals: approvals.map((approval) =>
            browserApproval(approval, redact),
          ),
        });
      },
    ),

    exportRun: route<{ runId: string }>(
      false,
      async (request, _owner, { runId }) => {
        const found = await scopedRun(request, runId);
        if (found instanceof Response) return found;
        const { current, run } = found;
        const reader = options.runs().eventReader(run.id, 0);
        const strict = exportRedactor(
          redact,
          await places(current.workspace.dir),
        );
        const project = createEventProjector(strict);
        const budget = createEventBudget();
        let lastSeq: number;
        read: for (;;) {
          const page = await reader.next();
          if (page.status === "not_found") return failure(404, "not_found");
          if (page.status === "invalid")
            return failure(409, "stored_events_invalid");
          lastSeq = page.lastSeq;
          for (const stored of page.events)
            if (!budget.add(project(stored))) break read;
          if (page.caughtUp) break;
        }
        // Read the run again: it may have moved on while its events were read.
        const latest =
          (await options.runs().get(run.id, current.projectId)) ?? run;
        const body = runExport({
          run: { ...latest, lastEventSeq: lastSeq },
          context: await contextOf(current, latest),
          approvals: await options.approvals().listForRun(run.id),
          events: budget.events,
          redact: strict,
          exportedAt: new Date().toISOString(),
        });
        return exportResponse(`run-${run.id}.json`, body);
      },
    ),

    /** Every branch of a conversation, only within the requested project. */
    exportConversation: route<{ conversationId: string }>(
      false,
      async (request, _owner, { conversationId }) => {
        const current = await requestedProject(request, options);
        if (current instanceof Response) return current;
        const conversation = await options
          .conversations()
          .getConversation(conversationId, current.projectId);
        if (!conversation) return failure(404, "not_found");
        const history = options.history();
        const body = await readConversationExport({
          conversation,
          outline: await history.branchOutline(conversation.id),
          messageIndex: (branch, range) => history.messageIndex(branch, range),
          getMessage: (id) => options.conversations().getMessage(id),
          getRun: (id) => options.runs().get(id, current.projectId),
          contexts: (ids) =>
            options
              .context()
              .forRuns(current.workspace.id, current.projectId, ids),
          redact: exportRedactor(redact, await places(current.workspace.dir)),
          exportedAt: new Date().toISOString(),
        });
        return exportResponse(`conversation-${conversation.id}.json`, body);
      },
    ),

    listApprovals: route(false, async (request) => {
      const before = cursor(request);
      if (before instanceof Response) return before;
      const current = await requestedProject(request, options);
      if (current instanceof Response) return current;
      const pending = await options
        .history()
        .pendingApprovals(current.projectId);
      const past = await options
        .history()
        .pastApprovals(current.projectId, before);
      return json(200, {
        pending: await approvalItems(current, pending.items),
        morePending: pending.more,
        past: await approvalItems(current, past.items),
        next: past.next,
      });
    }),

    /**
     * For the sidebar. A request that names no project counts every open
     * project of the workspace.
     */
    countPending: route(false, async (request) => {
      if (new URL(request.url).searchParams.has("project")) {
        const current = await requestedProject(request, options);
        if (current instanceof Response) return current;
        return json(200, {
          pending: await options
            .history()
            .countPendingApprovals(current.projectId),
        });
      }
      const workspace = await options.workspace();
      if (!workspace) return failure(503, "workspace_unavailable");
      const { count } = await options
        .history()
        .pendingInWorkspace(workspace.id);
      return json(200, { pending: count });
    }),
  };
}

export type HistoryApi = ReturnType<typeof createHistoryApi>;
