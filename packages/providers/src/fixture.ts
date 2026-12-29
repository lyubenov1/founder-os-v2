import { UNKNOWN_USAGE } from "./billing.js";
import type {
  CapabilitySet,
  CapabilityState,
  ProviderDeclaration,
} from "./capabilities.js";
import { capabilityNames } from "./capabilities.js";
import type {
  AgentEvent,
  ApprovalPreview,
  ApprovalRequestedEvent,
  approvalKindSchema,
} from "./events.js";
import { CONTRACT_VERSION, type RunIdentity } from "./primitives.js";
import {
  agentRequestSchema,
  checkApprovalBinding,
  type AgentProvider,
  type AgentRequest,
  type ApprovalDecision,
  type ApprovalDeliveryOutcome,
  type CancellationOutcome,
  type RunStartOutcome,
  type Unsupported,
} from "./provider.js";
import { sideEffectsSchema } from "./events.js";
import type { z } from "zod";

/*
 * Deterministic fixture provider for CI and end-to-end tests. It replays
 * scripted, already-normalized event streams. It is never a real provider:
 * its provider ID is `fixture`, its declaration is blocked with every
 * capability unsupported, and it is not listed in `providerDeclarations`.
 */

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** An event as a script writes it. The provider fills in the run ID, contract version and time. */
export type FixtureEvent = DistributiveOmit<
  AgentEvent,
  "contractVersion" | "runId" | "timestamp"
>;

export type FixtureStep =
  | { kind: "emit"; event: FixtureEvent; delayMs?: number }
  /** Waits until the run is cancelled, then ends it with `run.interrupted` (cause `cancel_requested`). */
  | { kind: "wait_for_cancel" }
  /** Never ends on its own: the run ends only by cancellation or abort. Used for kill tests. */
  | { kind: "hang" }
  /**
   * Records an approval request through `FixtureProviderOptions.approvals`,
   * emits `approval.requested` with the run's session and turn so far, and
   * waits for the decision. An approval is consumed before `approved` events
   * are emitted. Then `approval.resolved` follows with the outcome, and the
   * script continues.
   */
  | {
      kind: "request_approval";
      providerRequestId: string;
      approvalKind: z.infer<typeof approvalKindSchema>;
      summary: string;
      actionHash: string;
      /** Without one the approval can only be denied. */
      preview?: ApprovalPreview;
      expiresInMs: number;
      /** Emitted after an approval was consumed, before the script continues. */
      approved?: readonly FixtureEvent[];
      /** Emitted after a denial, before the script continues. */
      denied?: readonly FixtureEvent[];
    };

export type FixtureScript = {
  readonly steps: readonly FixtureStep[];
  /** Also played for a longer message that contains its name. */
  readonly embedded?: boolean;
  /** Side effects reported when the run is cancelled. Defaults to `none`. */
  readonly cancelSideEffects?: z.infer<typeof sideEffectsSchema>;
};

/** What the fixture asks the approval store to record. */
export type FixtureApprovalRequest = {
  identity: RunIdentity;
  providerRequestId: string;
  kind: z.infer<typeof approvalKindSchema>;
  summary: string;
  actionHash: string;
  preview: ApprovalPreview | null;
  expiresInMs: number;
};

/**
 * Connects the fixture to an approval store, as a real adapter is. `record`
 * returns the stored approval's ID and expiry, or null if the store refused
 * it; `consume` reports whether the approval was used.
 */
export type FixtureApprovalHooks = {
  record(
    request: FixtureApprovalRequest,
  ): Promise<{ approvalId: string; expiresAt: string } | null>;
  consume(pending: ApprovalRequestedEvent): Promise<boolean>;
};

export type FixtureProviderOptions = {
  /** Scripts by name. A run plays the script its prompt names. */
  readonly scripts: Readonly<Record<string, FixtureScript>>;
  /** Clock for event timestamps. Defaults to the system clock. */
  readonly now?: () => Date;
  /** Called once per started run, before its first event. */
  readonly onExecute?: (identity: RunIdentity) => void;
  /** Needed by scripts with a `request_approval` step. Without it, approvals are unsupported. */
  readonly approvals?: FixtureApprovalHooks;
  /**
   * Replace the script's native IDs with ones per run, as a real provider
   * assigns them: a new session for a new thread, the requested session when
   * resuming, and a turn per run. Scripts then share no native thread.
   */
  readonly perRunNativeIds?: boolean;
};

const notAProvider =
  "Fixture provider: replays scripted test streams and is never a real provider.";

const notSupported: CapabilityState = {
  status: "unsupported",
  reason: notAProvider,
  evidence: [],
};

const fixtureCapabilities = Object.fromEntries(
  capabilityNames.map((name) => [name, notSupported]),
) as CapabilitySet;

export const fixtureProviderDeclaration: ProviderDeclaration = {
  contractVersion: CONTRACT_VERSION,
  providerId: "fixture",
  displayName: "Fixture provider (tests only)",
  availability: { status: "blocked", reason: notAProvider },
  runtime: null,
  billingModes: [],
  capabilities: fixtureCapabilities,
  lastVerifiedAt: null,
};

function unsupported(capability: Unsupported["capability"]): Unsupported {
  return {
    status: "unsupported",
    capability,
    reason: "unsupported",
    detail: notAProvider,
  };
}

type ActiveRun = {
  cancelled: boolean;
  wake: () => void;
  /** The approval the run is waiting on, with the decision once delivered. */
  waiting?: {
    pending: ApprovalRequestedEvent;
    decision?: ApprovalDecision["decision"];
  };
};

export type FixtureProvider = AgentProvider & {
  /** Runs started, in order. */
  readonly executions: readonly RunIdentity[];
};

export function createFixtureProvider(
  options: FixtureProviderOptions,
): FixtureProvider {
  const now = options.now ?? (() => new Date());
  const active = new Map<string, ActiveRun>();
  const finished = new Set<string>();
  const executions: RunIdentity[] = [];

  async function* play(
    request: AgentRequest,
    script: FixtureScript,
    run: ActiveRun,
    signal: AbortSignal,
  ): AsyncGenerator<AgentEvent> {
    let sessionId: string | undefined;
    let turnId: string | undefined;
    const native = options.perRunNativeIds
      ? {
          session:
            request.providerSessionId ?? `fixture-session-${request.runId}`,
          turn: `fixture-turn-${request.runId}`,
        }
      : undefined;
    const stamp = (scripted: FixtureEvent): AgentEvent => {
      let event = scripted;
      if (native) {
        event = {
          ...event,
          ...(event.providerSessionId === undefined
            ? {}
            : { providerSessionId: native.session }),
          ...(event.providerTurnId === undefined
            ? {}
            : { providerTurnId: native.turn }),
        };
        if (event.type === "session.started") {
          event = {
            ...event,
            payload: {
              ...event.payload,
              resumed: request.providerSessionId !== undefined,
            },
          };
        }
      }
      sessionId ??= event.providerSessionId;
      turnId ??= event.providerTurnId;
      return {
        ...event,
        contractVersion: CONTRACT_VERSION,
        runId: request.runId,
        timestamp: now().toISOString(),
      };
    };
    const interrupted = (): AgentEvent =>
      stamp({
        type: "run.interrupted",
        ...(sessionId === undefined ? {} : { providerSessionId: sessionId }),
        ...(turnId === undefined ? {} : { providerTurnId: turnId }),
        payload: {
          cause: "cancel_requested",
          sideEffects: script.cancelSideEffects ?? "none",
          usage: UNKNOWN_USAGE,
        },
      });
    // Resolves when the run is cancelled or the supervisor aborts.
    const stopped = (ms?: number) =>
      new Promise<void>((resolve) => {
        if (run.cancelled || signal.aborted) return resolve();
        const done = () => {
          if (timer) clearTimeout(timer);
          signal.removeEventListener("abort", done);
          run.wake = () => {};
          resolve();
        };
        const timer = ms === undefined ? undefined : setTimeout(done, ms);
        run.wake = done;
        signal.addEventListener("abort", done, { once: true });
      });

    try {
      for (const step of script.steps) {
        if (signal.aborted) return;
        if (run.cancelled) {
          yield interrupted();
          return;
        }
        if (step.kind === "emit") {
          if (step.delayMs) await stopped(step.delayMs);
          if (signal.aborted) return;
          if (run.cancelled) {
            yield interrupted();
            return;
          }
          yield stamp(step.event);
        } else if (step.kind === "request_approval") {
          const hooks = options.approvals;
          if (!hooks) throw new Error("Fixture approvals are not configured");
          const identity: RunIdentity = {
            runId: request.runId,
            ...(sessionId === undefined
              ? {}
              : { providerSessionId: sessionId }),
            ...(turnId === undefined ? {} : { providerTurnId: turnId }),
          };
          const recorded = await hooks.record({
            identity,
            providerRequestId: step.providerRequestId,
            kind: step.approvalKind,
            summary: step.summary,
            actionHash: step.actionHash,
            preview: step.preview ?? null,
            expiresInMs: step.expiresInMs,
          });
          if (!recorded)
            throw new Error("The approval store refused the request");
          const pending = stamp({
            type: "approval.requested",
            ...(sessionId === undefined
              ? {}
              : { providerSessionId: sessionId }),
            ...(turnId === undefined ? {} : { providerTurnId: turnId }),
            payload: {
              approvalId: recorded.approvalId,
              providerRequestId: step.providerRequestId,
              kind: step.approvalKind,
              summary: step.summary,
              actionHash: step.actionHash,
              preview: step.preview ?? null,
              expiresAt: recorded.expiresAt,
            },
          }) as ApprovalRequestedEvent;
          run.waiting = { pending };
          yield pending;
          while (!run.waiting.decision && !run.cancelled && !signal.aborted) {
            await stopped();
            // A delivered decision wakes the wait without cancelling the run.
          }
          if (signal.aborted) return;
          if (run.cancelled) {
            yield interrupted();
            return;
          }
          const decision = run.waiting.decision;
          run.waiting = undefined;
          const consumed =
            decision === "approve_once" && (await hooks.consume(pending));
          const outcome =
            decision === "deny" ? "denied" : consumed ? "approved" : "revoked";
          yield stamp({
            type: "approval.resolved",
            ...(sessionId === undefined
              ? {}
              : { providerSessionId: sessionId }),
            ...(turnId === undefined ? {} : { providerTurnId: turnId }),
            payload: {
              approvalId: pending.payload.approvalId,
              outcome,
              resolvedBy: outcome === "revoked" ? "provider" : "owner",
            },
          });
          const follow =
            outcome === "approved"
              ? step.approved
              : outcome === "denied"
                ? step.denied
                : undefined;
          for (const event of follow ?? []) yield stamp(event);
        } else {
          await stopped();
          if (signal.aborted) return;
          yield interrupted();
          return;
        }
      }
    } finally {
      active.delete(request.runId);
      finished.add(request.runId);
    }
  }

  function begin(request: AgentRequest, signal: AbortSignal): RunStartOutcome {
    const identity: RunIdentity = { runId: request.runId };
    const parsed = agentRequestSchema.safeParse(request);
    if (!parsed.success) {
      return {
        status: "rejected",
        identity,
        error: {
          code: "invalid_payload",
          message: "The fixture request failed validation.",
          retryable: false,
          providerCode: null,
          retryAfter: null,
        },
      };
    }
    // With documents, the owner's message is the last section of the prompt.
    const name = request.prompt.startsWith("[context-prompt.")
      ? request.prompt
          .split(/\n(?:## Owner's message|Current user message:)\n/)
          .at(-1)!
      : request.prompt;
    const script = Object.hasOwn(options.scripts, name)
      ? options.scripts[name]
      : Object.entries(options.scripts).find(
          ([key, { embedded }]) => embedded && name.includes(key),
        )?.[1];
    if (!script) {
      return {
        status: "rejected",
        identity,
        error: {
          code: "invalid_request",
          message: "No fixture script has this name.",
          retryable: false,
          providerCode: null,
          retryAfter: null,
        },
      };
    }
    if (
      !options.approvals &&
      script.steps.some((step) => step.kind === "request_approval")
    ) {
      return {
        status: "rejected",
        identity,
        error: {
          code: "invalid_request",
          message: "This fixture script needs approval hooks.",
          retryable: false,
          providerCode: null,
          retryAfter: null,
        },
      };
    }
    const run: ActiveRun = { cancelled: false, wake: () => {} };
    active.set(request.runId, run);
    executions.push(identity);
    options.onExecute?.(identity);
    return {
      status: "started",
      identity,
      events: play(parsed.data, script, run, signal),
    };
  }

  return {
    providerId: "fixture",
    executions,
    health: () =>
      Promise.resolve({
        contractVersion: CONTRACT_VERSION,
        providerId: "fixture",
        status: "not_configured",
        checkedAt: now().toISOString(),
        runtimeVersion: null,
        auth: { status: "not_applicable", method: null },
        billing: {
          mode: null,
          status: "not_configured",
          resetsAt: null,
          usageSettingsUrl: null,
        },
        message: notAProvider,
      }),
    execute: (request, signal) => Promise.resolve(begin(request, signal)),
    resume: (request, signal) =>
      request.providerSessionId === undefined
        ? Promise.resolve({
            status: "rejected",
            identity: { runId: request.runId },
            error: {
              code: "invalid_request",
              message: "Resuming needs a native session ID.",
              retryable: false,
              providerCode: null,
              retryAfter: null,
            },
          })
        : Promise.resolve(begin(request, signal)),
    cancel(identity): Promise<CancellationOutcome> {
      const run = active.get(identity.runId);
      if (run) {
        run.cancelled = true;
        run.wake();
        return Promise.resolve({ status: "requested", identity });
      }
      return Promise.resolve({
        status: finished.has(identity.runId) ? "already_terminal" : "not_found",
        identity,
      });
    },
    respondToApproval(pending, decision): Promise<ApprovalDeliveryOutcome> {
      const identity: RunIdentity = {
        runId: pending.runId,
        ...(pending.providerSessionId === undefined
          ? {}
          : { providerSessionId: pending.providerSessionId }),
        ...(pending.providerTurnId === undefined
          ? {}
          : { providerTurnId: pending.providerTurnId }),
      };
      const approvalId = pending.payload.approvalId;
      if (!options.approvals) {
        return Promise.resolve({
          identity,
          approvalId,
          ...unsupported("approvals"),
        });
      }
      const run = active.get(pending.runId);
      const waiting = run?.waiting;
      // Route by the request the run is actually waiting on, never by the decision's IDs alone.
      const check = waiting
        ? checkApprovalBinding(waiting.pending, decision, {
            now: now(),
            stillPending:
              waiting.decision === undefined &&
              waiting.pending.payload.approvalId === approvalId,
          })
        : ({ ok: false, reason: "not_pending" } as const);
      if (!check.ok || !run || !waiting) {
        return Promise.resolve({
          status: "rejected",
          identity,
          approvalId,
          reason: check.ok ? "not_pending" : check.reason,
        });
      }
      waiting.decision = decision.decision;
      run.wake();
      return Promise.resolve({
        status: "delivered",
        identity,
        approvalId,
        decision: decision.decision,
      });
    },
  };
}
