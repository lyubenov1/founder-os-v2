import type { ProviderError } from "./errors.js";

/**
 * Native Codex error codes mapped to normalized codes. Sources: the
 * `CodexErrorInfo` enum in the codex-cli 0.174.0 generated schema, and the plan
 * route error codes in the recovery table. Whether App Server forwards
 * each plan route code unchanged is unverified.
 */
type Classification = {
  code: CodexFailureCode | "unknown";
  retryable: boolean;
};

const codexErrorCodes: Record<string, Classification> = {
  // App Server CodexErrorInfo
  unauthorized: { code: "auth_required", retryable: false },
  usageLimitExceeded: { code: "usage_limit", retryable: false },
  apiKeySpendLimitExceeded: { code: "usage_limit", retryable: false },
  projectSpendLimitExceeded: { code: "usage_limit", retryable: false },
  organizationSpendLimitExceeded: { code: "usage_limit", retryable: false },
  sessionBudgetExceeded: { code: "usage_limit", retryable: false },
  rateLimitExceeded: { code: "rate_limited", retryable: true },
  serverOverloaded: { code: "temporarily_unavailable", retryable: true },
  flexUnavailable: { code: "temporarily_unavailable", retryable: true },
  policyCapacityUnavailable: {
    code: "temporarily_unavailable",
    retryable: true,
  },
  httpConnectionFailed: { code: "temporarily_unavailable", retryable: true },
  responseStreamConnectionFailed: {
    code: "temporarily_unavailable",
    retryable: true,
  },
  // The upstream model stream dropped; App Server itself stays up and retries
  // (observed live). Not a process exit.
  responseStreamDisconnected: {
    code: "temporarily_unavailable",
    retryable: true,
  },
  responseTooManyFailedAttempts: {
    code: "temporarily_unavailable",
    retryable: false,
  },
  contextWindowExceeded: { code: "context_window_exceeded", retryable: false },
  modelNotFound: { code: "model_not_found", retryable: false },
  badRequest: { code: "invalid_request", retryable: false },
  cyberPolicy: { code: "policy_blocked", retryable: false },
  bioPolicy: { code: "policy_blocked", retryable: false },
  misalignmentPolicyViolation: { code: "policy_blocked", retryable: false },
  inferenceHookDenied: { code: "policy_blocked", retryable: false },
  internalServerError: { code: "internal", retryable: true },
  sandboxError: { code: "internal", retryable: false },
  other: { code: "unknown", retryable: false },
  // Sign in with ChatGPT plan route
  subscription_sharing_user_not_eligible: {
    code: "not_eligible",
    retryable: false,
  },
  subscription_sharing_usage_limit_exceeded: {
    code: "usage_limit",
    retryable: false,
  },
  subscription_sharing_usage_unavailable: {
    code: "temporarily_unavailable",
    retryable: true,
  },
};

/** The normalized codes `classifyCodexError` can return for a known native code. */
export type CodexFailureCode =
  | "auth_required"
  | "not_eligible"
  | "usage_limit"
  | "rate_limited"
  | "temporarily_unavailable"
  | "context_window_exceeded"
  | "model_not_found"
  | "invalid_request"
  | "policy_blocked"
  | "internal";

/**
 * The owner's text for a failure Codex reported, one sentence per code. Each
 * holds for every native code mapped to it, retryable or not, and names a
 * step the owner can take. Never Codex's own text.
 */
export const codexFailureSentences: Record<CodexFailureCode, string> = {
  auth_required:
    "Codex reported that its sign-in is missing, expired or rejected. Sign in again before you send the message again.",
  not_eligible:
    "Codex reported that this account or workspace cannot use this billing route. Use another account or billing route.",
  usage_limit:
    "Codex reported that a usage or spend limit of this account is reached. Check the account's limits with the provider.",
  rate_limited:
    "Codex reported too many requests in a short time. Wait before you send the message again.",
  temporarily_unavailable:
    "Codex reported that the model service could not serve the request. If this repeats, check the provider's status.",
  context_window_exceeded:
    "Codex reported that the conversation and its context are too long for the model. Start a new conversation or choose fewer documents.",
  model_not_found:
    "Codex reported that the model is not available. Choose another model.",
  invalid_request:
    "Codex refused the request as malformed. Change the message or the model before you send it again.",
  policy_blocked:
    "Codex reported that a policy blocked this request. Change the message before you send it again.",
  internal:
    "Codex reported an error of its own or of its sandbox. If this repeats, run pnpm local:doctor and check the provider's status.",
};

/**
 * Native codes whose `httpStatusCode` 401 means the credential is missing or
 * rejected. Live runs observed a missing sign-in and a local sign-out arrive as
 * `responseStreamDisconnected` and `httpConnectionFailed` with 401, never as
 * `unauthorized`. `responseStreamConnectionFailed` carries the same field.
 */
const httpStatusCodes = new Set([
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
]);

/**
 * Read a native `codexErrorInfo` value: either a bare code string
 * (`"usageLimitExceeded"`) or a one-key object
 * (`{ "httpConnectionFailed": { "httpStatusCode": 401 } }`). Anything else
 * yields no code.
 */
export function readCodexErrorInfo(info: unknown): {
  nativeCode: string | null;
  httpStatusCode: number | null;
} {
  if (typeof info === "string") {
    return { nativeCode: info || null, httpStatusCode: null };
  }
  if (typeof info !== "object" || info === null || Array.isArray(info)) {
    return { nativeCode: null, httpStatusCode: null };
  }
  const keys = Object.keys(info);
  if (keys.length !== 1) return { nativeCode: null, httpStatusCode: null };
  const nativeCode = keys[0]!;
  const detail: unknown = (info as Record<string, unknown>)[nativeCode];
  const status =
    typeof detail === "object" && detail !== null && "httpStatusCode" in detail
      ? detail.httpStatusCode
      : null;
  return {
    nativeCode,
    httpStatusCode: Number.isInteger(status) ? (status as number) : null,
  };
}

/**
 * Normalize a native Codex error. Takes the native code (see
 * `readCodexErrorInfo`), its HTTP status when the native error carries one,
 * and a message the caller already sanitized. Unknown codes become `unknown`
 * and keep the code for diagnostics.
 *
 * Whether the error ends the turn is a separate signal: an App Server `error`
 * notification with `willRetry: true` is not terminal, whatever its code.
 */
export function classifyCodexError(input: {
  nativeCode: string | null;
  httpStatusCode?: number | null;
  message: string;
  retryAfter?: string | null;
}): ProviderError & { code: Classification["code"] } {
  const nativeCode = input.nativeCode?.slice(0, 100) || null;
  const known =
    nativeCode !== null && Object.hasOwn(codexErrorCodes, nativeCode)
      ? codexErrorCodes[nativeCode]
      : undefined;
  const unauthorized =
    nativeCode !== null &&
    httpStatusCodes.has(nativeCode) &&
    input.httpStatusCode === 401;
  const classification: Classification | undefined = unauthorized
    ? { code: "auth_required", retryable: false }
    : known;
  return {
    code: classification?.code ?? "unknown",
    retryable: classification?.retryable ?? false,
    message: input.message.slice(0, 2_000) || "Provider error",
    providerCode: nativeCode,
    retryAfter: input.retryAfter ?? null,
  };
}
