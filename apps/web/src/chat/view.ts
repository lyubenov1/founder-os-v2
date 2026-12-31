import type { ApprovalPreview, Usage } from "@founderos/providers";
import type {
  BrowserError,
  BrowserEvent,
  browserApproval,
  browserBranch,
  browserConversation,
  browserMessage,
  browserRun,
  browserRunContext,
} from "./projection";

/*
 * Browser-side chat state. Pure functions over what the chat API
 * sends, so the UI and its tests share one reading of a run's events. This
 * module is bundled for the browser: it imports only types from the server.
 */

export type ChatConversation = ReturnType<typeof browserConversation>;
export type ChatBranch = ReturnType<typeof browserBranch>;
export type ChatMessage = ReturnType<typeof browserMessage>;
export type ChatRun = ReturnType<typeof browserRun> & {
  context?: ReturnType<typeof browserRunContext>;
  session?: "new" | "resumed" | null;
  waitsForProject?: string | null;
  /** Whether it is a web research run, and what became of its assessment. */
  research?: boolean;
  saved?: {
    proposalId: string;
    state: string;
    documentId: string | null;
  } | null;
};
export type ChatApproval = ReturnType<typeof browserApproval>;
export type RunState = ChatRun["state"];

const terminalStates: readonly RunState[] = [
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
];

export function isTerminal(state: RunState) {
  return terminalStates.includes(state);
}

export type ToolActivity = {
  toolCallId: string;
  toolName: string;
  kind: string;
  summary: string;
  state: "requested" | "running" | "completed" | "failed";
  result: string | null;
  error: BrowserError | null;
};

export type ApprovalActivity = {
  approvalId: string;
  kind: string;
  summary: string;
  actionHash: string;
  /** What would run. Null: it can only be denied. */
  preview: ApprovalPreview | null;
  expiresAt: string | null;
  /** How the request was resolved, once the run reports it. */
  outcome: string | null;
};

type RunTerminal =
  | { type: "run.completed" }
  | { type: "run.failed"; error: BrowserError; sideEffects: string }
  | { type: "run.interrupted"; cause: string; sideEffects: string };

/** What a run's event stream has shown so far. */
export type RunActivity = {
  runId: string;
  /** Highest sequence number applied. Events at or below it are duplicates. */
  lastSeq: number;
  /** Provider messages in the order they started. */
  messages: { id: string; text: string; completed: boolean }[];
  tools: ToolActivity[];
  approvals: ApprovalActivity[];
  warnings: { code: string; message: string }[];
  /** Null until the provider reports usage. Never read as zero. */
  usage: Usage | null;
  modelId: string | null;
  resumed: boolean | null;
  terminal: RunTerminal | null;
};

export function emptyActivity(runId: string): RunActivity {
  return {
    runId,
    lastSeq: 0,
    messages: [],
    tools: [],
    approvals: [],
    warnings: [],
    usage: null,
    modelId: null,
    resumed: null,
    terminal: null,
  };
}

function setMessage(
  activity: RunActivity,
  id: string,
  update: (current: { text: string; completed: boolean }) => {
    text: string;
    completed: boolean;
  },
): RunActivity["messages"] {
  const index = activity.messages.findIndex((message) => message.id === id);
  if (index < 0)
    return [
      ...activity.messages,
      { id, ...update({ text: "", completed: false }) },
    ];
  return activity.messages.map((message, at) =>
    at === index ? { id, ...update(message) } : message,
  );
}

function setTool(
  activity: RunActivity,
  toolCallId: string,
  update: Partial<ToolActivity>,
): ToolActivity[] {
  const index = activity.tools.findIndex(
    (tool) => tool.toolCallId === toolCallId,
  );
  if (index < 0)
    return [
      ...activity.tools,
      {
        toolCallId,
        toolName: "Tool",
        kind: "unknown",
        summary: "",
        state: "requested",
        result: null,
        error: null,
        ...update,
      },
    ];
  return activity.tools.map((tool, at) =>
    at === index ? { ...tool, ...update } : tool,
  );
}

/**
 * Applies one event. Events arrive in sequence order; one already applied
 * (a replay after a reconnect) changes nothing.
 */
export function applyEvent(
  activity: RunActivity,
  event: BrowserEvent,
): RunActivity {
  if (event.runId !== activity.runId || event.seq <= activity.lastSeq)
    return activity;
  const next: RunActivity = { ...activity, lastSeq: event.seq };
  switch (event.type) {
    case "session.started":
      return { ...next, modelId: event.modelId, resumed: event.resumed };
    case "message.delta":
      if (!event.text) return next;
      return {
        ...next,
        messages: setMessage(activity, event.messageId, (current) => ({
          text: current.text + event.text,
          completed: current.completed,
        })),
      };
    case "message.completed":
      return {
        ...next,
        messages: setMessage(activity, event.messageId, () => ({
          text: event.text,
          completed: true,
        })),
      };
    case "tool.requested":
      return {
        ...next,
        tools: setTool(activity, event.toolCallId, {
          toolName: event.toolName,
          kind: event.kind,
          summary: event.summary,
        }),
      };
    case "tool.started":
      return {
        ...next,
        tools: setTool(activity, event.toolCallId, { state: "running" }),
      };
    case "tool.completed":
      return {
        ...next,
        tools: setTool(activity, event.toolCallId, {
          state: "completed",
          result: event.summary,
        }),
      };
    case "tool.failed":
      return {
        ...next,
        tools: setTool(activity, event.toolCallId, {
          state: "failed",
          error: event.error,
        }),
      };
    case "approval.requested":
      return {
        ...next,
        approvals: [
          ...activity.approvals.filter(
            (approval) => approval.approvalId !== event.approvalId,
          ),
          {
            approvalId: event.approvalId,
            kind: event.kind,
            summary: event.summary,
            actionHash: event.actionHash,
            preview: event.preview,
            expiresAt: event.expiresAt,
            outcome: null,
          },
        ],
      };
    case "approval.resolved":
      return {
        ...next,
        approvals: activity.approvals.map((approval) =>
          approval.approvalId === event.approvalId
            ? { ...approval, outcome: event.outcome }
            : approval,
        ),
      };
    case "usage.updated":
      return { ...next, usage: event.usage };
    case "artifact.created":
      return next;
    case "warning":
      return {
        ...next,
        warnings: [
          ...activity.warnings,
          { code: event.code, message: event.message },
        ],
      };
    case "run.completed":
    case "run.failed":
    case "run.interrupted": {
      // An unfinished message's held-back end arrives with the terminal event.
      let messages = next.messages;
      for (const unfinished of event.unfinishedMessages ?? []) {
        messages = setMessage(
          { ...next, messages },
          unfinished.messageId,
          () => ({
            text: unfinished.text,
            completed: false,
          }),
        );
      }
      const terminal: RunTerminal =
        event.type === "run.completed"
          ? { type: event.type }
          : event.type === "run.failed"
            ? {
                type: event.type,
                error: event.error,
                sideEffects: event.sideEffects,
              }
            : {
                type: event.type,
                cause: event.cause,
                sideEffects: event.sideEffects,
              };
      return { ...next, messages, usage: event.usage, terminal };
    }
  }
}

/** The reply as the run has written it so far, joined as the server stores it. */
export function activityText(activity: RunActivity) {
  return activity.messages
    .map((message) => message.text)
    .filter((text) => text.length > 0)
    .join("\n\n");
}

/**
 * Approvals still waiting for the owner. A run that ended waits for none, even
 * if it stopped before it could record what became of them.
 */
export function openApprovals(activity: RunActivity, runEnded: boolean) {
  if (runEnded) return [];
  return activity.approvals.filter((approval) => approval.outcome === null);
}

/**
 * An adapter stopped the turn because it could not bind or answer an
 * approval request safely. Nothing was approved.
 */
export function isFailClosedWarning(code: string) {
  return code.startsWith("approval_");
}

const numberFormat = new Intl.NumberFormat("en-US");

/** Usage in words. Unknown usage or cost is said to be unknown, never zero. */
export function usageSummary(usage: Usage | null) {
  if (!usage) return { tokens: "Tokens unknown", cost: "Cost unknown" };
  const tokens =
    usage.tokens.status === "reported"
      ? `${numberFormat.format(usage.tokens.totalTokens)} tokens (${
          usage.tokens.scope === "turn" ? "this turn" : "whole thread"
        })`
      : "Tokens unknown";
  const cost =
    usage.cost.status === "reported"
      ? `${usage.cost.source === "estimate" ? "About " : ""}$${usage.cost.amountUsd.toFixed(4)}`
      : "Cost unknown";
  return { tokens, cost };
}

export const waitingRunText = (project: string) =>
  `Waiting for the live reply in the project "${project}" to end. This run starts by itself when no other project has a live run. You can stop it.`;

export const runStateLabels: Record<RunState, string> = {
  queued: "Queued",
  running: "Running",
  awaiting_approval: "Waiting for your approval",
  succeeded: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

const interruptCauses: Record<string, string> = {
  cancel_requested: "FounderOS stopped this run before it finished.",
  provider_disconnected: "The provider disconnected before the run finished.",
  process_exited: "The provider process stopped before the run finished.",
  timeout: "The run reached its time limit.",
  worker_lost:
    "The background worker stopped while this run was active. FounderOS ended it.",
  contract_violation:
    "FounderOS stopped this run because the provider broke the expected protocol.",
};

/** A shutdown has the same cause as an owner's stop: only the state differs. */
export function interruptCauseText(
  cause: string | null,
  state: RunState,
  approvals: readonly ApprovalActivity[] = [],
) {
  if (
    cause === "timeout" &&
    approvals.some((approval) => approval.outcome === "expired")
  )
    return "An approval expired before the action could run. The action was not run.";
  if (state === "cancelled") return "You cancelled this run.";
  if (!cause) return "The run stopped before it finished.";
  return interruptCauses[cause] ?? "The run stopped before it finished.";
}

const sideEffectTexts: Record<string, string> = {
  none: "Nothing outside the reply was changed.",
  possible: "A tool may have made changes before the run stopped.",
  unknown: "FounderOS cannot tell whether a tool made changes.",
};

export function sideEffectsText(sideEffects: string | null) {
  return sideEffects ? (sideEffectTexts[sideEffects] ?? null) : null;
}

const approvalOutcomes: Record<string, string> = {
  approved: "Approved once",
  approve_once: "Approved once",
  denied: "Denied",
  deny: "Denied",
  expired: "Expired",
  revoked: "Revoked before it was used",
  consumed: "Approved and used",
  cancelled: "Cancelled",
};

export function approvalOutcomeText(outcome: string | null) {
  if (outcome === null) return "No longer open";
  return approvalOutcomes[outcome] ?? outcome.replaceAll("_", " ");
}

/** Why the API refused a decision, in words. */
export function decisionErrorText(code: string) {
  switch (code) {
    case "expired":
      return "This approval expired. The action was not run.";
    case "already_decided":
      return "This approval was already decided.";
    case "revoked":
    case "consumed":
      return "This approval is no longer open.";
    case "no_preview":
      return "There is no preview of this action, so it cannot be approved.";
    case "incomplete_preview":
      return "This action cannot be shown completely, so it can only be denied.";
    case "run_stopping":
      return "The run is stopping, so it cannot be approved.";
    case "action_hash_mismatch":
    case "run_mismatch":
      return "The request changed since it was shown. Nothing was approved.";
    default:
      return "Could not record your decision. Try again.";
  }
}

/** Groups conversations by when they were last updated, newest first. */
export function groupConversations(
  conversations: readonly ChatConversation[],
  now: Date,
) {
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  const groups: { label: string; items: ChatConversation[] }[] = [
    { label: "Today", items: [] },
    { label: "Yesterday", items: [] },
    { label: "Previous 7 days", items: [] },
    { label: "Older", items: [] },
  ];
  for (const conversation of conversations) {
    const updated = new Date(conversation.updatedAt).getTime();
    const index =
      updated >= startOfDay.getTime()
        ? 0
        : updated >= startOfDay.getTime() - day
          ? 1
          : updated >= startOfDay.getTime() - 7 * day
            ? 2
            : 3;
    groups[index]!.items.push(conversation);
  }
  return groups.filter((group) => group.items.length > 0);
}

/** A title for a conversation started from its first message. */
export function titleFromMessage(content: string) {
  const line = content.trim().split("\n")[0]!.trim();
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

/** The server's forecast of the next turn's provider session. */
export type SessionForecast = {
  status: "new" | "resumed" | "new_after_change" | "new_after_unconfirmed_stop";
  changed?: string[];
} | null;

/**
 * What the composer says before sending when the next turn will likely start
 * a new provider session. Nothing when it continues. The composer asks only
 * in a chat with an earlier turn and no change of provider, which has its own
 * notice.
 */
export function sessionForecastText(
  forecast: SessionForecast,
  providerName: string,
) {
  if (!forecast) return null;
  const reasons: string[] = [];
  // Asked only after an earlier turn with the same provider, so a plain new
  // session means that turn left no session to continue.
  if (forecast.status === "new")
    reasons.push("the last turn has no session to continue");
  else if (forecast.status === "new_after_unconfirmed_stop")
    reasons.push("the provider did not confirm that the last turn ended");
  else if (forecast.status === "new_after_change") {
    const changed = forecast.changed ?? [];
    if (changed.includes("context"))
      reasons.push(
        "the marked documents changed or one the session was given is no longer available",
      );
    if (changed.includes("modelId")) reasons.push("the model changed");
    if (changed.some((key) => key !== "context" && key !== "modelId"))
      reasons.push("the run settings changed");
  } else return null;
  return `Your next message will likely start a new ${providerName} session, because ${reasons.join(" and ")}. It will not include the earlier messages unless you select them.`;
}
