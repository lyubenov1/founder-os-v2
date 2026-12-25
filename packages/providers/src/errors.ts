import { z } from "zod";
import { shortTextSchema, timestampSchema } from "./primitives.js";

/**
 * Normalized provider failure classes. Disconnects,
 * exhausted quota and uncertain side effects stay distinct from clean failure.
 */
export const providerErrorCodeSchema = z.enum([
  /** Sign-in is missing, expired or rejected. */
  "auth_required",
  /** Signed in, but plan usage has not been granted to this app. */
  "plan_consent_required",
  /** The account or workspace cannot use this billing route. */
  "not_eligible",
  /** Plan usage, credits or spend limit exhausted. */
  "usage_limit",
  /** Short-term rate limit; retry later. */
  "rate_limited",
  /** Provider or plan usage temporarily unavailable. */
  "temporarily_unavailable",
  "context_window_exceeded",
  "model_not_found",
  /** The provider refused the request as malformed. */
  "invalid_request",
  /** A payload crossing the provider boundary failed validation. */
  "invalid_payload",
  /** The installed runtime speaks a protocol version this adapter does not. */
  "protocol_unsupported",
  /** The provider process exited or the connection dropped. */
  "process_exited",
  /** Provider policy blocked the request. */
  "policy_blocked",
  "internal",
  "unknown",
]);
export type ProviderErrorCode = z.infer<typeof providerErrorCodeSchema>;

export const providerErrorSchema = z.strictObject({
  code: providerErrorCodeSchema,
  /** Sanitized message. Never contains credentials, private paths or raw payloads. */
  message: shortTextSchema,
  retryable: z.boolean(),
  /** Native error code, kept for diagnostics, or null when none. */
  providerCode: z.string().min(1).max(100).nullable(),
  /** When retrying may succeed, if the provider reported it. */
  retryAfter: timestampSchema.nullable(),
});
export type ProviderError = z.infer<typeof providerErrorSchema>;
