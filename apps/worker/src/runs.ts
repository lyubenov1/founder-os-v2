import { randomUUID } from "node:crypto";
import {
  assembleContext,
  causeCode,
  createApprovalStore,
  createRunStore,
  runIdentity,
  settleContext,
  renderContextPrompt,
  RESEARCH_AGENT_VERSION,
  researchAllowed,
  documentBody,
  researchedPlans,
  researchRecord,
  textHash,
  textNotOwn,
  toApprovalRequestedEvent,
  type ApprovalRecord,
  type ClaimOutcome,
  type KnowledgeService,
  supervisorEvent,
  type EnqueueRun,
  type RunRecord,
  type RunState,
  type TerminationIntent,
} from "@founderos/agents";
import type { Database } from "@founderos/database/connection";
import {
  CONTRACT_VERSION,
  isTerminalEvent,
  type AgentEvent,
  type ApprovalDecision,
  type AgentProvider,
  type ProviderError,
  type ProviderId,
  type RunIdentity,
} from "@founderos/providers";
import { sql } from "drizzle-orm";
import { fromDrizzle, type PgBoss } from "pg-boss";
import { z } from "zod";
import { RUN_LEASE_MS } from "./lease.js";
import { runQueue, workerName } from "./queue.js";
import type { ResearchProvider } from "./research/provider.js";
import type { PrepareSandbox } from "./sandbox.js";

/*
 * The run supervisor. It claims queued runs from the
 * durable queue, executes them with an `AgentProvider`, and stores every
 * event through the run store, which validates it and assigns the next
 * sequence number. It holds a lease on each run it executes. Runs whose
 * owner's lease lapses are reconciled to `interrupted` with unknown side
 * effects and never retried automatically.
 */

export { runQueue };

/** Longest a run job may stay active. Limits cap a run at 24 hours. */
const RUN_JOB_EXPIRY_SECONDS = 24 * 60 * 60;
/** pg-boss fails an active job whose worker stops sending heartbeats for this long. */
const RUN_JOB_HEARTBEAT_SECONDS = 10;

/**
 * A turn that waits for another project looks again at least this often. Once
 * its retries are used up, every reconcile sends it again.
 */
const RUN_RETRY_MAX_SECONDS = 5;

const runJobSchema = z.strictObject({ runId: z.uuid() });

export async function ensureRunQueue(boss: PgBoss) {
  await boss.createQueue(runQueue, {
    // One job per branch at a time, in the order sent, including through
    // retries: an active, retrying or failed job holds back its successors.
    policy: "key_strict_fifo",
    // A retry only helps a delivery that never claimed its run; a claimed run is never re-executed.
    retryLimit: 5,
    retryDelay: 1,
    retryBackoff: true,
    retryDelayMax: RUN_RETRY_MAX_SECONDS,
    expireInSeconds: RUN_JOB_EXPIRY_SECONDS,
    heartbeatSeconds: RUN_JOB_HEARTBEAT_SECONDS,
  });
  // An existing queue keeps the options it was created with.
  await boss.updateQueue(runQueue, {
    retryBackoff: true,
    retryDelayMax: RUN_RETRY_MAX_SECONDS,
  });
}

/**
 * Enqueues a run inside the caller's transaction. The job ID is the run ID,
 * and its key is the branch's thread, so turns on a thread run one at a time
 * in the order they were sent.
 */
export function runEnqueuer(boss: PgBoss): EnqueueRun {
  return async (tx, { runId, threadKey }) => {
    const id = await boss.send(
      runQueue,
      { runId },
      { id: runId, singletonKey: threadKey, db: fromDrizzle(tx, sql) },
    );
    if (id !== runId) throw new Error("run_enqueue_failed");
  };
}

export type RunSupervisorLog = (entry: {
  event: string;
  runId?: string;
  state?: RunState;
  detail?: string;
}) => void;

export type RunSupervisorOptions = {
  /** The workspace this worker resolved from its own configuration. */
  workspaceId: string;
  readonly db: Database;
  readonly boss: PgBoss;
  readonly providers: ReadonlyMap<ProviderId, AgentProvider>;
  /** Runs research turns; without it they are refused. */
  readonly research?: ResearchProvider;
  /** Creates the run's sandbox folder before its provider starts. */
  readonly prepareSandbox: PrepareSandbox;
  /** The workspace folder, where pinned document revisions are read. */
  readonly workspaceDir?: string;
  /** Saves the assessments of finished research runs that are not saved yet. */
  readonly saveResearch?: KnowledgeService["saveResearch"];
  /** Lease on a running run. Another worker reconciles the run once it lapses. */
  readonly leaseMs?: number;
  /** How often the lease is renewed and the termination intent is read. */
  readonly renewMs?: number;
  /** How often abandoned runs are reconciled. */
  readonly reconcileMs?: number;
  /** How long a provider has to end its run after being asked to stop. */
  readonly stopGraceMs?: number;
  /** Concurrent runs in this worker, across threads. */
  readonly concurrency?: number;
  /** How often active runs are checked for owner decisions to deliver. */
  readonly approvalPollMs?: number;
  /** One line per notable event. Never receives event content. */
  readonly log?: RunSupervisorLog;
};

export type RunJobOutput =
  | { outcome: "completed"; runId: string; state: RunState }
  | { outcome: "duplicate"; runId: string; state: RunState }
  | { outcome: "rejected"; code: string; runId?: string };

type ActiveRun = {
  readonly runId: string;
  readonly provider: AgentProvider | undefined;
  identity: RunIdentity;
  stopping: TerminationIntent | null;
  readonly controller: AbortController;
  readonly done: Promise<unknown>;
  /** Approvals whose decision reached the provider, or that failed closed. */
  readonly delivered: Set<string>;
  /** Whether this run's decisions are being delivered now. */
  delivering: boolean;
  /** An approval expired and the run was ended for it. */
  expired: boolean;
  /** A fail-closed stop not yet recorded, retried on every poll until it is. */
  pendingStop: boolean;
};

const contextRefusals = {
  constraint_withheld:
    "A constraint document of this turn is no longer available.",
  session_withdrawn:
    "A document this session was given has been withdrawn; send again.",
  too_large: "The message and its documents are too large to send.",
};

function runError(
  message: string,
  code: ProviderError["code"] = "invalid_request",
): ProviderError {
  return {
    code,
    message,
    retryable: false,
    providerCode: null,
    retryAfter: null,
  };
}

function defaultLog(entry: Parameters<RunSupervisorLog>[0]) {
  console.log(JSON.stringify(entry));
}

/** Resolves with the promise's value, or `aborted` when the signal fires first. */
async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | "aborted"> {
  if (signal.aborted) return "aborted";
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function startRunSupervisor(options: RunSupervisorOptions) {
  const {
    db,
    workspaceId,
    boss,
    providers,
    prepareSandbox,
    leaseMs = RUN_LEASE_MS,
    reconcileMs = 5_000,
    stopGraceMs = 10_000,
    concurrency = 4,
    approvalPollMs = 250,
    log = defaultLog,
  } = options;
  const renewMs = options.renewMs ?? Math.floor(leaseMs / 3);
  const ownerId = `${workerName}:${randomUUID()}`;
  const store = createRunStore(db);
  const approvals = createApprovalStore(db);
  const active = new Map<string, ActiveRun>();
  let stopping = false;
  let stopped: Promise<void> | undefined;

  function logFailure(event: string, error: unknown, runId?: string) {
    log({ event, ...(runId && { runId }), detail: causeCode(error) });
  }

  /**
   * Whether a job is left to start this queued turn. Jobs of a branch can be
   * delivered out of order: a completed job that started another turn leaves
   * its own turn to that turn's job, and so on.
   */
  async function hasJob(turnId: string): Promise<boolean> {
    const seen = new Set<string>();
    for (let id = turnId; !seen.has(id);) {
      seen.add(id);
      const [job] = await boss.findJobs(runQueue, { id });
      if (!job) return false;
      if (job.state !== "completed") return true;
      const output = job.output as Partial<RunJobOutput> | null;
      if (output?.outcome !== "completed" || !output.runId) return false;
      id = output.runId;
    }
    return false;
  }

  /**
   * Queued turns of the branch that no job is left to start. An earlier
   * version completed the job of a turn it refused, and the owner no longer
   * expects that turn to run, so no other job may start it.
   */
  async function turnsWithoutJob(jobRunId: string): Promise<string[]> {
    const run = await store.get(jobRunId);
    if (!run?.branchId) return [];
    const without: string[] = [];
    for (const turn of await store.listForBranch(run.branchId))
      if (turn.state === "queued" && !(await hasJob(turn.id)))
        without.push(turn.id);
    return without;
  }

  /** Whether the branch of the job's run still has a turn waiting to start. */
  async function branchHasQueuedTurn(run: RunRecord) {
    if (run.branchId === null) return run.state === "queued";
    const turns = await store.listForBranch(run.branchId);
    return turns.some((turn) => turn.state === "queued");
  }

  /**
   * Unblocks branches held back by a failed job. A job that failed without
   * starting a turn is retried while its branch still has a queued turn,
   * because that turn has not executed. Otherwise the job is removed: there
   * is nothing left for it to start.
   */
  async function unblockThreads() {
    for (const key of await boss.getBlockedKeys(runQueue)) {
      for (const job of await boss.findJobs<{ runId?: unknown }>(runQueue, {
        key,
      })) {
        if (job.state !== "failed") continue;
        const parsed = runJobSchema.safeParse(job.data);
        const run = parsed.success
          ? await store.get(parsed.data.runId.toLowerCase())
          : null;
        if (run && (await branchHasQueuedTurn(run))) {
          await boss.retry(runQueue, job.id);
          log({ event: "founderos_run_job_requeued", runId: run.id });
        } else {
          await boss.deleteJob(runQueue, job.id);
          log({
            event: "founderos_run_job_cleared",
            ...(run ? { runId: run.id, state: run.state } : {}),
          });
        }
      }
    }
  }

  async function reconcile() {
    const reconciled = await store.reconcileAbandoned();
    for (const runId of reconciled) {
      log({ event: "founderos_run_reconciled", runId, state: "interrupted" });
    }
    await unblockThreads();
    return reconciled;
  }

  /** Asks the provider to stop without waiting for it; the provider never delays the deadline. */
  function requestProviderStop(run: ActiveRun, intent: TerminationIntent) {
    if (!run.provider) return;
    void run.provider
      .cancel(run.identity)
      .then((outcome) =>
        log({
          event: "founderos_run_stop_requested",
          runId: run.runId,
          detail: `${intent}:${outcome.status}`,
        }),
      )
      .catch((error: unknown) =>
        logFailure("founderos_run_stop_failed", error, run.runId),
      );
  }

  /** Starts the stop deadline, then asks the provider to stop. Aborts when the deadline passes. */
  function stop(run: ActiveRun, intent: TerminationIntent) {
    if (run.stopping) return;
    run.stopping = intent;
    const timer = setTimeout(() => run.controller.abort(), stopGraceMs);
    void run.done.finally(() => clearTimeout(timer));
    requestProviderStop(run, intent);
  }

  /** Why a run must not start now. A shutdown counts before it is recorded. */
  const stopReason = (run: ActiveRun): TerminationIntent | null =>
    run.stopping ?? (stopping ? "worker_shutdown" : null);

  /** Records why before stopping the provider, which stops even if that fails. */
  async function stopForShutdown(run: ActiveRun) {
    try {
      await store.requestTermination(run.runId, "worker_shutdown");
    } catch (error) {
      logFailure("founderos_run_stop_not_recorded", error, run.runId);
    }
    stop(run, "worker_shutdown");
  }

  /**
   * Appends a terminal event written by the supervisor, if the run is still
   * ours. `unstarted` only when no provider process was started for the run.
   */
  async function finish(
    run: ActiveRun,
    terminal: Parameters<typeof supervisorEvent>[1],
    source: "supervisor" | "unstarted" = "supervisor",
  ) {
    const outcome = await store.append(
      run.runId,
      ownerId,
      supervisorEvent(run.identity, terminal),
      source,
    );
    if (outcome.status !== "appended") {
      log({
        event: "founderos_run_finish_rejected",
        runId: run.runId,
        detail: outcome.reason,
      });
    }
  }

  /** Ends a run that must stop before its provider was called. */
  async function finishUnstarted(
    run: ActiveRun,
    intent: TerminationIntent | null,
  ) {
    await finish(
      run,
      {
        type: "run.interrupted",
        cause:
          intent === "owner_cancel"
            ? "cancel_requested"
            : "provider_disconnected",
        sideEffects: "none",
      },
      "unstarted",
    );
  }

  /**
   * Ends a run that was stopped while its sandbox was prepared. Reads the
   * recorded intent, because the renewal timer may not have seen it yet.
   */
  async function stoppedBeforeStart(run: ActiveRun): Promise<boolean> {
    const lease = await store.renewLease(run.runId, ownerId, leaseMs);
    const intent =
      (lease.status === "renewed" ? lease.terminationIntent : null) ??
      stopReason(run);
    if (lease.status === "renewed" && !intent && !run.controller.signal.aborted)
      return false;
    await finishUnstarted(run, intent);
    return true;
  }

  async function execute(
    claimed: RunRecord,
    run: ActiveRun,
    request: Parameters<AgentProvider["execute"]>[0],
    owner: Extract<ClaimOutcome, { status: "claimed" }>["owner"],
  ) {
    const provider = run.provider;
    if (!provider) {
      await finish(
        run,
        {
          type: "run.failed",
          error: runError(
            "This worker has no adapter for the run's provider. Nothing was sent to a provider.",
          ),
          sideEffects: "none",
        },
        "unstarted",
      );
      return;
    }
    // Checked again here: nothing outside this workspace reaches a provider.
    if (!(await store.inWorkspace(claimed.id, workspaceId))) {
      await finish(
        run,
        {
          type: "run.failed",
          error: runError(
            "The run's project could not be verified. Nothing was sent to a provider.",
            "policy_blocked",
          ),
          sideEffects: "none",
        },
        "unstarted",
      );
      return;
    }
    try {
      await prepareSandbox({ ...request, branchId: claimed.branchId });
    } catch (error) {
      if (await stoppedBeforeStart(run)) return;
      logFailure("founderos_run_sandbox_failed", error, run.runId);
      await finish(
        run,
        {
          type: "run.failed",
          error: runError(
            "The sandbox folder for this branch could not be prepared safely. Check the sandboxes folder beside the workspace. Nothing was sent to a provider.",
          ),
          sideEffects: "none",
        },
        "unstarted",
      );
      return;
    }
    if (await stoppedBeforeStart(run)) return;
    // Documents are checked and read now, just before the provider starts.
    const context = await assembleContext(db, {
      runId: claimed.id,
      workspaceDir: options.workspaceDir,
      prompt: request.prompt,
      hasHistory:
        request.providerSessionId === undefined &&
        claimed.historyMessageIds.length > 0,
      ...(request.providerSessionId === undefined || claimed.branchId === null
        ? {}
        : {
            session: {
              branchId: claimed.branchId,
              providerSessionId: request.providerSessionId,
            },
          }),
    });
    const research =
      claimed.agentVersionId === RESEARCH_AGENT_VERSION
        ? options.research
        : undefined;
    // A reply can hold text from outside, so a document that ever took one in
    // is no part of the plan.
    const notOwn =
      research && context.status === "ready"
        ? await textNotOwn(
            db,
            context.documents.map((one) => one.documentId),
          )
        : new Set<string>();
    // The owner may have turned research off while the turn waited.
    const allowed = !research || (await researchAllowed(db, request.projectId));
    // Nothing may be awaited between this and the provider call.
    const settled = await settleContext(db, {
      runId: claimed.id,
      ownerId,
      outcome: context.outcome,
      stopping: stopReason(run),
    });
    // A stop that came meanwhile may be known here only.
    const intent =
      settled.status === "stopped" ? settled.intent : stopReason(run);
    if (settled.status === "stopped" || intent) {
      await finishUnstarted(run, intent);
      return;
    }
    if (context.status === "refused") {
      await finish(
        run,
        {
          type: "run.failed",
          error: runError(
            `${contextRefusals[context.reason]} Nothing was sent to a provider.`,
            "policy_blocked",
          ),
          sideEffects: "none",
        },
        "unstarted",
      );
      return;
    }
    if (!allowed) {
      await finish(
        run,
        {
          type: "run.failed",
          error: runError(
            "Web research was turned off for this project before the turn started. Nothing was sent to a provider.",
            "policy_blocked",
          ),
          sideEffects: "none",
        },
        "unstarted",
      );
      return;
    }
    // Research is given the earlier assessment apart from the documents, with
    // its sources, because it writes the next version of it.
    const record = research && (await researchRecord(db, request.projectId));
    const earlier =
      record &&
      context.documents.find((one) => one.documentId === record.documentId);
    request = {
      ...request,
      prompt: earlier
        ? renderContextPrompt(
            context.documents.filter((one) => one !== earlier),
            request.prompt,
            claimed.historyMessageIds.length > 0,
          )
        : context.prompt,
    };
    const own = context.documents.filter((one) => !notOwn.has(one.documentId));
    const signal = run.controller.signal;
    let started: Awaited<ReturnType<AgentProvider["execute"]>> | "aborted";
    try {
      started = await raceAbort(
        research
          ? research.research(
              request,
              {
                planPrompt: renderContextPrompt(own, owner.prompt),
                own: {
                  request: owner.request,
                  earlierMessages: owner.earlierMessages,
                  titles: own.map((one) => one.title),
                  documents: own.map((one) => one.text),
                },
                ...(earlier && {
                  // Without the earlier findings its questions are open again.
                  researched: await researchedPlans(
                    db,
                    request.projectId,
                    record.documentId,
                  ),
                  earlier: {
                    // The front matter stays the owner's through every update,
                    // so no link in it came from a search.
                    text: documentBody(earlier.text),
                    unchanged: record.written.has(textHash(earlier.text)),
                  },
                }),
              },
              signal,
            )
          : request.providerSessionId === undefined
            ? provider.execute(request, signal)
            : provider.resume(request, signal),
        signal,
      );
    } catch (error) {
      logFailure("founderos_run_start_failed", error, run.runId);
      started = "aborted";
    }
    if (started === "aborted") {
      // The provider failed or was stopped before it started; it may have begun work.
      await finish(run, {
        type: "run.interrupted",
        cause:
          run.stopping === "owner_cancel"
            ? "cancel_requested"
            : "provider_disconnected",
        sideEffects: "unknown",
      });
      return;
    }
    if (started.status !== "started") {
      if (started.status === "rejected" && started.noProcess && run.stopping) {
        await finishUnstarted(run, run.stopping);
        return;
      }
      await finish(
        run,
        {
          type: "run.failed",
          error:
            started.status === "rejected"
              ? started.error
              : runError(
                  `The provider cannot run this request: ${started.detail}`,
                ),
          sideEffects: "none",
        },
        started.status === "rejected" && started.noProcess
          ? "unstarted"
          : "supervisor",
      );
      return;
    }

    const iterator = started.events[Symbol.asyncIterator]();
    let terminated = false;
    try {
      for (;;) {
        const next = await raceAbort(iterator.next(), signal);
        if (next === "aborted" || next.done) break;
        const event: AgentEvent = next.value;
        const outcome = await store.append(claimed.id, ownerId, event);
        if (outcome.status === "appended") {
          run.identity = {
            ...run.identity,
            ...(event.providerSessionId === undefined
              ? {}
              : { providerSessionId: event.providerSessionId }),
            ...(event.providerTurnId === undefined
              ? {}
              : { providerTurnId: event.providerTurnId }),
          };
          if (isTerminalEvent(event)) {
            terminated = true;
            break;
          }
          continue;
        }
        if (outcome.reason === "not_owner" || outcome.reason === "not_active") {
          // Another worker reconciled the run, or it was settled: stop without writing.
          log({
            event: "founderos_run_ownership_lost",
            runId: claimed.id,
            detail: outcome.reason,
          });
          terminated = true;
          run.controller.abort();
          requestProviderStop(run, "contract_violation");
          break;
        }
        // The event breaks the contract. Record why before stopping the provider.
        log({
          event: "founderos_run_contract_violation",
          runId: claimed.id,
          detail: outcome.reason,
        });
        await store.requestTermination(claimed.id, "contract_violation");
        run.stopping = "contract_violation";
        run.controller.abort();
        requestProviderStop(run, "contract_violation");
        await finish(run, {
          type: "run.failed",
          error: runError(
            "The provider sent an event that breaks the run contract. The run was stopped.",
            "invalid_payload",
          ),
          sideEffects: "unknown",
        });
        terminated = true;
        break;
      }
    } catch (error) {
      logFailure("founderos_run_stream_failed", error, run.runId);
    } finally {
      void iterator.return?.().catch(() => undefined);
    }
    if (!terminated && !run.expired) {
      // The stream ended or was aborted without a terminal event.
      await finish(run, {
        type: "run.interrupted",
        cause:
          run.stopping === "owner_cancel"
            ? "cancel_requested"
            : "provider_disconnected",
        sideEffects: "unknown",
      });
    }
    if (research) await saveResearch();
  }

  let saving: Promise<void> = Promise.resolve();
  /**
   * Saves finished assessments. What cannot be saved now is tried again after
   * the next research run and when the worker starts.
   */
  function saveResearch() {
    const work = async () => {
      try {
        for (const { runId, outcome } of (await options.saveResearch?.()) ?? [])
          log({
            event: "founderos_research_saved",
            runId,
            detail: outcome.ok ? outcome.state : outcome.code,
          });
      } catch (error) {
        logFailure("founderos_research_save_failed", error);
      }
    };
    saving = saving.then(work);
    return saving;
  }

  /**
   * Ends a run whose approval expired while it waited, whichever provider it
   * uses. The terminal event is written before the provider is stopped, so
   * nothing the provider says afterwards changes the result. Returns whether
   * the run had an expired approval.
   */
  async function settleExpiry(run: ActiveRun): Promise<boolean> {
    if (run.expired) return true;
    if (run.stopping) return false;
    const records = await approvals.listForRun(run.runId);
    if (!records.some((record) => record.state === "expired")) return false;
    // The read above takes no locks; only the locked check decides.
    const expired = await approvals.expireDue(run.runId);
    if (expired.length === 0) return false;
    const envelope = {
      ...run.identity,
      contractVersion: CONTRACT_VERSION,
      timestamp: new Date().toISOString(),
    };
    for (const record of expired) {
      // Refused when the stream holds no open request for it; the run ends anyway.
      await store.append(
        run.runId,
        ownerId,
        {
          ...envelope,
          type: "approval.resolved",
          payload: {
            approvalId: record.id,
            outcome: "expired",
            resolvedBy: "policy",
          },
        },
        "supervisor",
      );
    }
    await finish(run, {
      type: "run.interrupted",
      cause: "timeout",
      sideEffects: "unknown",
    });
    run.expired = true;
    run.stopping = "contract_violation";
    log({ event: "founderos_approval_expired", runId: run.runId });
    requestProviderStop(run, "contract_violation");
    run.controller.abort();
    return true;
  }

  let expiring = false;
  /** Separate from delivery, so a provider slow to take a decision delays no expiry. */
  async function expireAll() {
    if (expiring) return;
    expiring = true;
    try {
      await Promise.all(
        [...active.values()].map((run) =>
          settleExpiry(run).catch((error: unknown) =>
            logFailure("founderos_approval_check_failed", error, run.runId),
          ),
        ),
      );
    } finally {
      expiring = false;
    }
  }

  /** The owner's decision as recorded, for delivery. Never built from browser input. */
  async function recordedDecision(
    record: ApprovalRecord,
  ): Promise<ApprovalDecision | null> {
    const decided = (await approvals.trace(record.id)).find(
      (entry) => entry.toState === record.storedState,
    );
    if (!decided) return null;
    return {
      contractVersion: CONTRACT_VERSION,
      runId: record.runId,
      ...(record.providerSessionId === undefined
        ? {}
        : { providerSessionId: record.providerSessionId }),
      ...(record.providerTurnId === undefined
        ? {}
        : { providerTurnId: record.providerTurnId }),
      approvalId: record.id,
      providerRequestId: record.providerRequestId,
      actionHash: record.actionHash,
      decision: record.storedState === "approved" ? "approve_once" : "deny",
      decidedAt: decided.recordedAt,
    };
  }

  /**
   * Records the pending stop, then stops the provider. If recording fails,
   * the stop stays pending and the next poll retries it. The decision itself
   * is never sent again.
   */
  async function recordPendingStop(run: ActiveRun) {
    if (!run.pendingStop) return;
    try {
      await store.requestTermination(run.runId, "contract_violation");
    } catch (error) {
      logFailure("founderos_approval_stop_failed", error, run.runId);
      return;
    }
    run.pendingStop = false;
    stop(run, "contract_violation");
  }

  /** Stops a run whose decision cannot be delivered: the provider would wait on it forever. */
  async function failClosed(
    run: ActiveRun,
    approvalId: string,
    detail: string,
  ) {
    run.delivered.add(approvalId);
    run.pendingStop = true;
    log({
      event: "founderos_approval_delivery_failed",
      runId: run.runId,
      detail,
    });
    await recordPendingStop(run);
  }

  /**
   * Delivers recorded owner decisions to the provider of each run this
   * worker owns. One worker owns a run for its whole life, and the
   * transaction that ends a run revokes its open approvals, so tracking
   * deliveries in memory delivers each decision at most once per run.
   */
  async function deliverDecisions(run: ActiveRun) {
    if (run.pendingStop) {
      await recordPendingStop(run);
      return;
    }
    if (!run.provider || run.stopping) return;
    for (const record of await approvals.listForRun(run.runId)) {
      // Once a stop is scheduled, no further decision is sent, even in this poll.
      if (run.stopping || run.pendingStop) return;
      if (run.delivered.has(record.id)) continue;
      // Only decided approvals are delivered. An approved one that expired before delivery is not.
      if (record.state !== "approved" && record.state !== "denied") continue;
      const decision = await recordedDecision(record);
      if (!decision) continue;
      let outcome: Awaited<ReturnType<AgentProvider["respondToApproval"]>>;
      try {
        outcome = await run.provider.respondToApproval(
          toApprovalRequestedEvent(record),
          decision,
        );
      } catch (error) {
        logFailure("founderos_approval_send_failed", error, run.runId);
        outcome = {
          status: "delivery_unknown",
          identity: run.identity,
          approvalId: record.id,
          error: runError("The provider failed while receiving a decision."),
        };
      }
      if (outcome.status === "delivered") {
        run.delivered.add(record.id);
        log({
          event: "founderos_approval_delivered",
          runId: run.runId,
          detail: decision.decision,
        });
      } else if (
        outcome.status === "rejected" &&
        outcome.reason === "withdrawn"
      ) {
        // Nothing waits for an answer any more, and the run goes on.
        run.delivered.add(record.id);
      } else {
        // A decision refused because the approval expired is not a broken provider.
        if (await settleExpiry(run)) return;
        // Rejected, unsupported or possibly received: never guess, stop the run.
        await failClosed(
          run,
          record.id,
          outcome.status === "rejected"
            ? `rejected:${outcome.reason}`
            : outcome.status,
        );
        return;
      }
    }
  }

  /** Guarded per run, so a delivery that does not settle holds back no other run. */
  async function deliver(run: ActiveRun) {
    if (run.delivering) return;
    run.delivering = true;
    try {
      await deliverDecisions(run);
    } catch (error) {
      logFailure("founderos_approval_check_failed", error, run.runId);
    } finally {
      run.delivering = false;
    }
  }

  async function handle(jobRunId: string): Promise<RunJobOutput> {
    // Leave the job for the next worker rather than start a run that would be stopped at once.
    if (stopping) throw new Error("run_worker_stopping");
    const claimNext = async () =>
      store.claim(
        jobRunId,
        ownerId,
        leaseMs,
        workspaceId,
        await turnsWithoutJob(jobRunId),
      );
    let claim = await claimNext();
    if (claim.status === "busy") {
      // The run it waits for may be abandoned; settle it and try once more.
      await reconcile();
      claim = await claimNext();
      if (claim.status === "busy") throw new Error("run_thread_busy");
    }
    switch (claim.status) {
      case "rejected":
        return {
          outcome: "rejected",
          code: "invalid_run_job",
          runId: jobRunId,
        };
      case "not_found":
        return { outcome: "rejected", code: "run_not_found", runId: jobRunId };
      case "not_queued":
        // No queued turn is left on the branch: a duplicate or late delivery. No run executes twice.
        log({
          event: "founderos_run_duplicate_delivery",
          runId: jobRunId,
          state: claim.state,
        });
        return { outcome: "duplicate", runId: jobRunId, state: claim.state };
      case "refused":
        // The run stays queued and so does its job. A completed job would leave
        // the run waiting until the branch's next job started it.
        log({
          event: "founderos_run_refused",
          runId: jobRunId,
          detail: claim.reason,
        });
        throw new Error("run_refused");
    }

    // The branch's earliest queued turn, which may not be the job's own run.
    const claimed = claim.run;
    const runId = claimed.id;
    let markDone: () => void = () => {};
    const run: ActiveRun = {
      runId,
      provider:
        claimed.agentVersionId === RESEARCH_AGENT_VERSION
          ? claimed.providerId === options.research?.providerId
            ? options.research
            : undefined
          : providers.get(claimed.providerId),
      identity: runIdentity(claimed),
      stopping: null,
      controller: new AbortController(),
      done: new Promise<void>((resolve) => {
        markDone = resolve;
      }),
      delivered: new Set(),
      delivering: false,
      pendingStop: false,
      expired: false,
    };
    active.set(runId, run);
    log({
      event: "founderos_run_started",
      runId,
      detail: `native_session:${claim.nativeSession.status}`,
    });

    let renewedAt = Date.now();
    // Whether the last renewal failed or has not answered yet.
    let unrenewed = false;
    const renewal = setInterval(() => {
      // Cut off from the database, the lease lapses and another worker marks
      // the run interrupted. Its provider must stop before that. After a
      // pause or sleep, the renewal is tried first: the lease rules decide.
      // The limit is half an interval before the last tick that is in time, so
      // that a tick a moment early still counts.
      if (unrenewed && Date.now() - renewedAt >= leaseMs - 1.5 * renewMs)
        run.controller.abort();
      const sentAt = Date.now();
      unrenewed = true;
      void store
        .renewLease(runId, ownerId, leaseMs)
        .then((lease) => {
          if (lease.status === "renewed") {
            renewedAt = sentAt;
            unrenewed = false;
          }
          if (lease.status === "lost") {
            run.controller.abort();
            return;
          }
          if (lease.terminationIntent && !run.stopping) {
            stop(run, lease.terminationIntent);
          }
        })
        .catch((error: unknown) =>
          logFailure("founderos_run_lease_renew_failed", error, runId),
        );
    }, renewMs);
    try {
      // A shutdown that began during the claim did not see this run.
      if (stopping) await stopForShutdown(run);
      await execute(claimed, run, claim.request, claim.owner);
    } finally {
      clearInterval(renewal);
      active.delete(runId);
      markDone();
    }
    const final = await store.get(runId);
    const state = final?.state ?? claimed.state;
    log({ event: "founderos_run_finished", runId, state });
    return { outcome: "completed", runId, state };
  }

  await ensureRunQueue(boss);
  await reconcile();
  const reconciler = setInterval(() => {
    void reconcile().catch((error: unknown) =>
      logFailure("founderos_run_reconcile_failed", error),
    );
  }, reconcileMs);
  const approvalPoller = setInterval(() => {
    if (active.size === 0) return;
    void expireAll();
    for (const run of active.values()) void deliver(run);
  }, approvalPollMs);

  const workId = await boss.work<{ runId: string }, RunJobOutput>(
    runQueue,
    {
      pollingIntervalSeconds: 1,
      localConcurrency: concurrency,
    },
    async ([job]) => {
      const parsed = runJobSchema.safeParse(job?.data);
      if (!parsed.success)
        return { outcome: "rejected", code: "invalid_run_job" };
      try {
        return await handle(parsed.data.runId.toLowerCase());
      } catch (error) {
        const expected =
          error instanceof Error &&
          (error.message === "run_thread_busy" ||
            error.message === "run_refused" ||
            error.message === "run_worker_stopping");
        log({
          event: "founderos_run_job_failed",
          runId: parsed.data.runId,
          detail: expected ? error.message : causeCode(error),
        });
        // pg-boss stores thrown errors in job output, so strip the original details.
        const failure = new Error(expected ? error.message : "run_job_failed");
        failure.stack = undefined;
        throw failure;
      }
    },
  );

  // Assessments whose save a crash cut off. Runs do not wait for it.
  void saveResearch();

  return {
    ownerId,
    /** Runs this worker is executing now. */
    activeRuns: () => [...active.keys()],
    reconcile,
    /**
     * Stops taking runs, records a shutdown intent on each active run, asks
     * its provider to stop, and waits for the runs to end.
     */
    stop() {
      stopped ??= shutdown();
      return stopped;
    },
  };

  async function shutdown() {
    stopping = true;
    clearInterval(reconciler);
    clearInterval(approvalPoller);
    await boss.offWork(runQueue, { id: workId, wait: false });
    const running = [...active.values()];
    await Promise.all(running.map(stopForShutdown));
    await Promise.all(running.map((run) => run.done));
    await saving;
  }
}

export type RunSupervisor = Awaited<ReturnType<typeof startRunSupervisor>>;
