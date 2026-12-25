import { z } from "zod";
import type { ProviderError } from "./errors.js";
import { timestampSchema } from "./primitives.js";

/** Nothing is billed in a mode the owner has not configured explicitly. */
export const billingModeSchema = z.enum(["plan", "api", "local", "manual"]);
export type BillingMode = z.infer<typeof billingModeSchema>;

export const billingStatusSchema = z.enum([
  "not_configured",
  "active",
  "sign_in_required",
  "consent_required",
  "not_eligible",
  "usage_limited",
  "temporarily_unavailable",
  "unknown",
]);
export type BillingStatus = z.infer<typeof billingStatusSchema>;

/**
 * Billing state shown in settings and health. Missing reset or usage data stays
 * null; a reset timestamp never implies that access is restored.
 */
export const billingStateSchema = z.strictObject({
  mode: billingModeSchema.nullable(),
  status: billingStatusSchema,
  /** Confirmed reset time, if the provider reported one. */
  resetsAt: timestampSchema.nullable(),
  /** Official page where the owner can see usage, if one exists. */
  usageSettingsUrl: z.url({ protocol: /^https$/ }).nullable(),
});

/** Codex plan usage page, as documented by the provider. */
export const CHATGPT_USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage";

/**
 * Billing state after a provider error, following the recovery table.
 * Errors that say nothing about billing return null and leave the state as is.
 */
export function billingStatusAfterError(
  error: ProviderError,
): BillingStatus | null {
  switch (error.code) {
    case "auth_required":
      return "sign_in_required";
    case "plan_consent_required":
      return "consent_required";
    case "not_eligible":
      return "not_eligible";
    case "usage_limit":
      return "usage_limited";
    case "temporarily_unavailable":
      return "temporarily_unavailable";
    default:
      return null;
  }
}

/**
 * Token usage. `unknown` is a first-class value: an absent report is never
 * zero. Unknown usage or cost stays unknown.
 */
export const tokenUsageSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("unknown") }),
  z.strictObject({
    status: z.literal("reported"),
    /** Whether the numbers cover the turn or the whole native thread. */
    scope: z.enum(["turn", "thread"]),
    inputTokens: z.int().nonnegative(),
    cachedInputTokens: z.int().nonnegative(),
    outputTokens: z.int().nonnegative(),
    reasoningOutputTokens: z.int().nonnegative(),
    totalTokens: z.int().nonnegative(),
  }),
]);

export const costSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("unknown") }),
  z.strictObject({
    status: z.literal("reported"),
    amountUsd: z.number().nonnegative(),
    source: z.enum(["provider", "estimate"]),
  }),
]);

export const usageSchema = z.strictObject({
  tokens: tokenUsageSchema,
  cost: costSchema,
});
export type Usage = z.infer<typeof usageSchema>;

export const UNKNOWN_USAGE: Usage = Object.freeze({
  tokens: Object.freeze({ status: "unknown" as const }),
  cost: Object.freeze({ status: "unknown" as const }),
});
