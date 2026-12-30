import { schema, type Database } from "@founderos/database/connection";
import {
  CONTRACT_VERSION,
  UNKNOWN_USAGE,
  agentRequestSchema,
  createRunEventStreamChecker,
  isTerminalEvent,
  parseAgentEvent,
  type AgentEvent,
  type AgentRequest,
  type PayloadIssue,
  type ProviderError,
  type ProviderId,
  type RunEventStreamChecker,
  type RunIdentity,
  type TerminalEvent,
  type Usage,
} from "@founderos/providers";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { createApprovalStore } from "./approvals.js";
import {
  contextCompatible,
  storedManifest,
  type BuildManifest,
} from "./context.js";
import type { ContextManifest } from "./context-plan.js";
import {
  historyEntry,
  promptWithHistory,
  RESEARCH_AGENT_VERSION,
  storedExecutionSchema,
  type MessageStatus,
  type RunSpec,
  type Tx,
} from "./conversations.js";
import { inProject } from "./project-scope.js";
import { lockWorkspace, projectWithLiveRun } from "./projects.js";
import { constraintOf, sqlStateOf } from "./sql-state.js";

/*
 * Runs and their ordered event log.
 * One worker owns a running run through a lease. Each event is
 * validated with `parseAgentEvent`, checked against the stream rules of
 * `checkRunEventStream`, and stored with the next sequence number in the same
 * transaction as the state change it causes. Database triggers (migration
 * 0005) back the state machine, terminal immutability and gapless sequences.
 */

const {
  runs,
  runEvents,
  messages,
  conversations,
  conversationBranches,
  projects,
} = schema;

export const runStates = schema.runState.enumValues;
export type RunState = (typeof runStates)[number];
export type TerminationIntent =
  (typeof schema.runTerminationIntent.enumValues)[number];
export type RunInterruptCause =
  (typeof schema.runInterruptCause.enumValues)[number];
export type RunSideEffects = (typeof schema.runSideEffects.enumValues)[number];

/** Run transitions. The migration 0005 trigger mirrors this table. */
export const runTransitions: Readonly<Record<RunState, readonly RunState[]>> = {
  queued: ["running", "cancelled"],
  running: [
    "awaiting_approval",
    "succeeded",
    "failed",
    "cancelled",
    "interrupted",
  ],
  // A run waiting for approval can stop, but cannot succeed until the approval resolves.
  awaiting_approval: ["running", "failed", "cancelled", "interrupted"],
  succeeded: [],
  failed: [],
  cancelled: [],
  interrupted: [],
};

export const terminalRunStates: readonly RunState[] = [
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
];
const activeRunStates = ["running", "awaiting_approval"] as const;

/**
 * States of a run that has not ended: the Overview's
 * "active runs". A queued run counts because it is waiting for a worker.
 */
export const openRunStates = [
  "queued",
  "running",
  "awaiting_approval",
] as const satisfies readonly RunState[];
export type OpenRunState = (typeof openRunStates)[number];

export type OpenRunCounts = {
  total: number;
  byState: Record<OpenRunState, number>;
};

/**
 * Counts runs that have not ended, by state, in the workspace's open projects.
 * Runs without a project belong to no workspace and are not counted.
 */
export async function countOpenRuns(
  db: Database,
  workspaceId: string,
  /** One project, or all of them without it. */
  projectId?: string,
): Promise<OpenRunCounts> {
  const rows = await db
    .select({ state: runs.state, count: sql<number>`count(*)::int` })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .where(
      and(
        inArray(runs.state, openRunStates),
        eq(projects.workspaceId, workspaceId),
        isNull(projects.archivedAt),
        projectId === undefined ? undefined : eq(projects.id, projectId),
      ),
    )
    .groupBy(runs.state);
  const byState: Record<OpenRunState, number> = {
    queued: 0,
    running: 0,
    awaiting_approval: 0,
  };
  for (const row of rows) {
    byState[row.state as OpenRunState] = row.count;
  }
  return {
    total: byState.queued + byState.running + byState.awaiting_approval,
    byState,
  };
}

export function canTransitionRun(from: RunState, to: RunState) {
  return runTransitions[from].includes(to);
}

export function isTerminalRunState(state: RunState) {
  return terminalRunStates.includes(state);
}

/**
 * Run state for a terminal event. `cancel_requested` means cancelled only when
 * the owner asked for it; a stop the supervisor asked for, for a shutdown or a
 * contract violation, is an interruption.
 */
export function terminalRunState(
  event: TerminalEvent,
  intent: TerminationIntent | null,
): Extract<RunState, "succeeded" | "failed" | "cancelled" | "interrupted"> {
  switch (event.type) {
    case "run.completed":
      return "succeeded";
    case "run.failed":
      return "failed";
    case "run.interrupted":
      return event.payload.cause === "cancel_requested" &&
        intent === "owner_cancel"
        ? "cancelled"
        : "interrupted";
  }
}

const messageStatusForRun: Record<
  "succeeded" | "failed" | "cancelled" | "interrupted",
  MessageStatus
> = {
  succeeded: "completed",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "interrupted",
};

export type RunRecord = {
  id: string;
  kind: "chat";
  /** The column allows null, but a run without a project never starts. */
  projectId: string | null;
  /** Earlier messages the owner selected for a new provider session. */
  historyMessageIds: string[];
  conversationId: string | null;
  branchId: string | null;
  userMessageId: string | null;
  assistantMessageId: string | null;
  parentRunId: string | null;
  state: RunState;
  providerId: ProviderId;
  modelId: string | null;
  billingMode: AgentRequest["billingMode"];
  contractVersion: number;
  agentVersionId: string;
  skillVersionIds: string[];
  policyVersionId: string;
  contextManifestId: string;
  providerSessionId: string | null;
  providerTurnId: string | null;
  lastEventSeq: number;
  ownerId: string | null;
  leaseExpiresAt: string | null;
  terminationIntent: TerminationIntent | null;
  terminationRequestedAt: string | null;
  interruptCause: RunInterruptCause | null;
  sideEffects: RunSideEffects | null;
  error: ProviderError | null;
  usage: Usage | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  reconciledAt: string | null;
  reconciliation: string | null;
  /**
   * No native turn of the run can still be open: the provider ended it, or the
   * worker recorded that it started no provider process. Required to resume the
   * session.
   */
  nativeTurnEnded: boolean;
};

type RunRow = typeof runs.$inferSelect;

function toRunRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    kind: row.kind,
    projectId: row.projectId,
    historyMessageIds:
      (row.execution as { historyMessageIds?: string[] }).historyMessageIds ??
      [],
    conversationId: row.conversationId,
    branchId: row.branchId,
    userMessageId: row.userMessageId,
    assistantMessageId: row.assistantMessageId,
    parentRunId: row.parentRunId,
    state: row.state,
    providerId: row.providerId,
    modelId: row.modelId,
    billingMode: row.billingMode,
    contractVersion: row.contractVersion,
    agentVersionId: row.agentVersionId,
    skillVersionIds: row.skillVersionIds,
    policyVersionId: row.policyVersionId,
    contextManifestId: row.contextManifestId,
    providerSessionId: row.providerSessionId,
    providerTurnId: row.providerTurnId,
    lastEventSeq: row.lastEventSeq,
    ownerId: row.ownerId,
    leaseExpiresAt: row.leaseExpiresAt?.toISOString() ?? null,
    terminationIntent: row.terminationIntent,
    terminationRequestedAt: row.terminationRequestedAt?.toISOString() ?? null,
    interruptCause: row.interruptCause,
    sideEffects: row.sideEffects,
    error: row.error as ProviderError | null,
    usage: row.usage as Usage | null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    reconciledAt: row.reconciledAt?.toISOString() ?? null,
    reconciliation: row.reconciliation,
    nativeTurnEnded: row.nativeTurnEnded,
  };
}

export function runIdentity(run: {
  id: string;
  providerSessionId: string | null;
  providerTurnId: string | null;
}): RunIdentity {
  return {
    runId: run.id,
    ...(run.providerSessionId === null
      ? {}
      : { providerSessionId: run.providerSessionId }),
    ...(run.providerTurnId === null
      ? {}
      : { providerTurnId: run.providerTurnId }),
  };
}

/** A terminal event written by FounderOS itself, for a run whose provider gave none. */
export function supervisorEvent(
  identity: RunIdentity,
  terminal:
    | {
        type: "run.interrupted";
        cause: Extract<
          TerminalEvent,
          { type: "run.interrupted" }
        >["payload"]["cause"];
        sideEffects: RunSideEffects;
      }
    | { type: "run.failed"; error: ProviderError; sideEffects: RunSideEffects },
): TerminalEvent {
  const envelope: Pick<
    TerminalEvent,
    | "contractVersion"
    | "runId"
    | "providerSessionId"
    | "providerTurnId"
    | "timestamp"
  > = {
    contractVersion: CONTRACT_VERSION,
    ...identity,
    timestamp: new Date().toISOString(),
  };
  return terminal.type === "run.interrupted"
    ? {
        ...envelope,
        type: "run.interrupted",
        payload: {
          cause: terminal.cause,
          sideEffects: terminal.sideEffects,
          usage: UNKNOWN_USAGE,
        },
      }
    : {
        ...envelope,
        type: "run.failed",
        payload: {
          error: terminal.error,
          sideEffects: terminal.sideEffects,
          usage: UNKNOWN_USAGE,
        },
      };
}

export type RunRejection =
  | "invalid_input"
  | "not_found"
  /** The event failed `parseAgentEvent` or belongs to another run. */
  | "invalid_event"
  /** The event breaks the stream rules of `checkRunEventStream`. */
  | "stream_violation"
  /** The event would cause a transition the run state machine does not allow. */
  | "invalid_transition"
  /** Another active run already uses the event's native thread. */
  | "thread_busy"
  /** The caller does not hold the run's lease. */
  | "not_owner"
  | "not_active";

export type RunRejected = {
  status: "rejected";
  reason: RunRejection;
  state?: RunState;
  /** Locations and rules only; never event content. */
  issues?: PayloadIssue[];
  problems?: string[];
};

/**
 * Whether the run continues the branch's native thread. A thread is reused
 * only when nothing that scopes it changed; otherwise the run starts a new
 * one, and `changed` names what differed so the UI can show the transition.
 */
export type NativeSessionChoice =
  | { status: "new" }
  | { status: "resumed"; providerSessionId: string }
  | { status: "new_after_change"; changed: SessionBoundary[] }
  /**
   * The previous turn ended without the provider confirming it: FounderOS
   * settled it after a stop deadline or a lost worker, or the provider refused
   * it after its process may have started. The run starts a new session.
   */
  | { status: "new_after_unconfirmed_stop" };

/** What a native thread is scoped by (docs/ARCHITECTURE.md, Runs). */
export type SessionBoundary =
  | "billingMode"
  | "modelId"
  | "agentVersionId"
  | "policyVersionId"
  | "workspaceId"
  | "projectId"
  | "sandboxDir"
  | "tools"
  | "context";

export type ClaimOutcome =
  | {
      status: "claimed";
      run: RunRecord;
      request: AgentRequest;
      nativeSession: NativeSessionChoice;
      /** The message with only the owner's own earlier messages, and each alone. */
      owner: { prompt: string; request: string; earlierMessages: string[] };
    }
  /** Another delivery already started or finished the run. */
  | { status: "not_queued"; state: RunState }
  /**
   * An earlier turn on the same branch has not finished, or a live run of
   * another project has not: the turn waits, and its job is retried.
   */
  | { status: "busy" }
  /**
   * The run has no project, or its project belongs to another workspace than the run
   * names or this worker serves. It stays queued, and its job is kept.
   */
  | { status: "refused"; reason: "scope_conflict" }
  | { status: "not_found" };

export type AppendOutcome =
  { status: "appended"; seq: number; state: RunState } | RunRejected;

export type TerminationOutcome =
  | { status: "requested"; intent: TerminationIntent }
  /** A queued run was cancelled before it started. */
  | { status: "cancelled" }
  | { status: "already_requested"; intent: TerminationIntent }
  | { status: "already_terminal"; state: RunState }
  | { status: "not_found" };

export type StoredRunEvent = { seq: number; event: AgentEvent };

export type EventPage =
  | {
      status: "ok";
      state: RunState;
      /** Events after the reader's cursor, in order. */
      events: StoredRunEvent[];
      lastSeq: number;
      /** Every stored event has been read and checked; the next read waits for new ones. */
      caughtUp: boolean;
    }
  | { status: "invalid"; problems: string[] }
  | { status: "not_found" };

/**
 * Follows one run's stored events for a live reader such as SSE. Each read
 * checks only events stored since the last read, so following a long run
 * costs time in proportion to new events, not to the whole stream.
 */
export type RunEventReader = {
  next(limit?: number): Promise<EventPage>;
};

/** Most events one `RunEventReader.next` call reads from storage. */
export const MAX_EVENT_PAGE = 500;

const uuidSchema = z.uuid();
const ownerIdSchema = z.string().min(1).max(128);

/** Reconciliation note for a run whose owner stopped without recording an outcome. */
export const WORKER_LOST_NOTE =
  "The worker that owned this run stopped without recording an outcome. The run was not retried; its side effects could not be confirmed.";

/** Reconciliation note of runs in a copy that was restored from a backup. */
export const RESTORED_NOTE =
  "This run came back with a backup. If it had not ended, FounderOS ended it and does not run it again. A later turn starts a new provider session.";

/** Text of the assistant message from its stored events: completed texts, then any unfinished text. */
function assistantContent(events: readonly AgentEvent[]) {
  const order: string[] = [];
  const text = new Map<string, { text: string; completed: boolean }>();
  for (const event of events) {
    if (event.type !== "message.delta" && event.type !== "message.completed") {
      continue;
    }
    const id = event.payload.messageId;
    let entry = text.get(id);
    if (!entry) {
      entry = { text: "", completed: false };
      text.set(id, entry);
      order.push(id);
    }
    if (event.type === "message.delta") entry.text += event.payload.text;
    else {
      entry.text = event.payload.text;
      entry.completed = true;
    }
  }
  return order
    .map((id) => text.get(id)!.text)
    .filter((part) => part.length > 0)
    .join("\n\n");
}

/** JSON with object keys sorted, so equal values compare equal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The context is compared separately, from the runs' manifests. */
export type SessionScope = Record<Exclude<SessionBoundary, "context">, unknown>;

function sessionScope(run: {
  billingMode: string;
  modelId?: string | null;
  agentVersionId: string;
  policyVersionId: string;
  projectId: string | null;
  execution: unknown;
}): SessionScope {
  const execution = storedExecutionSchema.parse(run.execution);
  return {
    billingMode: run.billingMode,
    modelId: run.modelId ?? null,
    agentVersionId: run.agentVersionId,
    policyVersionId: run.policyVersionId,
    workspaceId: execution.workspaceId,
    projectId: run.projectId,
    sandboxDir: execution.sandboxDir,
    tools: execution.tools,
  };
}

/** What the session rule reads of the turn right before the next one. */
export type PreviousTurn = {
  providerId: string;
  providerSessionId: string | null;
  nativeTurnEnded: boolean;
  scope: SessionScope;
};

/**
 * Whether the next turn continues the native thread of the turn right before
 * it on the branch. The claim and the composer's forecast both decide here.
 * `contextChanged` is asked only when the rest allows the thread.
 */
export async function nativeSessionRule(
  previous: PreviousTurn | undefined,
  next: { providerId: string; scope: SessionScope },
  contextChanged: () => Promise<boolean>,
): Promise<NativeSessionChoice> {
  if (!previous || previous.providerId !== next.providerId)
    return { status: "new" };
  // Refused or failed before a session existed: there is nothing to continue.
  if (!previous.providerSessionId) return { status: "new" };
  // The turn may still be open in the provider: a stop, a lost worker, or a
  // refusal after its process may have started.
  if (!previous.nativeTurnEnded)
    return { status: "new_after_unconfirmed_stop" };
  const changed: SessionBoundary[] = changedBoundaries(
    previous.scope,
    next.scope,
  );
  if (await contextChanged()) changed.push("context");
  return changed.length === 0
    ? { status: "resumed", providerSessionId: previous.providerSessionId }
    : { status: "new_after_change", changed };
}

/**
 * The run before `position` on the branch, or the last one without it. A run
 * that never started is passed over, except, without a position, a queued one.
 */
async function previousTurn(tx: Tx, branchId: string, position?: number) {
  const [previous] = await tx
    .select({ run: runs })
    .from(runs)
    .innerJoin(messages, eq(messages.id, runs.userMessageId))
    .where(
      and(
        eq(runs.branchId, branchId),
        position === undefined ? undefined : lt(messages.position, position),
        position === undefined
          ? or(isNotNull(runs.startedAt), eq(runs.state, "queued"))
          : isNotNull(runs.startedAt),
      ),
    )
    .orderBy(desc(messages.position))
    .limit(1);
  return previous?.run;
}

/** Decides the next turn's session, from the runs and the next manifest. */
async function chooseNativeSession(
  tx: Tx,
  previous: RunRow | undefined,
  next: { providerId: string; scope: SessionScope },
  manifest: ContextManifest | null,
): Promise<NativeSessionChoice> {
  // A session may hold text from outside, so research never continues one.
  if (next.scope.agentVersionId === RESEARCH_AGENT_VERSION)
    return { status: "new" };
  // The session of an assessment holds what a chat turn needs to go on with it.
  if (previous?.agentVersionId === RESEARCH_AGENT_VERSION)
    previous = {
      ...previous,
      agentVersionId: next.scope.agentVersionId as string,
    };
  return nativeSessionRule(
    previous && {
      providerId: previous.providerId,
      // A confirmed turn is reconciled only by a restore: the original
      // installation may have gone on with its session.
      providerSessionId:
        previous.nativeTurnEnded && previous.reconciledAt !== null
          ? null
          : previous.providerSessionId,
      nativeTurnEnded: previous.nativeTurnEnded,
      scope: sessionScope(previous),
    },
    next,
    async () =>
      !(await contextCompatible(
        tx,
        {
          id: previous!.id,
          branchId: previous!.branchId!,
          providerSessionId: previous!.providerSessionId!,
        },
        manifest,
      )),
  );
}

/** The boundaries that differ, so a native thread cannot be reused. */
export function changedBoundaries(before: SessionScope, after: SessionScope) {
  return (Object.keys(after) as (keyof SessionScope)[]).filter(
    (key) => canonicalJson(before[key]) !== canonicalJson(after[key]),
  );
}

/**
 * Whether a provider's terminal event shows the native turn itself ended. A
 * completed or failed turn ended; so did one the provider confirms it
 * cancelled. A disconnect, process exit or timeout only reports lost contact:
 * the turn may still be open in the provider.
 */
function confirmsTurnEnded(event: AgentEvent) {
  if (event.type === "run.completed" || event.type === "run.failed")
    return true;
  return (
    event.type === "run.interrupted" &&
    event.payload.cause === "cancel_requested"
  );
}

/** Limits a query over runs to one project. Without one, for trusted internal callers only, it does not. */
function runScope(projectId: string | undefined) {
  return projectId === undefined
    ? undefined
    : inProject(runs.projectId, projectId);
}

export function createRunStore(db: Database) {
  const approvals = createApprovalStore(db);
  /** Stream checkers by run, valid up to `seq`. Rebuilt from storage when stale. */
  const checkers = new Map<
    string,
    { seq: number; checker: RunEventStreamChecker }
  >();

  async function storedEvents(tx: Tx, runId: string) {
    return tx
      .select({ seq: runEvents.seq, event: runEvents.event })
      .from(runEvents)
      .where(eq(runEvents.runId, runId))
      .orderBy(asc(runEvents.seq));
  }

  /** Parses and checks a stored stream. Problems name positions and rules only. */
  function replay(rows: { seq: number; event: unknown }[]) {
    const checker = createRunEventStreamChecker();
    const events: StoredRunEvent[] = [];
    const problems: string[] = [];
    rows.forEach((row, index) => {
      if (row.seq !== index + 1) {
        problems.push(`event ${index}: sequence ${row.seq} is out of order`);
      }
      const parsed = parseAgentEvent(row.event);
      if (!parsed.ok) {
        problems.push(`event ${index}: ${parsed.error.code}`);
        return;
      }
      problems.push(...checker.push(parsed.event));
      events.push({ seq: row.seq, event: parsed.event });
    });
    return { checker, events, problems };
  }

  async function checkerFor(tx: Tx, run: RunRow) {
    const cached = checkers.get(run.id);
    if (cached && cached.seq === run.lastEventSeq) return cached.checker;
    const { checker, problems } = replay(await storedEvents(tx, run.id));
    if (problems.length > 0) {
      throw new Error("Stored run events break the stream rules");
    }
    return checker;
  }

  /** The run's project, with its conversation agreeing on it. */
  async function runProject(source: Tx | Database, runId: string) {
    const [row] = await source
      .select({ workspaceId: projects.workspaceId })
      .from(runs)
      .innerJoin(projects, eq(projects.id, runs.projectId))
      .innerJoin(
        conversations,
        and(
          eq(conversations.id, runs.conversationId),
          eq(conversations.projectId, runs.projectId),
        ),
      )
      .where(eq(runs.id, runId));
    return row;
  }

  async function lockRun(tx: Tx, runId: string, projectId?: string) {
    const [row] = await tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), runScope(projectId)))
      .for("update");
    return row;
  }

  /**
   * Appends one validated event to a locked, unfinished run and applies its
   * state change. Throws if storage rejects it; callers map known failures.
   */
  async function appendLocked(
    tx: Tx,
    run: RunRow,
    event: AgentEvent,
    options: {
      interruptCause?: RunInterruptCause;
      reconciliation?: string;
      /** The provider wrote this event, so a terminal one confirms its native turn ended. */
      fromProvider?: boolean;
      /** The worker started no provider process, so no native turn is open. */
      unstarted?: boolean;
    } = {},
  ): Promise<AppendOutcome> {
    const checker = await checkerFor(tx, run);
    const problems = checker.push(event);
    // The run's session, once recorded at claim or by an earlier event, never
    // changes: every event that names a session must name this one. The
    // stream rules alone miss a switch when the first events name no session.
    if (
      problems.length === 0 &&
      run.providerSessionId !== null &&
      event.providerSessionId !== undefined &&
      event.providerSessionId !== run.providerSessionId
    ) {
      problems.push(
        `event ${run.lastEventSeq + 1} (${event.type}): provider session ID differs from the run's session`,
      );
    }
    if (problems.length > 0) {
      checkers.delete(run.id);
      return {
        status: "rejected",
        reason: "stream_violation",
        state: run.state,
        problems,
      };
    }

    let next: RunState = run.state;
    if (event.type === "approval.requested") next = "awaiting_approval";
    else if (
      event.type === "approval.resolved" &&
      checker.pendingApprovals.size === 0
    ) {
      next = "running";
    } else if (isTerminalEvent(event)) {
      next = terminalRunState(event, run.terminationIntent);
    }
    if (next !== run.state && !canTransitionRun(run.state, next)) {
      checkers.delete(run.id);
      return {
        status: "rejected",
        reason: "invalid_transition",
        state: run.state,
      };
    }

    const seq = run.lastEventSeq + 1;
    // Advancing the sequence first lets the insert trigger check the event's number.
    await tx
      .update(runs)
      .set({
        lastEventSeq: seq,
        providerSessionId:
          run.providerSessionId ?? event.providerSessionId ?? null,
        providerTurnId: run.providerTurnId ?? event.providerTurnId ?? null,
        updatedAt: sql`clock_timestamp()`,
        ...(isTerminalEvent(event) || next === run.state
          ? {}
          : { state: next }),
      })
      .where(eq(runs.id, run.id));
    await tx.insert(runEvents).values({
      runId: run.id,
      seq,
      type: event.type,
      event,
      recordedAt: sql`clock_timestamp()`,
    });

    if (isTerminalEvent(event)) {
      const final = next as
        "succeeded" | "failed" | "cancelled" | "interrupted";
      await tx
        .update(runs)
        .set({
          state: final,
          ownerId: null,
          leaseExpiresAt: null,
          endedAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
          usage: event.payload.usage,
          nativeTurnEnded:
            options.unstarted === true ||
            (options.fromProvider === true && confirmsTurnEnded(event)),
          ...(event.type === "run.completed"
            ? {}
            : { sideEffects: event.payload.sideEffects }),
          ...(event.type === "run.failed"
            ? { error: event.payload.error }
            : {}),
          ...(event.type === "run.interrupted"
            ? { interruptCause: options.interruptCause ?? event.payload.cause }
            : {}),
          ...(options.reconciliation === undefined
            ? {}
            : {
                reconciledAt: sql`clock_timestamp()`,
                reconciliation: options.reconciliation,
              }),
        })
        .where(eq(runs.id, run.id));
      const stored = await storedEvents(tx, run.id);
      const content = assistantContent(
        stored.map((row) => row.event as AgentEvent),
      );
      await tx
        .update(messages)
        .set({
          status: messageStatusForRun[final],
          content,
          completedAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(messages.id, run.assistantMessageId!),
            inArray(messages.status, ["pending", "streaming"]),
          ),
        );
      // An ended run never acts on an approval: revoke the open ones in the same transaction.
      await approvals.revokeAllForRunInTransaction(
        tx,
        run.id,
        { kind: "system" },
        "The run ended.",
      );
      checkers.delete(run.id);
    } else {
      checkers.set(run.id, { seq, checker });
    }
    return { status: "appended", seq, state: next };
  }

  /** Runs `work` in a transaction; a failure drops the cached checker, which may have advanced. */
  async function inRunTransaction<T>(
    runId: string,
    work: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    try {
      return await db.transaction(work);
    } catch (error) {
      checkers.delete(runId);
      throw error;
    }
  }

  return {
    async get(runId: string, projectId?: string): Promise<RunRecord | null> {
      if (!uuidSchema.safeParse(runId).success) return null;
      const [row] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.id, runId), runScope(projectId)));
      return row ? toRunRecord(row) : null;
    },

    async listForBranch(branchId: string): Promise<RunRecord[]> {
      if (!uuidSchema.safeParse(branchId).success) return [];
      const rows = await db
        .select()
        .from(runs)
        .where(eq(runs.branchId, branchId))
        .orderBy(asc(runs.createdAt), asc(runs.id));
      return rows.map(toRunRecord);
    },

    /**
     * Takes ownership of the next turn and builds its provider request.
     *
     * A run job means "start the next turn of this run's branch". The claim
     * starts the branch's earliest queued run by message position, which may
     * be an earlier turn than the job's own run, so the order turns were sent
     * in never depends on which job the queue delivers first. Every turn has
     * one job, so every turn still starts once. A delivery that finds no
     * queued turn on the branch sees `not_queued` and must not execute
     * anything; one that finds a turn still active, or a live run of another
     * project, sees `busy` and retries.
     */
    async claim(
      runId: string,
      ownerId: string,
      leaseMs: number,
      /** The workspace the worker resolved from its own configuration. */
      workspaceId: string,
      /** Queued runs without a job of their own: never started, only cancelled. */
      withoutJob: readonly string[] = [],
    ): Promise<ClaimOutcome | RunRejected> {
      if (
        !uuidSchema.safeParse(runId).success ||
        !ownerIdSchema.safeParse(ownerId).success ||
        !z.int().positive().safeParse(leaseMs).success
      ) {
        return { status: "rejected", reason: "invalid_input" };
      }
      try {
        return await db.transaction(async (tx) => {
          const [job] = await tx
            .select({ state: runs.state, branchId: runs.branchId })
            .from(runs)
            .where(eq(runs.id, runId));
          if (!job) return { status: "not_found" } as const;
          // `runs_chat_has_messages` gives every run a conversation, a branch
          // and both messages, so these columns are never null.
          const branchId = job.branchId!;
          // One claim per branch at a time: the branch row serializes them.
          await tx
            .select({ id: conversationBranches.id })
            .from(conversationBranches)
            .where(eq(conversationBranches.id, branchId))
            .for("update");
          const [next] = await tx
            .select({
              run: runs,
              position: messages.position,
              content: messages.content,
            })
            .from(runs)
            .innerJoin(messages, eq(messages.id, runs.userMessageId))
            .where(
              and(
                eq(runs.branchId, branchId),
                eq(runs.state, "queued"),
                notInArray(runs.id, [...withoutJob]),
              ),
            )
            .orderBy(asc(messages.position))
            .limit(1)
            .for("update", { of: runs });
          if (!next) {
            const [current] = await tx
              .select({ state: runs.state })
              .from(runs)
              .where(eq(runs.id, runId));
            return {
              status: "not_queued",
              state: current?.state ?? job.state,
            } as const;
          }
          const { run, position } = next;
          const project = await runProject(tx, run.id);
          if (
            !project ||
            project.workspaceId !==
              storedExecutionSchema
                .parse(run.execution)
                .workspaceId.toLowerCase() ||
            project.workspaceId !== workspaceId.toLowerCase()
          ) {
            return { status: "refused", reason: "scope_conflict" } as const;
          }
          if (
            run.providerId !== "fixture" &&
            (await lockWorkspace(tx, project.workspaceId)) &&
            (await projectWithLiveRun(
              tx,
              project.workspaceId,
              run.projectId!,
            )) !== null
          ) {
            return { status: "busy" } as const;
          }
          const [active] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                eq(runs.branchId, branchId),
                inArray(runs.state, ["running", "awaiting_approval"]),
              ),
            )
            .limit(1);
          if (active) return { status: "busy" } as const;
          let [claimed] = await tx
            .update(runs)
            .set({
              state: "running",
              ownerId,
              leaseExpiresAt: sql`clock_timestamp() + make_interval(secs => ${leaseMs / 1000})`,
              startedAt: sql`clock_timestamp()`,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(and(eq(runs.id, run.id), eq(runs.state, "queued")))
            .returning();
          if (!claimed) throw new Error("Run changed while locked");

          await tx
            .update(messages)
            .set({ status: "streaming", updatedAt: sql`clock_timestamp()` })
            .where(
              and(
                eq(messages.id, claimed.assistantMessageId!),
                eq(messages.status, "pending"),
              ),
            );
          const conversationId = claimed.conversationId!;
          let prompt = next.content;
          const owner = {
            prompt: next.content,
            request: next.content,
            earlierMessages: [] as string[],
          };
          // A follow-up turn continues the native thread only of the turn right
          // before it on the branch, and only when nothing that scopes the
          // thread changed. After any other turn the thread is out of date.
          const nativeSession = await chooseNativeSession(
            tx,
            await previousTurn(tx, branchId, position),
            { providerId: claimed.providerId, scope: sessionScope(claimed) },
            await storedManifest(tx, claimed.id),
          );
          const providerSessionId =
            nativeSession.status === "resumed"
              ? nativeSession.providerSessionId
              : undefined;
          if (providerSessionId !== undefined) {
            // Record the session before the provider is called, so a turn that
            // stops before its first event still marks the session as in use.
            const [withSession] = await tx
              .update(runs)
              .set({ providerSessionId, updatedAt: sql`clock_timestamp()` })
              .where(eq(runs.id, claimed.id))
              .returning();
            if (!withSession) throw new Error("Run changed while locked");
            claimed = withSession;
          }
          const execution = storedExecutionSchema.parse(claimed.execution);
          // A new session gets only the history the owner selected for this
          // turn, from this conversation. A resumed one already has its own.
          const selected = execution.historyMessageIds ?? [];
          if (providerSessionId === undefined && selected.length > 0) {
            const history = await tx
              .select({ role: messages.role, content: messages.content })
              .from(messages)
              .where(
                and(
                  inArray(messages.id, selected),
                  eq(messages.conversationId, conversationId),
                  eq(messages.status, "completed"),
                ),
              )
              .orderBy(asc(messages.position));
            prompt = promptWithHistory(history.map(historyEntry), prompt);
            // A reply can hold text from outside, so a search plan sees none.
            const own = history.filter((one) => one.role === "user");
            owner.prompt = promptWithHistory(
              own.map(historyEntry),
              next.content,
            );
            owner.earlierMessages.push(...own.map((one) => one.content));
          }
          const request = agentRequestSchema.parse({
            contractVersion: CONTRACT_VERSION,
            runId: claimed.id,
            workspaceId: execution.workspaceId,
            projectId: claimed.projectId,
            conversationId,
            ...(providerSessionId === undefined ? {} : { providerSessionId }),
            ...(claimed.modelId === null ? {} : { modelId: claimed.modelId }),
            billingMode: claimed.billingMode,
            agentVersionId: claimed.agentVersionId,
            skillVersionIds: claimed.skillVersionIds,
            policyVersionId: claimed.policyVersionId,
            prompt,
            contextManifestId: claimed.contextManifestId,
            sandboxDir: execution.sandboxDir,
            tools: execution.tools,
            limits: execution.limits,
          });
          return {
            status: "claimed",
            run: toRunRecord(claimed),
            request,
            nativeSession,
            owner,
          } as const;
        });
      } catch (error) {
        if (
          sqlStateOf(error) === "23505" &&
          constraintOf(error) === "runs_one_active_per_branch_idx"
        ) {
          return { status: "busy" };
        }
        throw error;
      }
    },

    /**
     * A forecast of whether the next turn on the branch would continue its
     * native session, by the rule the claim applies. It writes nothing. Null
     * while a turn is in progress or when the context would be refused.
     */
    async forecastSession(
      branchId: string,
      projectId: string,
      spec: RunSpec,
      buildManifest: BuildManifest,
    ): Promise<NativeSessionChoice | null> {
      if (!uuidSchema.safeParse(branchId).success) return null;
      let forecast: NativeSessionChoice | null = null;
      const discard = new Error("forecast only");
      try {
        await db.transaction(async (tx) => {
          const previous = await previousTurn(tx, branchId);
          if (previous && !isTerminalRunState(previous.state)) throw discard;
          const built = await buildManifest(tx, {
            workspaceId: spec.execution.workspaceId.toLowerCase(),
            projectId,
            historyMessageIds: [],
          });
          if (built.status !== "built") throw discard;
          forecast = await chooseNativeSession(
            tx,
            previous,
            {
              providerId: spec.providerId,
              scope: sessionScope({ ...spec, projectId }),
            },
            built.manifest,
          );
          // Rolled back, so building the manifest leaves no trace.
          throw discard;
        });
      } catch (error) {
        if (error !== discard) throw error;
      }
      return forecast;
    },

    /**
     * Whether the run's project still matches its conversation and the given
     * workspace. Checked again before a provider is called.
     */
    async inWorkspace(runId: string, workspaceId: string): Promise<boolean> {
      const project = await runProject(db, runId);
      return project?.workspaceId === workspaceId.toLowerCase();
    },

    /** Extends the lease and reports any termination intent the owner must act on. */
    async renewLease(
      runId: string,
      ownerId: string,
      leaseMs: number,
    ): Promise<
      | {
          status: "renewed";
          state: RunState;
          terminationIntent: TerminationIntent | null;
        }
      | { status: "lost" }
    > {
      const [row] = await db
        .update(runs)
        .set({
          leaseExpiresAt: sql`clock_timestamp() + make_interval(secs => ${leaseMs / 1000})`,
        })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.ownerId, ownerId),
            inArray(runs.state, activeRunStates),
          ),
        )
        .returning({
          state: runs.state,
          terminationIntent: runs.terminationIntent,
        });
      return row ? { status: "renewed", ...row } : { status: "lost" };
    },

    /**
     * Validates and appends one event for the run's owner, applying the state
     * change it causes in the same transaction. `source` says who wrote it:
     * only a terminal event from the provider, or one for a run whose provider
     * process was never started (`unstarted`), shows that no native turn is
     * open, which a later turn needs to resume the native session.
     */
    async append(
      runId: string,
      ownerId: string,
      raw: unknown,
      source: "provider" | "supervisor" | "unstarted" = "provider",
    ): Promise<AppendOutcome> {
      const parsed = parseAgentEvent(raw);
      if (!parsed.ok) {
        return {
          status: "rejected",
          reason: "invalid_event",
          issues: parsed.error.issues,
        };
      }
      if (parsed.event.runId !== runId) {
        return {
          status: "rejected",
          reason: "invalid_event",
          issues: [{ path: "runId", code: "invalid_value" }],
        };
      }
      try {
        return await inRunTransaction(runId, async (tx) => {
          const run = await lockRun(tx, runId);
          if (!run) return { status: "rejected", reason: "not_found" } as const;
          if (run.state === "queued" || isTerminalRunState(run.state)) {
            return {
              status: "rejected",
              reason: "not_active",
              state: run.state,
            } as const;
          }
          if (run.ownerId !== ownerId) {
            return {
              status: "rejected",
              reason: "not_owner",
              state: run.state,
            } as const;
          }
          return appendLocked(tx, run, parsed.event, {
            fromProvider: source === "provider",
            unstarted: source === "unstarted",
          });
        });
      } catch (error) {
        if (
          sqlStateOf(error) === "23505" &&
          constraintOf(error) === "runs_one_active_per_native_session_idx"
        ) {
          return { status: "rejected", reason: "thread_busy" };
        }
        throw error;
      }
    },

    /**
     * Records why a run must stop, before anything stops the provider. A
     * queued run cancelled by the owner ends at once; a running run is
     * stopped by its owner, which reads the intent with its lease.
     */
    async requestTermination(
      runId: string,
      intent: TerminationIntent,
      projectId?: string,
    ): Promise<TerminationOutcome | RunRejected> {
      if (
        !uuidSchema.safeParse(runId).success ||
        !schema.runTerminationIntent.enumValues.includes(intent)
      ) {
        return { status: "rejected", reason: "invalid_input" };
      }
      return inRunTransaction(runId, async (tx) => {
        const run = await lockRun(tx, runId, projectId);
        if (!run) return { status: "not_found" } as const;
        if (isTerminalRunState(run.state)) {
          return { status: "already_terminal", state: run.state } as const;
        }
        if (run.terminationIntent !== null) {
          return {
            status: "already_requested",
            intent: run.terminationIntent,
          } as const;
        }
        if (run.state === "queued" && intent !== "owner_cancel") {
          // Only the owner stops a run that has not started.
          return {
            status: "rejected",
            reason: "invalid_input",
            state: run.state,
          } as const;
        }
        const [updated] = await tx
          .update(runs)
          .set({
            terminationIntent: intent,
            terminationRequestedAt: sql`clock_timestamp()`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(runs.id, runId))
          .returning();
        if (run.state === "queued") {
          const outcome = await appendLocked(
            tx,
            updated!,
            supervisorEvent(runIdentity(updated!), {
              type: "run.interrupted",
              cause: "cancel_requested",
              sideEffects: "none",
            }),
          );
          if (outcome.status !== "appended") {
            throw new Error("Could not cancel the queued run");
          }
          return { status: "cancelled" } as const;
        }
        return { status: "requested", intent } as const;
      });
    },

    /**
     * Settles runs whose owner's lease expired: the worker stopped without
     * recording an outcome. Each becomes `interrupted` with unknown side
     * effects and is never retried automatically.
     */
    async reconcileAbandoned(limit = 100): Promise<string[]> {
      const reconciled: string[] = [];
      while (reconciled.length < limit) {
        const runId = await inRunTransaction("", async (tx) => {
          const [run] = await tx
            .select()
            .from(runs)
            .where(
              and(
                inArray(runs.state, activeRunStates),
                lt(runs.leaseExpiresAt, sql`clock_timestamp()`),
              ),
            )
            .orderBy(asc(runs.leaseExpiresAt))
            .limit(1)
            .for("update", { skipLocked: true });
          if (!run) return null;
          checkers.delete(run.id);
          const outcome = await appendLocked(
            tx,
            run,
            supervisorEvent(runIdentity(run), {
              type: "run.interrupted",
              cause: "process_exited",
              sideEffects: "unknown",
            }),
            { interruptCause: "worker_lost", reconciliation: WORKER_LOST_NOTE },
          );
          if (outcome.status !== "appended") {
            throw new Error("Could not reconcile an abandoned run");
          }
          return run.id;
        });
        if (runId === null) break;
        reconciled.push(runId);
      }
      return reconciled;
    },

    /**
     * Settles every run of a restored copy, before anything may start on it:
     * queued ones are cancelled, active ones interrupted with unknown side
     * effects, their open approvals revoked, and no earlier provider session
     * can be resumed.
     */
    async settleRestored() {
      await inRunTransaction("", async (tx) => {
        const open = await tx
          .select()
          .from(runs)
          .where(inArray(runs.state, ["queued", ...activeRunStates]))
          .orderBy(asc(runs.id))
          .for("update");
        for (const found of open) {
          const queued = found.state === "queued";
          let run = found;
          if (queued) {
            // Only a stop by the owner, who restores, cancels a run.
            const [stopped] = await tx
              .update(runs)
              .set({
                terminationIntent: "owner_cancel",
                terminationRequestedAt: sql`clock_timestamp()`,
              })
              .where(eq(runs.id, run.id))
              .returning();
            run = stopped!;
          }
          const outcome = await appendLocked(
            tx,
            run,
            supervisorEvent(runIdentity(run), {
              type: "run.interrupted",
              cause: queued ? "cancel_requested" : "process_exited",
              sideEffects: queued ? "none" : "unknown",
            }),
            {
              ...(queued ? {} : { interruptCause: "worker_lost" }),
              reconciliation: RESTORED_NOTE,
            },
          );
          if (outcome.status !== "appended")
            throw new Error("Could not settle a restored run");
        }
        await tx
          .update(runs)
          .set({
            reconciledAt: sql`clock_timestamp()`,
            reconciliation: RESTORED_NOTE,
          })
          .where(
            and(
              isNotNull(runs.providerSessionId),
              eq(runs.nativeTurnEnded, true),
            ),
          );
      });
    },

    /**
     * A reader that returns the run's stored events after `afterSeq`, in
     * pages. It checks every stored event and the stream
     * rules from the first event, including those at or before the cursor,
     * and a finished run's stream must end with its terminal event. Once a
     * read finds a problem, every later read reports it.
     */
    eventReader(runId: string, afterSeq = 0): RunEventReader {
      const valid =
        uuidSchema.safeParse(runId).success &&
        z.int().nonnegative().safeParse(afterSeq).success;
      const checker = createRunEventStreamChecker();
      let checkedSeq = 0;
      let failed: string[] | null = null;
      return {
        async next(limit = MAX_EVENT_PAGE): Promise<EventPage> {
          if (!valid) return { status: "not_found" };
          if (failed) return { status: "invalid", problems: failed };
          const pageSize = Math.min(
            Math.max(1, Math.trunc(limit)),
            MAX_EVENT_PAGE,
          );
          const page = await db.transaction(
            async (tx) => {
              const [run] = await tx
                .select({ state: runs.state, lastEventSeq: runs.lastEventSeq })
                .from(runs)
                .where(eq(runs.id, runId));
              if (!run) return { status: "not_found" } as const;
              const rows = await tx
                .select({ seq: runEvents.seq, event: runEvents.event })
                .from(runEvents)
                .where(
                  and(
                    eq(runEvents.runId, runId),
                    gt(runEvents.seq, checkedSeq),
                  ),
                )
                .orderBy(asc(runEvents.seq))
                .limit(pageSize);
              const problems: string[] = [];
              const events: StoredRunEvent[] = [];
              for (const row of rows) {
                if (row.seq !== checkedSeq + 1) {
                  problems.push(
                    `event ${checkedSeq}: sequence ${row.seq} is out of order`,
                  );
                  break;
                }
                const parsed = parseAgentEvent(row.event);
                if (!parsed.ok) {
                  problems.push(`event ${checkedSeq}: ${parsed.error.code}`);
                  break;
                }
                problems.push(...checker.push(parsed.event));
                checkedSeq = row.seq;
                if (row.seq > afterSeq) {
                  events.push({ seq: row.seq, event: parsed.event });
                }
              }
              if (checkedSeq > run.lastEventSeq) {
                problems.push("stored events do not match the run's sequence");
              }
              const caughtUp = checkedSeq === run.lastEventSeq;
              if (
                problems.length === 0 &&
                !caughtUp &&
                rows.length < pageSize
              ) {
                problems.push("stored events do not match the run's sequence");
              }
              if (
                problems.length === 0 &&
                caughtUp &&
                isTerminalRunState(run.state) &&
                checkedSeq > 0
              ) {
                problems.push(...checker.finish());
              }
              if (problems.length > 0) {
                return { status: "invalid", problems } as const;
              }
              return {
                status: "ok",
                state: run.state,
                events,
                lastSeq: run.lastEventSeq,
                caughtUp,
              } as const;
            },
            { isolationLevel: "repeatable read", accessMode: "read only" },
          );
          if (page.status === "invalid") failed = page.problems;
          return page;
        },
      };
    },
  };
}

export type RunStore = ReturnType<typeof createRunStore>;
