import { z } from "zod";
import { billingModeSchema, billingStateSchema } from "./billing.js";
import {
  contractVersionSchema,
  evidenceRefSchema,
  providerIdSchema,
  shortTextSchema,
  timestampSchema,
} from "./primitives.js";

/** Capability names. */
export const capabilityNames = [
  "streaming",
  "nativeThreads",
  "resume",
  "interrupt",
  "approvals",
  "tools",
  "mcp",
  "structuredOutput",
  "attachments",
  "tokenUsage",
] as const;
export const capabilityNameSchema = z.enum(capabilityNames);
export type CapabilityName = z.infer<typeof capabilityNameSchema>;

const evidenceListSchema = z.array(evidenceRefSchema).max(20);

/**
 * Capability status. A capability is a status with evidence, not a boolean, so an
 * unverified capability cannot be mistaken for a supported one.
 *
 * - `supported`: verified by at least one live check.
 * - `unverified`: documented or declared by the installed schema, but not yet
 *   exercised live. Not usable.
 * - `unsupported`: the provider or mode does not offer it.
 * - `blocked`: a decision or missing authorization prevents verifying or using it.
 */
export const capabilityStateSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("supported"),
    evidence: evidenceListSchema.refine(
      (refs) => refs.some((ref) => ref.kind === "live"),
      "A supported capability needs live evidence",
    ),
  }),
  z.strictObject({
    status: z.literal("unverified"),
    reason: shortTextSchema,
    evidence: evidenceListSchema,
  }),
  z.strictObject({
    status: z.literal("unsupported"),
    reason: shortTextSchema,
    evidence: evidenceListSchema,
  }),
  z.strictObject({
    status: z.literal("blocked"),
    reason: shortTextSchema,
    evidence: evidenceListSchema,
  }),
]);
export type CapabilityState = z.infer<typeof capabilityStateSchema>;

export const capabilitySetSchema = z.strictObject(
  Object.fromEntries(
    capabilityNames.map((name) => [name, capabilityStateSchema]),
  ) as Record<CapabilityName, typeof capabilityStateSchema>,
);
export type CapabilitySet = z.infer<typeof capabilitySetSchema>;

export const providerAvailabilitySchema = z.discriminatedUnion("status", [
  /** Adapter exists; whether it works depends on health and configuration. */
  z.strictObject({ status: z.literal("available") }),
  /** Adapter exists but the owner has not configured it. */
  z.strictObject({
    status: z.literal("not_configured"),
    reason: shortTextSchema,
  }),
  /** This provider is not supported yet. */
  z.strictObject({
    status: z.literal("deferred"),
    reason: shortTextSchema,
  }),
  /** Required evidence or authorization is missing. */
  z.strictObject({ status: z.literal("blocked"), reason: shortTextSchema }),
]);

/**
 * What FounderOS knows about a provider from recorded evidence. Runtime health
 * and configuration are reported separately by `ProviderHealth`.
 */
export const providerDeclarationSchema = z.strictObject({
  contractVersion: contractVersionSchema,
  providerId: providerIdSchema,
  displayName: z.string().min(1).max(80),
  availability: providerAvailabilitySchema,
  /** Runtime the evidence was collected on, or null when none was exercised. */
  runtime: z
    .strictObject({
      name: z.string().min(1).max(80),
      version: z.string().min(1).max(40),
    })
    .nullable(),
  /** Billing modes this provider could be configured for. None is enabled by default. */
  billingModes: z.array(billingModeSchema).max(4),
  capabilities: capabilitySetSchema,
  /** Day of the last live verification, or null when nothing was verified live. */
  lastVerifiedAt: z.iso.date().nullable(),
});
export type ProviderDeclaration = z.infer<typeof providerDeclarationSchema>;

export const providerHealthSchema = z.strictObject({
  contractVersion: contractVersionSchema,
  providerId: providerIdSchema,
  status: z.enum([
    "healthy",
    "degraded",
    "unavailable",
    "not_configured",
    "unknown",
  ]),
  checkedAt: timestampSchema,
  runtimeVersion: z.string().min(1).max(40).nullable(),
  /** Sign-in state only; never credential values or account identifiers. */
  auth: z.strictObject({
    status: z.enum(["signed_in", "signed_out", "not_applicable", "unknown"]),
    method: z.enum(["chatgpt", "api_key", "local", "manual"]).nullable(),
  }),
  billing: billingStateSchema,
  message: shortTextSchema.nullable(),
});
export type ProviderHealth = z.infer<typeof providerHealthSchema>;

export type CapabilityCheck =
  | { status: "usable"; capability: CapabilityName }
  | {
      status: "unusable";
      capability: CapabilityName;
      reason:
        | Exclude<CapabilityState["status"], "supported">
        | "provider_unavailable";
      detail: string;
    };

/**
 * Whether a capability may be used now. Only a live-verified capability of an
 * available provider is usable; everything else returns a typed reason.
 */
export function checkCapability(
  declaration: ProviderDeclaration,
  capability: CapabilityName,
): CapabilityCheck {
  if (declaration.availability.status !== "available") {
    return {
      status: "unusable",
      capability,
      reason: "provider_unavailable",
      detail: declaration.availability.reason,
    };
  }
  const state = declaration.capabilities[capability];
  if (state.status === "supported") return { status: "usable", capability };
  return {
    status: "unusable",
    capability,
    reason: state.status,
    detail: state.reason,
  };
}
