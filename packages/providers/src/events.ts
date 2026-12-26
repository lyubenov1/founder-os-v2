import { z } from "zod";
import { usageSchema } from "./billing.js";
import { providerErrorSchema } from "./errors.js";
import {
  CONTRACT_VERSION,
  contractVersionSchema,
  idSchema,
  providerIdSchema,
  sha256Schema,
  shortTextSchema,
  timestampSchema,
} from "./primitives.js";

/** Largest text a single delta may carry, in UTF-8 bytes. */
export const MAX_DELTA_BYTES = 64 * 1024;
/** Largest final message text kept inline, in UTF-8 bytes. */
export const MAX_MESSAGE_BYTES = 256 * 1024;

const utf8 = new TextEncoder();

/**
 * Text capped in UTF-8 bytes. Zod's `.max()` counts UTF-16 code units, which
 * undercounts non-ASCII text, so it only serves as a cheap first bound: a
 * string's UTF-8 length is never smaller than its UTF-16 length.
 */
function utf8Text(maxBytes: number, minLength: number) {
  return z
    .string()
    .min(minLength)
    .max(maxBytes)
    .refine((text) => utf8.encode(text).byteLength <= maxBytes, {
      message: `Text exceeds ${maxBytes} UTF-8 bytes`,
      abort: true,
    });
}

const envelope = {
  contractVersion: contractVersionSchema,
  runId: idSchema,
  providerSessionId: idSchema.optional(),
  providerTurnId: idSchema.optional(),
  /** Native event or item ID, kept as a minimal diagnostic reference. */
  providerEventId: idSchema.optional(),
  timestamp: timestampSchema,
};

function event<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.strictObject({ ...envelope, type: z.literal(type), payload });
}

export const toolKindSchema = z.enum([
  "command",
  "file_change",
  "mcp",
  "function",
  "web",
  "other",
]);

export const approvalKindSchema = z.enum([
  "command",
  "file_change",
  "permissions",
  "user_input",
  "other",
]);

/**
 * How a run ended without completing. The run supervisor maps
 * `cancel_requested` to the `cancelled` run state and the rest to
 * `interrupted`.
 */
export const interruptCauseSchema = z.enum([
  "cancel_requested",
  "provider_disconnected",
  "process_exited",
  "timeout",
]);

/** Whether side effects may have happened before the run stopped. */
export const sideEffectsSchema = z.enum(["none", "possible", "unknown"]);

export const sessionStartedEventSchema = event(
  "session.started",
  z.strictObject({
    providerId: providerIdSchema,
    resumed: z.boolean(),
    modelId: z.string().min(1).max(100).nullable(),
  }),
);

export const messageDeltaEventSchema = event(
  "message.delta",
  z.strictObject({
    messageId: idSchema,
    text: utf8Text(MAX_DELTA_BYTES, 1),
  }),
);

export const messageCompletedEventSchema = event(
  "message.completed",
  z.strictObject({
    messageId: idSchema,
    text: utf8Text(MAX_MESSAGE_BYTES, 0),
  }),
);

export const toolRequestedEventSchema = event(
  "tool.requested",
  z.strictObject({
    toolCallId: idSchema,
    toolName: z.string().min(1).max(100),
    kind: toolKindSchema,
    summary: shortTextSchema,
  }),
);

export const toolStartedEventSchema = event(
  "tool.started",
  z.strictObject({ toolCallId: idSchema }),
);

export const toolCompletedEventSchema = event(
  "tool.completed",
  z.strictObject({
    toolCallId: idSchema,
    summary: shortTextSchema.nullable(),
    artifactId: idSchema.nullable(),
  }),
);

export const toolFailedEventSchema = event(
  "tool.failed",
  z.strictObject({ toolCallId: idSchema, error: providerErrorSchema }),
);

const count = z.int().nonnegative();
// A path or command is limited before look-alike letters are marked, so the
// marks may make the shown text longer; the whole preview stays bounded.
const path = z.string().min(1).max(32_000);

/**
 * Why a file change cannot be shown completely. Such a change can only be
 * denied, though its excerpt may still be shown.
 */
export const incompleteFileReasonSchema = z.enum([
  /** The text is longer than its excerpt. */
  "cut",
  /** No content: an empty file and missing content look the same. */
  "empty",
  "binary",
  /** A change of file mode, which the preview does not name. */
  "mode",
  /** The provider sent a field the preview does not show. */
  "unknown_field",
  /** A move, with or without new content: whether it replaces an existing file is not known. */
  "move",
]);
export type IncompleteFileReason = z.infer<typeof incompleteFileReasonSchema>;

/**
 * What the owner sees before deciding an approval. The producer redacts every
 * string. A preview that does not fit is null, never silently cut; only
 * excerpts may be shortened, which `truncated` and the file's `incomplete`
 * mark. Previews stored before `incomplete` existed lack it.
 */
export const approvalPreviewSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("command"),
    command: z.string().min(1).max(32_000),
    cwd: path,
  }),
  z.strictObject({
    kind: z.literal("file_change"),
    files: z
      .array(
        z.strictObject({
          path,
          change: z.enum(["add", "update", "delete", "move"]),
          movePath: path.nullable(),
          addedLines: count,
          removedLines: count,
          excerpt: z.string().max(2_000).nullable(),
          incomplete: incompleteFileReasonSchema.nullable().optional(),
        }),
      )
      .min(1)
      .max(50),
    truncated: z.boolean(),
  }),
]);
export type ApprovalPreview = z.infer<typeof approvalPreviewSchema>;

export const approvalRequestedEventSchema = event(
  "approval.requested",
  z.strictObject({
    /** FounderOS approval record ID. */
    approvalId: idSchema,
    /** Native server-request ID the response must be routed to. */
    providerRequestId: idSchema,
    kind: approvalKindSchema,
    summary: shortTextSchema,
    /** SHA-256 of the canonical action payload; the decision must match it. */
    actionHash: sha256Schema,
    expiresAt: timestampSchema.nullable(),
    preview: approvalPreviewSchema.nullable().default(null),
  }),
);

export const approvalResolvedEventSchema = event(
  "approval.resolved",
  z.strictObject({
    approvalId: idSchema,
    outcome: z.enum(["approved", "denied", "expired", "revoked"]),
    resolvedBy: z.enum(["owner", "policy", "provider"]),
  }),
);

export const usageUpdatedEventSchema = event(
  "usage.updated",
  z.strictObject({ usage: usageSchema }),
);

export const artifactCreatedEventSchema = event(
  "artifact.created",
  z.strictObject({
    artifactId: idSchema,
    mediaType: z.string().min(1).max(100),
    byteLength: z.int().nonnegative(),
    sha256: sha256Schema,
  }),
);

export const warningEventSchema = event(
  "warning",
  z.strictObject({
    code: z.string().min(1).max(100),
    message: shortTextSchema,
  }),
);

export const runCompletedEventSchema = event(
  "run.completed",
  z.strictObject({ usage: usageSchema }),
);

export const runFailedEventSchema = event(
  "run.failed",
  z.strictObject({
    error: providerErrorSchema,
    sideEffects: sideEffectsSchema,
    usage: usageSchema,
  }),
);

export const runInterruptedEventSchema = event(
  "run.interrupted",
  z.strictObject({
    cause: interruptCauseSchema,
    sideEffects: sideEffectsSchema,
    usage: usageSchema,
  }),
);

export const agentEventSchema = z.discriminatedUnion("type", [
  sessionStartedEventSchema,
  messageDeltaEventSchema,
  messageCompletedEventSchema,
  toolRequestedEventSchema,
  toolStartedEventSchema,
  toolCompletedEventSchema,
  toolFailedEventSchema,
  approvalRequestedEventSchema,
  approvalResolvedEventSchema,
  usageUpdatedEventSchema,
  artifactCreatedEventSchema,
  warningEventSchema,
  runCompletedEventSchema,
  runFailedEventSchema,
  runInterruptedEventSchema,
]);
export type AgentEvent = z.infer<typeof agentEventSchema>;
export type AgentEventType = AgentEvent["type"];
export type AgentEventOf<T extends AgentEventType> = Extract<
  AgentEvent,
  { type: T }
>;
export type ApprovalRequestedEvent = AgentEventOf<"approval.requested">;

export const terminalEventTypes = [
  "run.completed",
  "run.failed",
  "run.interrupted",
] as const satisfies readonly AgentEventType[];
export type TerminalEvent = AgentEventOf<(typeof terminalEventTypes)[number]>;

export function isTerminalEvent(event: AgentEvent): event is TerminalEvent {
  return (terminalEventTypes as readonly string[]).includes(event.type);
}

/** A validation problem, by location only. Input values are never echoed. */
export type PayloadIssue = { path: string; code: string };

export type ParseEventResult =
  | { ok: true; event: AgentEvent }
  | {
      ok: false;
      error: {
        code: "invalid_payload" | "contract_version_unsupported";
        issues: PayloadIssue[];
      };
    };

const MAX_REPORTED_ISSUES = 20;

/**
 * Validate an untrusted event. Failures report paths and issue codes only, so a
 * rejected payload cannot leak its content into logs or the UI.
 */
export function parseAgentEvent(raw: unknown): ParseEventResult {
  if (
    typeof raw === "object" &&
    raw !== null &&
    "contractVersion" in raw &&
    raw.contractVersion !== CONTRACT_VERSION
  ) {
    return {
      ok: false,
      error: {
        code: "contract_version_unsupported",
        issues: [{ path: "contractVersion", code: "invalid_value" }],
      },
    };
  }
  const result = agentEventSchema.safeParse(raw);
  if (result.success) return { ok: true, event: result.data };
  return {
    ok: false,
    error: {
      code: "invalid_payload",
      issues: result.error.issues
        .slice(0, MAX_REPORTED_ISSUES)
        .map((issue) => ({
          path: issue.path.map(String).join("."),
          code: issue.code,
        })),
    },
  };
}

/**
 * Incremental form of `checkRunEventStream`, for a supervisor that checks each
 * event as it is appended and a reader that checks a stored stream on replay.
 * `push` returns the problems the event adds; `finish` returns the problems
 * of the stream as a whole once no more events will follow.
 */
export type RunEventStreamChecker = {
  push(event: AgentEvent): string[];
  /** Number of events pushed so far. */
  readonly count: number;
  /** Approval IDs requested and not yet resolved. */
  readonly pendingApprovals: ReadonlySet<string>;
  /** Whether a terminal event has been pushed. */
  readonly terminated: boolean;
  finish(): string[];
};

export function createRunEventStreamChecker(): RunEventStreamChecker {
  let runId: string | undefined;
  let sessionId: string | undefined;
  let turnId: string | undefined;
  let count = 0;
  let last: AgentEvent | undefined;
  let terminalIndex: number | undefined;
  const completedMessages = new Set<string>();
  const requestedTools = new Set<string>();
  const pendingApprovals = new Set<string>();
  const resolvedApprovals = new Set<string>();

  return {
    get count() {
      return count;
    },
    get pendingApprovals() {
      return pendingApprovals;
    },
    get terminated() {
      return terminalIndex !== undefined;
    },
    push(event) {
      const problems: string[] = [];
      const index = count;
      const at = `event ${index} (${event.type})`;
      if (index === 0) {
        runId = event.runId;
        sessionId = event.providerSessionId;
        turnId = event.providerTurnId;
      }
      if (last && isTerminalEvent(last)) {
        // Only now is the previous terminal event known not to be last.
        problems.push(
          `event ${index - 1} (${last.type}): terminal event is not last`,
        );
      }
      if (event.runId !== runId) problems.push(`${at}: run ID changed`);
      if (event.providerSessionId !== undefined) {
        if (sessionId !== undefined && event.providerSessionId !== sessionId) {
          problems.push(`${at}: provider session ID changed`);
        }
        sessionId ??= event.providerSessionId;
      }
      if (event.providerTurnId !== undefined) {
        if (turnId !== undefined && event.providerTurnId !== turnId) {
          problems.push(`${at}: provider turn ID changed`);
        }
        turnId ??= event.providerTurnId;
      }

      switch (event.type) {
        case "message.delta":
          if (completedMessages.has(event.payload.messageId)) {
            problems.push(`${at}: delta after message completed`);
          }
          break;
        case "message.completed":
          if (completedMessages.has(event.payload.messageId)) {
            problems.push(`${at}: message completed twice`);
          }
          completedMessages.add(event.payload.messageId);
          break;
        case "tool.requested":
          requestedTools.add(event.payload.toolCallId);
          break;
        case "tool.started":
        case "tool.completed":
        case "tool.failed":
          if (!requestedTools.has(event.payload.toolCallId)) {
            problems.push(`${at}: tool call was not requested`);
          }
          break;
        case "approval.requested":
          if (
            pendingApprovals.has(event.payload.approvalId) ||
            resolvedApprovals.has(event.payload.approvalId)
          ) {
            problems.push(`${at}: approval requested twice`);
          }
          pendingApprovals.add(event.payload.approvalId);
          break;
        case "approval.resolved":
          if (resolvedApprovals.has(event.payload.approvalId)) {
            problems.push(`${at}: approval resolved twice`);
          } else if (!pendingApprovals.has(event.payload.approvalId)) {
            problems.push(`${at}: approval was not requested`);
          }
          pendingApprovals.delete(event.payload.approvalId);
          resolvedApprovals.add(event.payload.approvalId);
          break;
      }
      if (isTerminalEvent(event) && terminalIndex === undefined) {
        terminalIndex = index;
      }
      last = event;
      count += 1;
      return problems;
    },
    finish() {
      if (count === 0) return ["stream is empty"];
      return last && isTerminalEvent(last)
        ? []
        : ["stream has no terminal event"];
    },
  };
}

/**
 * Check the ordering rules of one run's event stream:
 * one run ID throughout; native session and turn IDs never change once set;
 * exactly one terminal event, and it is last; deltas precede their message's
 * completion; tool and approval events refer to earlier requests; each
 * approval ID is requested once and resolves at most once, so a replay cannot
 * reopen a resolved approval.
 */
export function checkRunEventStream(
  events: readonly AgentEvent[],
): { ok: true } | { ok: false; problems: string[] } {
  if (events.length === 0) return { ok: false, problems: ["stream is empty"] };
  const checker = createRunEventStreamChecker();
  const problems = events.flatMap((event) => checker.push(event));
  problems.push(...checker.finish());
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
