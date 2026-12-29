import { z } from "zod";
import { billingModeSchema } from "./billing.js";
import type {
  CapabilityCheck,
  CapabilityName,
  ProviderDeclaration,
  ProviderHealth,
} from "./capabilities.js";
import { checkCapability } from "./capabilities.js";
import type { ProviderError } from "./errors.js";
import type { AgentEvent, ApprovalRequestedEvent } from "./events.js";
import {
  contractVersionSchema,
  idSchema,
  sha256Schema,
  timestampSchema,
  type ProviderId,
  type RunIdentity,
} from "./primitives.js";

export const executionLimitsSchema = z.strictObject({
  maxDurationMs: z
    .int()
    .positive()
    .max(24 * 60 * 60 * 1000),
  maxOutputBytes: z.int().positive(),
  maxToolCalls: z.int().nonnegative(),
});

/**
 * A tool of FounderOS's own that a request may describe. Requests carry none
 * today, and `checkCodexRequest` refuses any. Input schemas are JSON Schema.
 */
export const toolDescriptorSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
  description: z.string().min(1).max(1_000),
  inputSchema: z.record(z.string(), z.unknown()),
  requiresApproval: z.boolean(),
});

/** `AgentRequest`. Carries references, never credentials. */
export const agentRequestSchema = z.strictObject({
  contractVersion: contractVersionSchema,
  runId: idSchema,
  /** The storage root: the workspace's manifest ID. */
  workspaceId: idSchema,
  /** The project inside that workspace whose data the run may use. */
  projectId: z.uuid(),
  conversationId: idSchema.optional(),
  /** Native thread to resume; required by `resume`. */
  providerSessionId: idSchema.optional(),
  modelId: z.string().min(1).max(100).optional(),
  billingMode: billingModeSchema,
  agentVersionId: idSchema,
  skillVersionIds: z.array(idSchema).max(50),
  policyVersionId: idSchema,
  prompt: z
    .string()
    .min(1)
    .max(256 * 1024),
  contextManifestId: idSchema,
  /** Absolute path of the run's sandbox directory. */
  sandboxDir: z.string().min(2).max(1_024).startsWith("/"),
  tools: z.array(toolDescriptorSchema).max(100),
  limits: executionLimitsSchema,
});
export type AgentRequest = z.infer<typeof agentRequestSchema>;

/** Owner decision delivered to the provider. One use, bound to the exact action. */
export const approvalDecisionSchema = z.strictObject({
  contractVersion: contractVersionSchema,
  runId: idSchema,
  providerSessionId: idSchema.optional(),
  providerTurnId: idSchema.optional(),
  approvalId: idSchema,
  providerRequestId: idSchema,
  actionHash: sha256Schema,
  /**
   * Only single-use answers. Native "accept for session" or policy amendments
   * would widen an approval beyond the exact action, so the contract omits them.
   */
  decision: z.enum(["approve_once", "deny"]),
  decidedAt: timestampSchema,
});
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export type ApprovalRejectionReason =
  | "run_mismatch"
  | "native_identity_mismatch"
  | "request_mismatch"
  | "action_hash_mismatch"
  | "expired"
  | "not_pending";

/**
 * Check that a decision answers exactly the pending request: same run, same
 * native session and turn (an ID present on one side must match the other),
 * same native request, same action hash, not expired, still pending.
 */
export function checkApprovalBinding(
  pending: ApprovalRequestedEvent,
  decision: ApprovalDecision,
  options: { now: Date; stillPending: boolean },
): { ok: true } | { ok: false; reason: ApprovalRejectionReason } {
  if (!options.stillPending) return { ok: false, reason: "not_pending" };
  if (decision.runId !== pending.runId)
    return { ok: false, reason: "run_mismatch" };
  if (
    decision.providerSessionId !== pending.providerSessionId ||
    decision.providerTurnId !== pending.providerTurnId
  ) {
    return { ok: false, reason: "native_identity_mismatch" };
  }
  if (
    decision.approvalId !== pending.payload.approvalId ||
    decision.providerRequestId !== pending.payload.providerRequestId
  ) {
    return { ok: false, reason: "request_mismatch" };
  }
  if (decision.actionHash !== pending.payload.actionHash) {
    return { ok: false, reason: "action_hash_mismatch" };
  }
  const expiresAt = pending.payload.expiresAt;
  if (expiresAt !== null && options.now.getTime() >= Date.parse(expiresAt)) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true };
}

/** Typed outcome for a capability the provider cannot use now. */
export type Unsupported = {
  status: "unsupported";
  capability: CapabilityName;
  reason: Extract<CapabilityCheck, { status: "unusable" }>["reason"];
  detail: string;
};

export type RunStartOutcome =
  | {
      status: "started";
      identity: RunIdentity;
      events: AsyncIterable<AgentEvent>;
    }
  | ({ identity: RunIdentity } & Unsupported)
  | {
      status: "rejected";
      identity: RunIdentity;
      error: ProviderError;
      /** Set only when the adapter knows it started no provider process for the turn. */
      noProcess?: true;
    };

/**
 * A write to the provider that did not succeed cleanly.
 *
 * - `failed`: the provider certainly did not receive or apply it, for example
 *   the process was gone before the write. Safe to treat as not sent.
 * - `delivery_unknown`: the write may have reached the runtime, for example
 *   the connection dropped or timed out after sending. The supervisor must
 *   reconcile from the run's event stream or the native thread state before
 *   retrying or reporting an outcome.
 */
export type DeliveryFailure = {
  status: "failed" | "delivery_unknown";
  error: ProviderError;
};

export type CancellationOutcome =
  /** Interrupt sent; the terminal event arrives on the run's stream. */
  | { status: "requested"; identity: RunIdentity }
  | { status: "already_terminal"; identity: RunIdentity }
  | { status: "not_found"; identity: RunIdentity }
  | ({ identity: RunIdentity } & Unsupported)
  | ({ identity: RunIdentity } & DeliveryFailure);

export type ApprovalDeliveryOutcome =
  | {
      status: "delivered";
      identity: RunIdentity;
      approvalId: string;
      decision: ApprovalDecision["decision"];
    }
  | {
      status: "rejected";
      identity: RunIdentity;
      approvalId: string;
      /** `withdrawn`: the provider no longer waits for an answer, so none was sent. */
      reason: ApprovalRejectionReason | "withdrawn";
    }
  | ({ identity: RunIdentity; approvalId: string } & Unsupported)
  /** The decision may have arrived. It is never sent again. */
  | {
      status: "delivery_unknown";
      identity: RunIdentity;
      approvalId: string;
      error: ProviderError;
    };

/**
 * Provider interface. Methods return typed outcomes for unsupported
 * capabilities and provider errors instead of throwing, and every run-scoped
 * outcome keeps the run's identity.
 */
export interface AgentProvider {
  readonly providerId: ProviderId;
  health(): Promise<ProviderHealth>;
  execute(request: AgentRequest, signal: AbortSignal): Promise<RunStartOutcome>;
  resume(request: AgentRequest, signal: AbortSignal): Promise<RunStartOutcome>;
  cancel(identity: RunIdentity): Promise<CancellationOutcome>;
  /**
   * Deliver an owner decision. The adapter checks it with
   * `checkApprovalBinding` and routes it with the identity of the stored
   * pending request, never with IDs taken from the decision alone.
   */
  respondToApproval(
    pending: ApprovalRequestedEvent,
    decision: ApprovalDecision,
  ): Promise<ApprovalDeliveryOutcome>;
}

/** Returns the typed unsupported outcome, or null when the capability is usable. */
export function unsupportedUnlessUsable(
  declaration: ProviderDeclaration,
  capability: CapabilityName,
): Unsupported | null {
  const check = checkCapability(declaration, capability);
  if (check.status === "usable") return null;
  return {
    status: "unsupported",
    capability,
    reason: check.reason,
    detail: check.detail,
  };
}

/**
 * The first capability in `capabilities` that is not usable, as a typed
 * outcome, or null when all are usable. Use with a provider's request
 * capabilities, such as `codexRequestCapabilities`, before starting a run.
 */
export function firstUnsupported(
  declaration: ProviderDeclaration,
  capabilities: readonly CapabilityName[],
): Unsupported | null {
  for (const capability of capabilities) {
    const unsupported = unsupportedUnlessUsable(declaration, capability);
    if (unsupported) return unsupported;
  }
  return null;
}
