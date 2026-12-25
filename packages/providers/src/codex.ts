import { z } from "zod";
import type { tokenUsageSchema } from "./billing.js";
import type { CapabilityName, ProviderDeclaration } from "./capabilities.js";
import type { approvalKindSchema } from "./events.js";
import { firstUnsupported } from "./provider.js";
import type {
  AgentRequest,
  ApprovalDecision,
  Unsupported,
} from "./provider.js";

/**
 * Contract rules at the Codex App Server boundary, from live runs on
 * codex-cli 0.174.0. The App Server adapter maps native messages with
 * these; it does not redefine them.
 */

type ApprovalKind = z.infer<typeof approvalKindSchema>;
type TokenUsage = z.infer<typeof tokenUsageSchema>;

/** Native server-request methods, by normalized approval kind. */
const approvalMethods: Record<string, ApprovalKind> = {
  "item/commandExecution/requestApproval": "command",
  "item/fileChange/requestApproval": "file_change",
  "item/permissions/requestApproval": "permissions",
  "item/tool/requestUserInput": "user_input",
};

export function codexApprovalKind(method: string): ApprovalKind {
  return Object.hasOwn(approvalMethods, method)
    ? approvalMethods[method]!
    : "other";
}

/**
 * Which approval kinds have a verified accept and decline path.
 *
 * - `command` and `file_change`: accepted and declined live.
 * - `permissions`: not triggered live. Routing it needs `experimentalApi`, and
 *   the empty-grant denial is schema-valid but unexercised.
 * - `user_input`: not exercised.
 * - `other`: no mapping.
 */
export const codexApprovalKindStatus = {
  command: "supported",
  file_change: "supported",
  permissions: "unverified",
  user_input: "unverified",
  other: "unsupported",
} as const satisfies Record<
  ApprovalKind,
  "supported" | "unverified" | "unsupported"
>;

export type CodexApprovalResponse =
  | { status: "ok"; result: { decision: "accept" | "decline" } }
  | {
      status: "unsupported";
      kind: ApprovalKind;
      reason: "unverified" | "unsupported";
    };

/**
 * The native JSON-RPC result for an owner decision. Only `accept` and
 * `decline` are ever sent: `acceptForSession`, policy amendments and `cancel`
 * widen the approval or were not exercised. `decline` works
 * even when the request's `availableDecisions` omits it (observed live), so that list
 * is not consulted.
 *
 * For a kind without a verified path the result is `unsupported`. The adapter
 * must not guess a response shape; it fails closed with
 * `codexFailClosedApproval("approval_kind_unsupported")`.
 */
export function codexApprovalResponse(
  kind: ApprovalKind,
  decision: ApprovalDecision["decision"],
): CodexApprovalResponse {
  const status = codexApprovalKindStatus[kind];
  if (status !== "supported")
    return { status: "unsupported", kind, reason: status };
  return {
    status: "ok",
    result: { decision: decision === "approve_once" ? "accept" : "decline" },
  };
}

/** A native JSON-RPC request ID. Integers outside the safe range arrive as `bigint`. */
type CodexRequestId = string | number | bigint;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
/** `idSchema` allows 128 characters; two go to the prefix. */
const MAX_ENCODED_BODY = 126;
const safeString = /^[A-Za-z0-9._:-]{1,126}$/;
const utf8 = new TextEncoder();
// `ignoreBOM: true` keeps a leading U+FEFF as part of the ID instead of
// consuming it as a byte-order mark.
const utf8Strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** A lone UTF-16 surrogate, which UTF-8 encoding would replace with U+FFFD. */
const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const BASE64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Unpadded base64url, without Node's `Buffer`, so browsers can load the package. */
function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n =
      (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
    for (let c = 0; c < chars; c++) out += BASE64URL[(n >> (18 - 6 * c)) & 63];
  }
  return out;
}

/** Inverse of `toBase64Url`. Null for a length no encoding produces. */
function fromBase64Url(text: string): Uint8Array | null {
  if (text.length % 4 === 1) return null;
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const chunk = text.slice(i, i + 4);
    let n = 0;
    for (let c = 0; c < 4; c++) {
      const value = c < chunk.length ? BASE64URL.indexOf(chunk[c]!) : 0;
      if (value < 0) return null;
      n = (n << 6) | value;
    }
    const count = chunk.length - 1;
    for (let b = 0; b < count; b++) bytes.push((n >> (16 - 8 * b)) & 255);
  }
  return Uint8Array.from(bytes);
}

/**
 * Encode a native request ID as `providerRequestId`, keeping its JSON type so
 * the reply goes to exactly that ID. App Server silently ignores a reply to a
 * wrong ID (observed live), so a type or precision change would leave the request
 * pending.
 *
 * The codex-cli 0.174.0 schema admits a string or a signed int64.
 *
 * - Integer: `n:<decimal>`. A `number` must be a safe integer. Larger values
 *   must reach this function as `bigint`: the transport parses the raw ID
 *   without going through a lossy `number`, and passes `bigint` only for
 *   integers outside the safe range.
 * - String of 1–126 ID-safe characters: `s:<string>`.
 * - Any other string, including the empty string: `b:<base64url of UTF-8>`,
 *   up to 94 bytes.
 *
 * Returns null for anything else: a non-integer, an integer outside int64, an
 * unsafe `number`, ill-formed UTF-16 (a lone surrogate), a string over 94
 * UTF-8 bytes that is not ID-safe, or any ID whose encoding would not decode
 * back to exactly the same value. Such a
 * request cannot be bound, and the adapter fails closed with
 * `codexFailClosedApproval("request_id_unrepresentable")`.
 */
export function encodeCodexRequestId(id: unknown): string | null {
  const encoded = encodeRequestId(id);
  // Accept only an encoding that decodes back to exactly this ID, so any
  // codec gap fails closed instead of producing an unbindable request.
  return encoded !== null && sameRequestId(decodeRequestId(encoded), id)
    ? encoded
    : null;
}

/** Same ID: integers compare by value whether `number` or `bigint`. */
function sameRequestId(decoded: CodexRequestId | null, id: unknown): boolean {
  if (decoded === null) return false;
  if (typeof decoded === "string" || typeof id === "string") {
    return decoded === id;
  }
  return (
    (typeof id === "number" || typeof id === "bigint") &&
    BigInt(decoded) === BigInt(id)
  );
}

function encodeRequestId(id: unknown): string | null {
  if (typeof id === "number") {
    return Number.isSafeInteger(id) ? `n:${id}` : null;
  }
  if (typeof id === "bigint") {
    if (id < INT64_MIN || id > INT64_MAX) return null;
    // A safe value has one encoding whichever type carried it.
    return `n:${id}`;
  }
  if (typeof id !== "string") return null;
  if (safeString.test(id)) return `s:${id}`;
  // Ill-formed UTF-16 cannot be encoded as UTF-8 without loss.
  if (loneSurrogate.test(id)) return null;
  const body = toBase64Url(utf8.encode(id));
  return body.length <= MAX_ENCODED_BODY ? `b:${body}` : null;
}

/** The ID an encoding stands for. Integers outside the safe range come back as `bigint`. */
function decodeRequestId(encoded: string): CodexRequestId | null {
  if (/^n:(0|-?[1-9][0-9]{0,18})$/.test(encoded)) {
    const id = BigInt(encoded.slice(2));
    if (id < INT64_MIN || id > INT64_MAX) return null;
    const asNumber = Number(id);
    return Number.isSafeInteger(asNumber) ? asNumber : id;
  }
  if (encoded.startsWith("s:")) {
    const id = encoded.slice(2);
    return safeString.test(id) ? id : null;
  }
  if (/^b:[A-Za-z0-9_-]{0,126}$/.test(encoded)) {
    const bytes = fromBase64Url(encoded.slice(2));
    if (!bytes) return null;
    try {
      return utf8Strict.decode(bytes);
    } catch {
      return null;
    }
  }
  return null;
}

export type CodexFailClosedReason =
  "request_id_unrepresentable" | "approval_kind_unsupported";

/**
 * What the adapter does with an approval request it cannot bind or answer: an
 * ID `encodeCodexRequestId` refuses, or a kind without a verified reply.
 *
 * It sends no reply to the native request, emits no `approval.requested`
 * (nothing could be approved), emits the warning, and sends `turn/interrupt`
 * (verified live). When the turn reports `interrupted`, the run ends with
 * `run.failed` carrying this error rather than `run.interrupted`, because the
 * owner did not cancel. Side effects are `possible` when a tool item had
 * started, otherwise `none`. If the interrupt cannot be delivered, the
 * adapter stops the App Server process and the run ends as `process_exited`
 * with side effects `unknown`.
 */
export function codexFailClosedApproval(reason: CodexFailClosedReason): {
  warning: { code: string; message: string };
  error: {
    code: "invalid_payload" | "policy_blocked";
    message: string;
    retryable: false;
    providerCode: null;
    retryAfter: null;
  };
} {
  const unrepresentable = reason === "request_id_unrepresentable";
  const message = unrepresentable
    ? "Codex sent an approval request whose ID FounderOS cannot bind, so the turn was stopped without approving anything."
    : "Codex asked for a kind of approval FounderOS cannot answer safely, so the turn was stopped without approving anything.";
  return {
    warning: { code: `approval_${reason}`, message },
    error: {
      code: unrepresentable ? "invalid_payload" : "policy_blocked",
      message,
      retryable: false,
      providerCode: null,
      retryAfter: null,
    },
  };
}

/**
 * One native token breakdown, as `thread/tokenUsage/updated` reports it under
 * `last` (the turn) and `total` (the thread). `cachedInputTokens` is a subset
 * of `inputTokens`, and `totalTokens` is input plus output. Native
 * `cacheWriteInputTokens` has no contract field yet and is dropped.
 */
const codexTokenBreakdownSchema = z.object({
  inputTokens: z.int().nonnegative(),
  cachedInputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  reasoningOutputTokens: z.int().nonnegative(),
  totalTokens: z.int().nonnegative(),
});

/** Normalized turn usage from a native `last` breakdown. Anything malformed or missing is unknown, never zero. */
export function codexTokenUsage(breakdown: unknown): TokenUsage {
  const parsed = codexTokenBreakdownSchema.safeParse(breakdown);
  if (!parsed.success) return { status: "unknown" };
  const {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  } = parsed.data;
  return {
    status: "reported",
    scope: "turn",
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

/**
 * Capabilities a Codex request depends on. Every run can be cancelled, and with
 * `approvalPolicy: "on-request"` any turn may ask for approval. A request with
 * tools of its own also needs `tools`, which `checkCodexRequest` refuses.
 */
export function codexRequestCapabilities(
  request: Pick<AgentRequest, "providerSessionId" | "tools">,
): CapabilityName[] {
  const needed: CapabilityName[] = [
    "nativeThreads",
    "streaming",
    "interrupt",
    "approvals",
  ];
  if (request.providerSessionId !== undefined) needed.push("resume");
  if (request.tools.length > 0) needed.push("tools");
  return needed;
}

/**
 * Whether a Codex request may start: the first unusable capability it needs,
 * or null when it may. A request that carries tools never starts: only Codex's
 * built-in tools are supported, and nothing passes others to it.
 */
export function checkCodexRequest(
  declaration: ProviderDeclaration,
  request: Pick<AgentRequest, "providerSessionId" | "tools">,
): Unsupported | null {
  const unsupported = firstUnsupported(
    declaration,
    codexRequestCapabilities(request),
  );
  if (unsupported) return unsupported;
  if (request.tools.length > 0) {
    return {
      status: "unsupported",
      capability: "tools",
      reason: "unverified",
      detail: "Codex can use only its built-in tools.",
    };
  }
  return null;
}
