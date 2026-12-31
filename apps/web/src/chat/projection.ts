import type { ContextManifest, ContextOutcome } from "@founderos/agents";
import { homedir } from "node:os";
import type {
  ApprovalRecord,
  Branch,
  Conversation,
  Project,
  Message,
  RunRecord,
  StoredRunEvent,
} from "@founderos/agents";
import {
  createRedactor,
  type AgentEvent,
  type ApprovalPreview,
  type ProviderError,
  type Redact,
  type Usage,
} from "@founderos/providers";

/*
 * What the browser receives from the chat API. Every field is copied
 * from an allowlist, never spread from a stored record: native session, turn,
 * event and request IDs, native error codes, run configuration and paths stay
 * on the server. Text an adapter wrote is redacted for local paths that could
 * name the home folder or a Codex home.
 */

export { createRedactor, type Redact };

/** Folders whose paths never reach the browser. */
export function sensitiveRoots(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return [env.CODEX_HOME, env.FOUNDEROS_CODEX_HOME, homedir()]
    .filter((root): root is string => !!root && root.length > 1)
    .map((root) => root.replace(/\/+$/, ""))
    .sort((a, b) => b.length - a.length);
}

/** Characters a redacted path never contains; text is released up to the last of them. */
const boundary = /[\s"'`]/;
const quote = /["'`]/;

/**
 * Where a quote that opens a path (followed by `/` or `~`, or last) is still
 * open on the last line of `raw`, if one is.
 */
function openPathQuote(raw: string) {
  let open: { char: string; index: number } | undefined;
  for (let index = raw.lastIndexOf("\n") + 1; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (!quote.test(char)) continue;
    if (open) {
      if (char === open.char) open = undefined;
      continue;
    }
    const next = raw[index + 1];
    if (next === undefined || next === "/" || next === "~")
      open = { char, index };
  }
  return open?.index;
}

/**
 * How much of `raw` is safe to redact and release now: everything up to the
 * last boundary character, less any tail that could begin a folder this
 * redactor removes. A path is released only once it is complete, so one
 * split across deltas is redacted as a whole.
 */
function releasable(raw: string, roots: readonly string[]) {
  let cut = 0;
  for (let index = raw.length - 1; index >= 0; index -= 1) {
    if (boundary.test(raw[index]!)) {
      cut = index + 1;
      break;
    }
  }
  // A quote that opens a path and is not yet closed on its line: the path may hold spaces.
  const open = openPathQuote(raw);
  if (open !== undefined) cut = Math.min(cut, open);
  for (let changed = true; changed;) {
    changed = false;
    for (const root of roots) {
      for (let k = Math.min(root.length - 1, cut); k > 0; k -= 1) {
        if (raw.slice(cut - k, cut) === root.slice(0, k)) {
          cut -= k;
          changed = true;
          break;
        }
      }
    }
  }
  return cut;
}

export type BrowserError = {
  code: string;
  message: string;
  retryable: boolean;
  /** When retrying may succeed, if the provider reported it. */
  retryAfter: string | null;
};

function error(value: ProviderError, redact: Redact): BrowserError {
  return {
    code: value.code,
    message: redact(value.message),
    retryable: value.retryable,
    retryAfter: value.retryAfter,
  };
}

export type BrowserEventPayload =
  | { type: "session.started"; resumed: boolean; modelId: string | null }
  | { type: "message.delta"; messageId: string; text: string }
  | { type: "message.completed"; messageId: string; text: string }
  | {
      type: "tool.requested";
      toolCallId: string;
      toolName: string;
      kind: string;
      summary: string;
    }
  | { type: "tool.started"; toolCallId: string }
  | {
      type: "tool.completed";
      toolCallId: string;
      summary: string | null;
      artifactId: string | null;
    }
  | { type: "tool.failed"; toolCallId: string; error: BrowserError }
  | {
      type: "approval.requested";
      approvalId: string;
      kind: string;
      summary: string;
      actionHash: string;
      preview: ApprovalPreview | null;
      expiresAt: string | null;
    }
  | {
      type: "approval.resolved";
      approvalId: string;
      outcome: string;
      resolvedBy: string;
    }
  | { type: "usage.updated"; usage: Usage }
  | {
      type: "artifact.created";
      artifactId: string;
      mediaType: string;
      byteLength: number;
    }
  | { type: "warning"; code: string; message: string }
  | { type: "run.completed"; usage: Usage }
  | {
      type: "run.failed";
      error: BrowserError;
      sideEffects: string;
      usage: Usage;
    }
  | {
      type: "run.interrupted";
      cause: string;
      sideEffects: string;
      usage: Usage;
    };

export type BrowserEvent = {
  seq: number;
  runId: string;
  timestamp: string;
  /**
   * On a terminal event: each message that never completed, with its whole
   * redacted text. Deltas hold back text until a path is complete, so this
   * is how the end of an unfinished reply reaches the browser.
   */
  unfinishedMessages?: { messageId: string; text: string }[];
} & BrowserEventPayload;

function payload(event: AgentEvent, redact: Redact): BrowserEventPayload {
  switch (event.type) {
    case "session.started":
      return {
        type: event.type,
        resumed: event.payload.resumed,
        modelId: event.payload.modelId,
      };
    case "message.delta":
    case "message.completed":
      return {
        type: event.type,
        messageId: event.payload.messageId,
        text: redact(event.payload.text),
      };
    case "tool.requested":
      return {
        type: event.type,
        toolCallId: event.payload.toolCallId,
        toolName: event.payload.toolName,
        kind: event.payload.kind,
        summary: redact(event.payload.summary),
      };
    case "tool.started":
      return { type: event.type, toolCallId: event.payload.toolCallId };
    case "tool.completed":
      return {
        type: event.type,
        toolCallId: event.payload.toolCallId,
        summary:
          event.payload.summary === null ? null : redact(event.payload.summary),
        artifactId: event.payload.artifactId,
      };
    case "tool.failed":
      return {
        type: event.type,
        toolCallId: event.payload.toolCallId,
        error: error(event.payload.error, redact),
      };
    case "approval.requested":
      // The native request ID is routing data for the worker, not for the browser.
      return {
        type: event.type,
        approvalId: event.payload.approvalId,
        kind: event.payload.kind,
        summary: redact(event.payload.summary),
        actionHash: event.payload.actionHash,
        // As the worker stored it: what can be approved is what is shown.
        preview: event.payload.preview,
        expiresAt: event.payload.expiresAt,
      };
    case "approval.resolved":
      return {
        type: event.type,
        approvalId: event.payload.approvalId,
        outcome: event.payload.outcome,
        resolvedBy: event.payload.resolvedBy,
      };
    case "usage.updated":
      return { type: event.type, usage: event.payload.usage };
    case "artifact.created":
      return {
        type: event.type,
        artifactId: event.payload.artifactId,
        mediaType: event.payload.mediaType,
        byteLength: event.payload.byteLength,
      };
    case "warning":
      return {
        type: event.type,
        code: event.payload.code,
        message: redact(event.payload.message),
      };
    case "run.completed":
      return { type: event.type, usage: event.payload.usage };
    case "run.failed":
      return {
        type: event.type,
        error: error(event.payload.error, redact),
        sideEffects: event.payload.sideEffects,
        usage: event.payload.usage,
      };
    case "run.interrupted":
      return {
        type: event.type,
        cause: event.payload.cause,
        sideEffects: event.payload.sideEffects,
        usage: event.payload.usage,
      };
  }
}

export function browserEvent(
  stored: StoredRunEvent,
  redact: Redact,
): BrowserEvent {
  return {
    seq: stored.seq,
    runId: stored.event.runId,
    timestamp: stored.event.timestamp,
    ...payload(stored.event, redact),
  };
}

/**
 * Projects one run's events in order, from its first event. Redacting each
 * delta alone would let a path split across deltas through, so deltas carry
 * the redacted text of their message as far as it is safe to release, and
 * may be empty. `message.completed` carries the whole redacted text. Feed
 * every event from the first, including those a reconnecting client already
 * has, so the output never depends on where a client resumed.
 */
export function createEventProjector(redact: Redact) {
  const messages = new Map<string, { raw: string; sent: string }>();
  return (stored: StoredRunEvent): BrowserEvent => {
    const projected = browserEvent(stored, redact);
    const event = stored.event;
    if (event.type === "message.delta") {
      const id = event.payload.messageId;
      const message = messages.get(id) ?? { raw: "", sent: "" };
      message.raw += event.payload.text;
      const safe = redact(
        message.raw.slice(0, releasable(message.raw, redact.roots)),
      );
      // Redaction works on whole paths, so released text only ever grows.
      const text = safe.startsWith(message.sent)
        ? safe.slice(message.sent.length)
        : "";
      if (text) message.sent = safe;
      messages.set(id, message);
      return { ...projected, type: "message.delta", messageId: id, text };
    }
    if (event.type === "message.completed")
      messages.delete(event.payload.messageId);
    if (
      event.type === "run.completed" ||
      event.type === "run.failed" ||
      event.type === "run.interrupted"
    ) {
      const unfinishedMessages = [...messages].map(([messageId, message]) => ({
        messageId,
        text: redact(message.raw),
      }));
      messages.clear();
      return { ...projected, unfinishedMessages };
    }
    return projected;
  };
}

export function browserConversation(conversation: Conversation) {
  return {
    id: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
  };
}

export function browserProject(project: Project, redact: Redact) {
  return {
    id: project.id,
    name: redact(project.name),
    isInitial: project.isInitial,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    archivedAt: project.archivedAt,
  };
}

export function browserBranch(branch: Branch) {
  return {
    id: branch.id,
    conversationId: branch.conversationId,
    parentMessageId: branch.parentMessageId,
    createdAt: branch.createdAt,
  };
}

export function browserMessage(message: Message, redact: Redact) {
  return {
    id: message.id,
    conversationId: message.conversationId,
    branchId: message.branchId,
    position: message.position,
    role: message.role,
    status: message.status,
    content:
      message.role === "assistant" ? redact(message.content) : message.content,
    createdAt: message.createdAt,
    completedAt: message.completedAt,
  };
}

export function browserRun(run: RunRecord, redact: Redact) {
  return {
    id: run.id,
    conversationId: run.conversationId,
    branchId: run.branchId,
    userMessageId: run.userMessageId,
    assistantMessageId: run.assistantMessageId,
    state: run.state,
    providerId: run.providerId,
    includedMessageIds: run.historyMessageIds,
    modelId: run.modelId,
    lastEventSeq: run.lastEventSeq,
    cancelRequested: run.terminationIntent === "owner_cancel",
    stopping: run.terminationIntent !== null,
    interruptCause: run.interruptCause,
    sideEffects: run.sideEffects,
    error: run.error === null ? null : error(run.error, redact),
    /** Unknown usage stays unknown: it is never shown as zero. */
    usage: run.usage,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    /** Set when FounderOS settled the run itself, for example after a lost worker. */
    reconciliation: run.reconciliation,
  };
}

/**
 * The project a queued live run waits for, or null. `liveElsewhere` names
 * another project with a live run in progress; the test provider never waits.
 */
export function waitsForProject(
  run: Pick<RunRecord, "state" | "providerId">,
  liveElsewhere: string | null,
  redact: Redact,
) {
  return run.state === "queued" &&
    run.providerId !== "fixture" &&
    liveElsewhere !== null
    ? redact(liveElsewhere)
    : null;
}

/** A run's recorded context, or null when none was recorded. */
export function browserRunContext(
  found:
    | {
        manifest: ContextManifest;
        outcome: ContextOutcome | null;
        changes: string[];
      }
    | undefined,
  redact: Redact,
) {
  if (!found) return null;
  const { manifest, outcome, changes } = found;
  return {
    items: manifest.items.map((item) => ({
      documentId: item.documentId,
      title: redact(item.title),
      role: item.role,
      revision: item.revision,
      automatic: item.automatic ?? null,
      withheld:
        outcome?.withheld.find((w) => w.documentId === item.documentId)
          ?.reason ?? null,
    })),
    omitted: manifest.omitted.map(({ documentId, title, role, reason }) => ({
      documentId,
      title: redact(title),
      role,
      reason,
    })),
    unmatched: manifest.unmatched ?? 0,
    /** Null until the worker has checked the documents. */
    checked: outcome !== null,
    sentCount: outcome?.sent.length ?? 0,
    changes: changes.map((change) => redact(change)),
  };
}

export function browserApproval(approval: ApprovalRecord, redact: Redact) {
  return {
    id: approval.id,
    runId: approval.runId,
    kind: approval.kind,
    summary: redact(approval.summary),
    actionHash: approval.actionHash,
    preview: approval.preview,
    riskTier: approval.riskTier,
    state: approval.state,
    requestedAt: approval.requestedAt,
    expiresAt: approval.expiresAt,
  };
}
