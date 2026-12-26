import type { BrowserError, BrowserEvent } from "../chat/projection";
import { approvalOutcomeText, type RunState } from "../chat/view";

/*
 * Browser-side helpers of the Runs and Approvals pages. Pure functions; this
 * module imports only types from the server.
 */

export const stateFilters = [
  "active",
  "queued",
  "running",
  "awaiting_approval",
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type StateFilter = (typeof stateFilters)[number];

/** What the Runs page keeps in its URL. */
export type RunFilters = {
  state: StateFilter | "";
  /** Local calendar days, `YYYY-MM-DD`, both included. */
  from: string;
  to: string;
  before: string;
};

type Query = Record<string, string | string[] | undefined>;

function day(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value)) return "";
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)
    ? value
    : "";
}

/** Reads the filters from the URL. Anything unreadable is left out. */
export function parseRunFilters(query: Query): RunFilters {
  const state = stateFilters.find((value) => value === query.state) ?? "";
  return {
    state,
    from: day(query.from),
    to: day(query.to),
    before: typeof query.before === "string" ? query.before : "",
  };
}

/** The API query for a page of runs. Days are the browser's local days. */
export function runsApiPath(filters: RunFilters) {
  const query = new URLSearchParams();
  if (filters.state) query.set("state", filters.state);
  if (filters.from)
    query.set("since", new Date(`${filters.from}T00:00:00`).toISOString());
  if (filters.to) {
    const end = new Date(`${filters.to}T00:00:00`);
    end.setDate(end.getDate() + 1);
    query.set("until", end.toISOString());
  }
  if (filters.before) query.set("before", filters.before);
  const text = query.toString();
  return `/api/history/runs${text ? `?${text}` : ""}`;
}

/** The Runs page URL for these filters. */
export function runsPageUrl(project: string, filters: RunFilters) {
  const query = new URLSearchParams({ project });
  for (const [key, value] of Object.entries(filters))
    if (value) query.set(key, value);
  return `/runs?${query.toString()}`;
}

export function conversationUrl(
  project: string,
  conversationId: string,
  branchId: string | null,
) {
  return `/chat/${conversationId}?project=${project}${branchId ? `&branch=${branchId}` : ""}`;
}

export function durationText(ms: number) {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return minutes < 60
    ? `${minutes} min ${seconds} s`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Time between two stored instants; never computed from the current time. */
export function elapsed(from: string | null, to: string | null) {
  return from && to ? Date.parse(to) - Date.parse(from) : null;
}

export function runDuration(run: {
  state: RunState;
  startedAt: string | null;
  endedAt: string | null;
}) {
  const ms = elapsed(run.startedAt, run.endedAt);
  if (ms !== null) return durationText(ms);
  if (!run.startedAt) return run.endedAt ? "Never started" : "Not started";
  return "In progress";
}

/** Whether an approved action ran. The provider's use of it is not observed. */
export function carriedOutText(state: string) {
  if (state === "consumed")
    return "Unknown: the approval was used, but which tool result belongs to it is not recorded; see the run";
  if (state === "approved") return "Not yet";
  return "Not carried out";
}

export function pastDecisionText(
  state: string,
  decision: "approved" | "denied" | null,
) {
  if (decision === "denied") return "Denied";
  if (decision === "approved")
    return state === "expired"
      ? "Approved once, then expired"
      : state === "revoked"
        ? "Approved once, then revoked"
        : "Approved once";
  return approvalOutcomeText(state);
}

type TimelineEntry = {
  seq: number;
  timestamp: string;
  title: string;
  detail: string;
};

export type Timeline = { lastSeq: number; entries: TimelineEntry[] };

export const emptyTimeline: Timeline = { lastSeq: 0, entries: [] };

function describe(event: BrowserEvent): [string, string] | null {
  switch (event.type) {
    case "session.started":
      return [event.resumed ? "Session resumed" : "Session started", ""];
    case "message.delta":
      return null;
    case "message.completed":
      return ["Reply text completed", ""];
    case "tool.requested":
      return [`Tool requested: ${event.toolName}`, event.summary];
    case "tool.started":
      return ["Tool started", ""];
    case "tool.completed":
      return ["Tool completed", event.summary ?? ""];
    case "tool.failed":
      return ["Tool failed", event.error.message];
    case "approval.requested":
      return ["Approval requested", event.summary];
    case "approval.resolved":
      return ["Approval resolved", approvalOutcomeText(event.outcome)];
    case "usage.updated":
      return ["Usage reported", ""];
    case "artifact.created":
      return ["Artifact created", `${event.mediaType}, ${event.byteLength} B`];
    case "warning":
      return ["Warning", event.message];
    case "run.completed":
      return ["Run completed", ""];
    case "run.failed":
      return ["Run failed", event.error.message];
    case "run.interrupted":
      // Also the cause when FounderOS itself asked for the stop.
      return event.cause === "cancel_requested"
        ? ["Run stopped before it finished", ""]
        : ["Run interrupted", ""];
  }
}

/** Adds one stored event; a replayed one changes nothing. */
export function addToTimeline(
  timeline: Timeline,
  event: BrowserEvent,
): Timeline {
  if (event.seq <= timeline.lastSeq) return timeline;
  const described = describe(event);
  return {
    lastSeq: event.seq,
    entries: described
      ? [
          ...timeline.entries,
          {
            seq: event.seq,
            timestamp: event.timestamp,
            title: described[0],
            detail: described[1],
          },
        ]
      : timeline.entries,
  };
}

/**
 * Agent and policy versions every chat run records. No definition is stored
 * for them; the stored value still decides whether a session continues.
 */
const builtInVersions: ReadonlySet<string> = new Set([
  "founderos-chat-default.v0",
  "founderos-chat-policy.v0",
]);

/** "Built-in chat" for the chat's own versions, any other value as it is. */
export function versionText(id: string) {
  return builtInVersions.has(id) ? "Built-in chat" : id;
}

const retryFormat = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "short",
});

/**
 * What a failed run says, in the chat and on its page: the stored message,
 * and the waiting time in the owner's time zone if the provider reported one.
 */
export function failureText(
  error: Pick<BrowserError, "message" | "retryAfter">,
) {
  const at = error.retryAfter ? new Date(error.retryAfter) : null;
  return at && !Number.isNaN(at.getTime())
    ? `${error.message} The provider said retrying may work after ${retryFormat.format(at)}.`
    : error.message;
}
