import { randomUUID } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import {
  CONTRACT_VERSION,
  approvalDecisionSchema,
  approvalPreviewSchema,
  approvalKindSchema,
  checkApprovalBinding,
  idSchema,
  sha256Schema,
  shortTextSchema,
  type ApprovalDecision,
  type ApprovalRejectionReason,
  type ApprovalRequestedEvent,
  approvalDenyOnlyReason,
} from "@founderos/providers";
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "./conversations.js";
import { sqlStateOf } from "./sql-state.js";

/*
 * Persisted approval records. Each approval is bound
 * to one exact action: its run, native session, turn and request IDs and the
 * SHA-256 of the action payload. A decision or consumption that does not match
 * all of them is rejected. Approvals are single use, expire, can be revoked,
 * and every state change is appended to an immutable trace.
 *
 * This module only records and checks. It never answers a native provider
 * request: the provider adapter does that after a successful `consume`.
 */

const { approvalRequests, approvalDecisions, runs } = schema;

/** Run states in which an approval may be requested or used. */
const ACTIVE_RUN_STATES = ["running", "awaiting_approval"];

export const approvalStates = [
  "pending",
  "approved",
  "denied",
  "expired",
  "revoked",
  "consumed",
] as const;
export type ApprovalState = (typeof approvalStates)[number];

/** Approval transitions. The database trigger in migration 0003 mirrors this table. */
export const approvalTransitions: Readonly<
  Record<ApprovalState, readonly ApprovalState[]>
> = {
  pending: ["approved", "denied", "expired", "revoked"],
  approved: ["consumed", "expired", "revoked"],
  denied: [],
  expired: [],
  revoked: [],
  consumed: [],
};

export function canTransition(from: ApprovalState, to: ApprovalState) {
  return approvalTransitions[from].includes(to);
}

/** Longest lifetime an approval request may ask for. */
export const MAX_APPROVAL_LIFETIME_MS = 24 * 60 * 60 * 1000;

export const approvalRiskTierSchema = z.enum(["R0", "R1", "R2", "R3"]);
export type ApprovalRiskTier = z.infer<typeof approvalRiskTierSchema>;

const uuidSchema = z.uuid();

/** A native provider approval request to record. The approval ID is assigned here. */
export const approvalRequestInputSchema = z.strictObject({
  runId: uuidSchema,
  providerSessionId: idSchema.optional(),
  providerTurnId: idSchema.optional(),
  providerRequestId: idSchema,
  kind: approvalKindSchema,
  /** Sanitized summary shown to the owner. Never the raw action payload. */
  summary: shortTextSchema,
  actionHash: sha256Schema,
  policyVersionId: idSchema,
  riskTier: approvalRiskTierSchema,
  expiresInMs: z.int().positive().max(MAX_APPROVAL_LIFETIME_MS),
  /** The bound action as the owner sees it. Without one it can only be denied. */
  preview: approvalPreviewSchema.nullable().default(null),
});
export type ApprovalRequestInput = z.input<typeof approvalRequestInputSchema>;

/** What the executor is about to do. Consumption succeeds only if it matches the approval exactly. */
export const approvalBindingSchema = z.strictObject({
  approvalId: uuidSchema,
  runId: uuidSchema,
  providerSessionId: idSchema.optional(),
  providerTurnId: idSchema.optional(),
  providerRequestId: idSchema,
  actionHash: sha256Schema,
});
export type ApprovalBinding = z.infer<typeof approvalBindingSchema>;

const actorIdSchema = z.string().min(1).max(128);
const reasonSchema = z.string().min(1).max(200);

type OwnerActor = { kind: "owner"; id: string };
type ServiceActor<K extends string> = { kind: K; id?: string };

export type ApprovalActor =
  OwnerActor | ServiceActor<"policy" | "provider" | "system">;
/** Who may decide: the owner, or policy (for example an automatic deny). */
export type DecisionActor = OwnerActor | ServiceActor<"policy">;
/** Who may consume: the executor acting for the run. */
export type ConsumerActor = ServiceActor<"provider" | "system">;
/** Who may revoke. */
export type RevocationActor = OwnerActor | ServiceActor<"policy" | "system">;

const actorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("owner"), id: actorIdSchema }),
  z.strictObject({
    kind: z.enum(["policy", "provider", "system"]),
    id: actorIdSchema.optional(),
  }),
]);

export type ApprovalRecord = {
  id: string;
  runId: string;
  subjectKind: "provider_request";
  providerSessionId?: string;
  providerTurnId?: string;
  providerRequestId: string;
  kind: z.infer<typeof approvalKindSchema>;
  summary: string;
  actionHash: string;
  preview: z.infer<typeof approvalPreviewSchema> | null;
  policyVersionId: string;
  riskTier: ApprovalRiskTier;
  /** State as of the read: a pending or approved record past its expiry reads as `expired`. */
  state: ApprovalState;
  /** State as last written. */
  storedState: ApprovalState;
  requestedAt: string;
  expiresAt: string;
  updatedAt: string;
  consumedAt: string | null;
};

export type ApprovalTraceEntry = {
  seq: number;
  fromState: ApprovalState | null;
  toState: ApprovalState;
  actor: ApprovalActor;
  reason: string | null;
  recordedAt: string;
};

/**
 * Why an operation was refused. The binding reasons come from the provider
 * contract's `checkApprovalBinding`; `not_pending` is refined into the state
 * that made the approval unusable.
 */
export type ApprovalStoreRejection =
  | Exclude<ApprovalRejectionReason, "not_pending">
  | "invalid_input"
  | "not_found"
  | "duplicate_request"
  | "already_decided"
  | "not_approved"
  /** The owner was shown no preview of the action, so it cannot be approved. */
  | "no_preview"
  /** The preview does not show the whole action, so it can only be denied. */
  | "incomplete_preview"
  | "revoked"
  | "consumed"
  /** The run is not running: approvals are requested and used only while it runs. */
  | "run_not_active"
  /**
   * A stop was recorded for the run (owner cancel, shutdown or contract
   * violation). It may not request, approve or use an approval any more.
   */
  | "run_stopping";

export type Rejected = {
  status: "rejected";
  reason: ApprovalStoreRejection;
  /** Effective state of the approval, when it exists. */
  state?: ApprovalState;
};

export type ApprovalOperation = "request" | "decide" | "consume" | "revoke";

/**
 * A refused operation, for the log. It carries identifiers and the reason,
 * never the decision payload, action hash, summary or native request ID.
 */
export type ApprovalRejectionLog = {
  event: "founderos_approval_rejected";
  operation: ApprovalOperation;
  reason: ApprovalStoreRejection;
  approvalId: string | null;
  runId: string | null;
  state: ApprovalState | null;
  actorKind: ApprovalActor["kind"] | null;
  at: string;
};

export type ApprovalStoreOptions = {
  /** Receives every refused operation. Defaults to one JSON line on stderr. */
  onRejection?: (entry: ApprovalRejectionLog) => void;
};

type RequestRow = typeof approvalRequests.$inferSelect;

function effectiveState(row: RequestRow, now: Date): ApprovalState {
  if (
    (row.state === "pending" || row.state === "approved") &&
    now.getTime() >= row.expiresAt.getTime()
  ) {
    return "expired";
  }
  return row.state;
}

function toRecord(row: RequestRow, now: Date): ApprovalRecord {
  return {
    id: row.id,
    runId: row.runId,
    subjectKind: row.subjectKind,
    ...(row.providerSessionId === null
      ? {}
      : { providerSessionId: row.providerSessionId }),
    ...(row.providerTurnId === null
      ? {}
      : { providerTurnId: row.providerTurnId }),
    providerRequestId: row.providerRequestId,
    kind: row.kind,
    summary: row.summary,
    actionHash: row.actionHash,
    // Anything that is not a whole, valid preview counts as none.
    preview:
      approvalPreviewSchema.nullable().safeParse(row.preview).data ?? null,
    policyVersionId: row.policyVersionId,
    riskTier: row.riskTier,
    state: effectiveState(row, now),
    storedState: row.state,
    requestedAt: row.requestedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    consumedAt: row.consumedAt?.toISOString() ?? null,
  };
}

/** The contract event an adapter emits for this approval. */
export function toApprovalRequestedEvent(
  record: ApprovalRecord,
): ApprovalRequestedEvent {
  return {
    contractVersion: CONTRACT_VERSION,
    type: "approval.requested",
    runId: record.runId,
    ...(record.providerSessionId === undefined
      ? {}
      : { providerSessionId: record.providerSessionId }),
    ...(record.providerTurnId === undefined
      ? {}
      : { providerTurnId: record.providerTurnId }),
    timestamp: record.requestedAt,
    payload: {
      approvalId: record.id,
      providerRequestId: record.providerRequestId,
      kind: record.kind,
      summary: record.summary,
      actionHash: record.actionHash,
      preview: record.preview,
      expiresAt: record.expiresAt,
    },
  };
}

/** Refines the contract's `not_pending` into the state that blocks the operation. */
function unusableReason(
  state: ApprovalState,
  operation: "decide" | "consume" | "revoke",
): ApprovalStoreRejection {
  switch (state) {
    case "expired":
      return "expired";
    case "revoked":
      return "revoked";
    case "consumed":
      return "consumed";
    case "pending":
      return "not_approved";
    case "denied":
      return operation === "consume" ? "not_approved" : "already_decided";
    case "approved":
      return "already_decided";
  }
}

/** Raised by the migration 0003 trigger when an approval is approved or consumed after expiry. */
export const APPROVAL_EXPIRED_SQLSTATE = "FOE01";

/** Raised by the database when an approval without a preview is approved. */
export const APPROVAL_NO_PREVIEW_SQLSTATE = "FOE02";

/** Raised by the migration 0017 trigger when an incomplete preview is approved or used. */
export const APPROVAL_INCOMPLETE_PREVIEW_SQLSTATE = "FOE03";

/** `no_preview` or `incomplete_preview` when the action may only be denied. */
function denyOnly(preview: ApprovalRecord["preview"]) {
  const reason = approvalDenyOnlyReason(preview);
  if (reason === null) return null;
  return reason === "no_preview" ? "no_preview" : "incomplete_preview";
}

function defaultRejectionSink(entry: ApprovalRejectionLog) {
  console.warn(JSON.stringify(entry));
}

export function createApprovalStore(
  db: Database,
  options: ApprovalStoreOptions = {},
) {
  const onRejection = options.onRejection ?? defaultRejectionSink;

  function reject(
    operation: ApprovalOperation,
    reason: ApprovalStoreRejection,
    context: {
      approvalId?: unknown;
      runId?: unknown;
      state?: ApprovalState;
      actor?: unknown;
    },
  ): Rejected {
    // Only well-formed identifiers reach the log, so untrusted input cannot inject text.
    const id = (value: unknown) =>
      uuidSchema.safeParse(value).success ? (value as string) : null;
    const actor = actorSchema.safeParse(context.actor);
    onRejection({
      event: "founderos_approval_rejected",
      operation,
      reason,
      approvalId: id(context.approvalId),
      runId: id(context.runId),
      state: context.state ?? null,
      actorKind: actor.success ? actor.data.kind : null,
      at: new Date().toISOString(),
    });
    return context.state === undefined
      ? { status: "rejected", reason }
      : { status: "rejected", reason, state: context.state };
  }

  async function databaseNow(tx: Tx) {
    const result = await tx.execute<{ now: Date }>(
      sql`SELECT clock_timestamp() AS now`,
    );
    const now = result.rows[0]?.now;
    return now instanceof Date ? now : new Date(String(now));
  }

  /** Records as of one reading of the database clock, in one query. */
  async function read(where: SQL | undefined) {
    const rows = await db
      .select({
        row: approvalRequests,
        now: sql`statement_timestamp()`.mapWith(approvalRequests.expiresAt),
      })
      .from(approvalRequests)
      .where(where)
      .orderBy(asc(approvalRequests.requestedAt), asc(approvalRequests.id));
    return rows.map(({ row, now }) => toRecord(row, now));
  }

  async function lock(tx: Tx, approvalId: string) {
    const [row] = await tx
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.id, approvalId))
      .for("update");
    return row;
  }

  /**
   * Whether the run is running and whether a stop was recorded for it,
   * holding a share lock until the transaction ends. Recording a stop locks
   * the run for update, so a stop and an approval change never interleave.
   * The run store locks the run before it revokes approvals in the
   * transaction that ends the run, so a run is always locked before its
   * approvals and the two cannot deadlock.
   */
  async function runStatus(tx: Tx, runId: string) {
    const [run] = await tx
      .select({ state: runs.state, terminationIntent: runs.terminationIntent })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("share");
    if (!run) return undefined;
    return {
      active: ACTIVE_RUN_STATES.includes(run.state),
      stopping: run.terminationIntent !== null,
    };
  }

  /** Moves a locked approval to `to` and appends the trace entry. */
  async function transition(
    tx: Tx,
    row: RequestRow,
    to: ApprovalState,
    actor: ApprovalActor,
    reason: string | null,
  ) {
    if (!canTransition(row.state, to)) {
      throw new Error(`Invalid approval transition ${row.state} -> ${to}`);
    }
    const [updated] = await tx
      .update(approvalRequests)
      .set({
        state: to,
        updatedAt: sql`clock_timestamp()`,
        ...(to === "consumed" ? { consumedAt: sql`clock_timestamp()` } : {}),
      })
      .where(
        and(
          eq(approvalRequests.id, row.id),
          eq(approvalRequests.state, row.state),
        ),
      )
      .returning();
    if (!updated) {
      throw new Error("Approval changed while locked");
    }
    const [last] = await tx
      .select({ seq: sql<number>`max(${approvalDecisions.seq})` })
      .from(approvalDecisions)
      .where(eq(approvalDecisions.approvalId, row.id));
    await tx.insert(approvalDecisions).values({
      approvalId: row.id,
      seq: Number(last?.seq ?? -1) + 1,
      fromState: row.state,
      toState: to,
      actorKind: actor.kind,
      actorId: actor.id ?? null,
      reason,
      recordedAt: sql`clock_timestamp()`,
    });
    return updated;
  }

  /**
   * Runs a check-and-transition in one transaction. When the transition
   * itself fails because the approval expired between the check and the
   * write (the database trigger re-checks expiry), the caller gets `expired`.
   */
  async function guarded<T>(
    operation: ApprovalOperation,
    context: { approvalId?: unknown; runId?: unknown; actor?: unknown },
    run: () => Promise<T | Rejected>,
  ): Promise<T | Rejected> {
    try {
      return await run();
    } catch (error) {
      if (sqlStateOf(error) === APPROVAL_EXPIRED_SQLSTATE) {
        return reject(operation, "expired", { ...context, state: "expired" });
      }
      if (sqlStateOf(error) === APPROVAL_NO_PREVIEW_SQLSTATE) {
        return reject(operation, "no_preview", context);
      }
      if (sqlStateOf(error) === APPROVAL_INCOMPLETE_PREVIEW_SQLSTATE) {
        return reject(operation, "incomplete_preview", context);
      }
      throw error;
    }
  }

  return {
    /** Records a pending approval request and the first trace entry. */
    async request(
      input: ApprovalRequestInput,
      actor: ApprovalActor = { kind: "provider" },
    ): Promise<{ status: "requested"; approval: ApprovalRecord } | Rejected> {
      const parsed = approvalRequestInputSchema.safeParse(input);
      const parsedActor = actorSchema.safeParse(actor);
      if (!parsed.success || !parsedActor.success) {
        return reject("request", "invalid_input", {
          runId: (input as { runId?: unknown } | null)?.runId,
          actor,
        });
      }
      const value = parsed.data;
      const id = randomUUID();
      try {
        return await db.transaction(async (tx) => {
          const run = await runStatus(tx, value.runId);
          if (run === undefined) {
            return reject("request", "not_found", {
              runId: value.runId,
              actor,
            });
          }
          if (!run.active) {
            return reject("request", "run_not_active", {
              runId: value.runId,
              actor,
            });
          }
          if (run.stopping) {
            return reject("request", "run_stopping", {
              runId: value.runId,
              actor,
            });
          }
          const [row] = await tx
            .insert(approvalRequests)
            .values({
              id,
              runId: value.runId,
              subjectKind: "provider_request",
              providerSessionId: value.providerSessionId ?? null,
              providerTurnId: value.providerTurnId ?? null,
              providerRequestId: value.providerRequestId,
              kind: value.kind,
              summary: value.summary,
              actionHash: value.actionHash,
              preview: value.preview,
              policyVersionId: value.policyVersionId,
              riskTier: value.riskTier,
              requestedAt: sql`clock_timestamp()`,
              updatedAt: sql`clock_timestamp()`,
              expiresAt: sql`clock_timestamp() + ${value.expiresInMs} * interval '1 millisecond'`,
            })
            .returning();
          if (!row) throw new Error("Approval insert returned no row");
          await tx.insert(approvalDecisions).values({
            approvalId: id,
            seq: 0,
            fromState: null,
            toState: "pending",
            actorKind: parsedActor.data.kind,
            actorId: parsedActor.data.id ?? null,
            recordedAt: row.requestedAt,
          });
          return {
            status: "requested" as const,
            approval: toRecord(row, row.requestedAt),
          };
        });
      } catch (error) {
        if (sqlStateOf(error) === "23505") {
          return reject("request", "duplicate_request", {
            runId: value.runId,
            actor,
          });
        }
        throw error;
      }
    },

    /**
     * Reads an approval with its effective state. Never writes. With a project,
     * only an approval of that project's runs is found; only the worker, which
     * owns the run, reads without one.
     */
    async get(
      approvalId: string,
      projectId?: string,
    ): Promise<ApprovalRecord | null> {
      if (
        !uuidSchema.safeParse(approvalId).success ||
        (projectId !== undefined && !uuidSchema.safeParse(projectId).success)
      ) {
        return null;
      }
      const [record] = await read(
        and(
          eq(approvalRequests.id, approvalId),
          projectId === undefined
            ? undefined
            : inArray(
                approvalRequests.runId,
                db
                  .select({ id: runs.id })
                  .from(runs)
                  .where(eq(runs.projectId, projectId)),
              ),
        ),
      );
      return record ?? null;
    },

    /** Approvals of a run, oldest first, with effective states. */
    async listForRun(runId: string): Promise<ApprovalRecord[]> {
      if (!uuidSchema.safeParse(runId).success) return [];
      return read(eq(approvalRequests.runId, runId));
    },

    /**
     * Records as expired every open approval of the run that is past its
     * expiry by the database clock, and returns all of the run's expired
     * approvals. Runs under the same locks as a decision and a consumption,
     * so an approval is decided, used or expired, never two of them.
     */
    async expireDue(runId: string): Promise<ApprovalRecord[]> {
      if (!uuidSchema.safeParse(runId).success) return [];
      return db.transaction(async (tx) => {
        await runStatus(tx, runId);
        const rows = await tx
          .select()
          .from(approvalRequests)
          .where(
            and(
              eq(approvalRequests.runId, runId),
              inArray(approvalRequests.state, [
                "pending",
                "approved",
                "expired",
              ]),
            ),
          )
          .orderBy(asc(approvalRequests.id))
          .for("update");
        const now = await databaseNow(tx);
        const expired: ApprovalRecord[] = [];
        for (const row of rows) {
          if (effectiveState(row, now) !== "expired") continue;
          const current =
            row.state === "expired"
              ? row
              : await transition(tx, row, "expired", { kind: "system" }, null);
          expired.push(toRecord(current, now));
        }
        return expired;
      });
    },

    /** The decision trace in order, starting with the request. */
    async trace(approvalId: string): Promise<ApprovalTraceEntry[]> {
      if (!uuidSchema.safeParse(approvalId).success) return [];
      const rows = await db
        .select()
        .from(approvalDecisions)
        .where(eq(approvalDecisions.approvalId, approvalId))
        .orderBy(asc(approvalDecisions.seq));
      return rows.map((row) => ({
        seq: row.seq,
        fromState: row.fromState,
        toState: row.toState,
        actor:
          row.actorKind === "owner"
            ? { kind: "owner", id: row.actorId ?? "" }
            : row.actorId === null
              ? { kind: row.actorKind }
              : { kind: row.actorKind, id: row.actorId },
        reason: row.reason,
        recordedAt: row.recordedAt.toISOString(),
      }));
    },

    /**
     * Records an owner or policy decision. It applies only if the run, native
     * session and turn, request ID and action hash match the pending request.
     */
    async decide(
      decision: ApprovalDecision,
      actor: DecisionActor,
    ): Promise<{ status: "recorded"; approval: ApprovalRecord } | Rejected> {
      const parsed = approvalDecisionSchema.safeParse(decision);
      const parsedActor = actorSchema.safeParse(actor);
      const context = {
        approvalId: (decision as { approvalId?: unknown } | null)?.approvalId,
        runId: (decision as { runId?: unknown } | null)?.runId,
        actor,
      };
      if (
        !parsed.success ||
        !parsedActor.success ||
        (parsedActor.data.kind !== "owner" &&
          parsedActor.data.kind !== "policy")
      ) {
        return reject("decide", "invalid_input", context);
      }
      const value = parsed.data;
      if (!uuidSchema.safeParse(value.approvalId).success) {
        return reject("decide", "not_found", context);
      }
      return guarded("decide", context, () =>
        db.transaction(async (tx) => {
          // The run first, in the same lock order as the run store.
          const [target] = await tx
            .select({ runId: approvalRequests.runId })
            .from(approvalRequests)
            .where(eq(approvalRequests.id, value.approvalId));
          const run = target ? await runStatus(tx, target.runId) : undefined;
          const row = await lock(tx, value.approvalId);
          if (!row) return reject("decide", "not_found", context);
          const now = await databaseNow(tx);
          const record = toRecord(row, now);
          const check = checkApprovalBinding(
            toApprovalRequestedEvent(record),
            value,
            { now, stillPending: row.state === "pending" },
          );
          if (!check.ok) {
            if (check.reason === "not_pending") {
              return reject("decide", unusableReason(record.state, "decide"), {
                ...context,
                state: record.state,
              });
            }
            if (check.reason === "expired") {
              await transition(tx, row, "expired", { kind: "system" }, null);
              return reject("decide", "expired", {
                ...context,
                state: "expired",
              });
            }
            return reject("decide", check.reason, {
              ...context,
              state: record.state,
            });
          }
          if (value.decision === "approve_once" && run?.stopping) {
            // A run that is being stopped never gains a new approval. A denial is still recorded.
            return reject("decide", "run_stopping", {
              ...context,
              state: record.state,
            });
          }
          const refused = denyOnly(record.preview);
          if (value.decision === "approve_once" && refused) {
            return reject("decide", refused, {
              ...context,
              state: record.state,
            });
          }
          const updated = await transition(
            tx,
            row,
            value.decision === "approve_once" ? "approved" : "denied",
            parsedActor.data,
            null,
          );
          return {
            status: "recorded" as const,
            approval: toRecord(updated, now),
          };
        }),
      );
    },

    /**
     * Uses an approved approval once, immediately before the executor acts.
     * The binding is checked again, so changed arguments are refused. Of
     * concurrent consumers, exactly one succeeds.
     */
    async consume(
      binding: ApprovalBinding,
      actor: ConsumerActor = { kind: "provider" },
    ): Promise<{ status: "consumed"; approval: ApprovalRecord } | Rejected> {
      const parsed = approvalBindingSchema.safeParse(binding);
      const parsedActor = actorSchema.safeParse(actor);
      const context = {
        approvalId: (binding as { approvalId?: unknown } | null)?.approvalId,
        runId: (binding as { runId?: unknown } | null)?.runId,
        actor,
      };
      if (
        !parsed.success ||
        !parsedActor.success ||
        (parsedActor.data.kind !== "provider" &&
          parsedActor.data.kind !== "system")
      ) {
        return reject("consume", "invalid_input", context);
      }
      const value = parsed.data;
      return guarded("consume", context, () =>
        db.transaction(async (tx) => {
          // The run first: the run store locks the run before its approvals.
          const run = await runStatus(tx, value.runId);
          const row = await lock(tx, value.approvalId);
          if (!row) return reject("consume", "not_found", context);
          const now = await databaseNow(tx);
          const record = toRecord(row, now);
          const check = checkApprovalBinding(
            toApprovalRequestedEvent(record),
            {
              contractVersion: CONTRACT_VERSION,
              ...value,
              decision: "approve_once",
              decidedAt: now.toISOString(),
            },
            { now, stillPending: row.state === "approved" },
          );
          if (!check.ok) {
            if (check.reason === "not_pending") {
              return reject(
                "consume",
                unusableReason(record.state, "consume"),
                { ...context, state: record.state },
              );
            }
            if (check.reason === "expired") {
              await transition(tx, row, "expired", { kind: "system" }, null);
              return reject("consume", "expired", {
                ...context,
                state: "expired",
              });
            }
            return reject("consume", check.reason, {
              ...context,
              state: record.state,
            });
          }
          if (!run?.active) {
            // A run that ended never acts on an approval, even one left approved.
            return reject("consume", "run_not_active", {
              ...context,
              state: record.state,
            });
          }
          if (run.stopping) {
            // Checked under the run lock: a stop recorded before this point always wins.
            return reject("consume", "run_stopping", {
              ...context,
              state: record.state,
            });
          }
          // An approval recorded before previews, or completeness, existed is not used either.
          const refused = denyOnly(record.preview);
          if (refused) {
            return reject("consume", refused, {
              ...context,
              state: record.state,
            });
          }
          const updated = await transition(
            tx,
            row,
            "consumed",
            parsedActor.data,
            null,
          );
          return {
            status: "consumed" as const,
            approval: toRecord(updated, now),
          };
        }),
      );
    },

    /** Revokes one pending or approved approval. */
    async revoke(
      approvalId: string,
      actor: RevocationActor,
      reason: string,
    ): Promise<{ status: "revoked"; approval: ApprovalRecord } | Rejected> {
      const context = { approvalId, actor };
      const parsedActor = actorSchema.safeParse(actor);
      if (
        !parsedActor.success ||
        parsedActor.data.kind === "provider" ||
        !reasonSchema.safeParse(reason).success
      ) {
        return reject("revoke", "invalid_input", context);
      }
      if (!uuidSchema.safeParse(approvalId).success) {
        return reject("revoke", "not_found", context);
      }
      return db.transaction(async (tx) => {
        const row = await lock(tx, approvalId);
        if (!row) return reject("revoke", "not_found", context);
        const now = await databaseNow(tx);
        const state = effectiveState(row, now);
        const withRun = { ...context, runId: row.runId };
        if (state === "expired" && row.state !== "expired") {
          await transition(tx, row, "expired", { kind: "system" }, null);
          return reject("revoke", "expired", { ...withRun, state });
        }
        if (state !== "pending" && state !== "approved") {
          return reject("revoke", unusableReason(state, "revoke"), {
            ...withRun,
            state,
          });
        }
        const updated = await transition(
          tx,
          row,
          "revoked",
          parsedActor.data,
          reason,
        );
        return { status: "revoked" as const, approval: toRecord(updated, now) };
      });
    },

    /**
     * Revokes every pending and approved approval of one run, for the run store
     * to call in the transaction that ends the run. Approvals already past their
     * expiry are recorded as expired instead. The caller must already hold the
     * run's row lock.
     */
    async revokeAllForRunInTransaction(
      tx: Tx,
      runId: string,
      actor: RevocationActor,
      reason: string,
    ) {
      // Lock in a fixed order so concurrent emergency stops cannot deadlock.
      const rows = await tx
        .select()
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.runId, runId),
            inArray(approvalRequests.state, ["pending", "approved"]),
          ),
        )
        .orderBy(asc(approvalRequests.id))
        .for("update");
      const now = await databaseNow(tx);
      const revoked: string[] = [];
      const expired: string[] = [];
      for (const row of rows) {
        if (effectiveState(row, now) === "expired") {
          await transition(tx, row, "expired", { kind: "system" }, null);
          expired.push(row.id);
        } else {
          await transition(tx, row, "revoked", actor, reason);
          revoked.push(row.id);
        }
      }
      return { status: "revoked" as const, revoked, expired };
    },
  };
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>;
