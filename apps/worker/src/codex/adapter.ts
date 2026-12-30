import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  toApprovalRequestedEvent,
  type ApprovalStore,
} from "@founderos/agents";
import {
  CONTRACT_VERSION,
  UNKNOWN_USAGE,
  agentRequestSchema,
  approvalDecisionSchema,
  billingStatusAfterError,
  approvalDenyOnlyReason,
  buildApprovalPreview,
  captureFileChanges,
  checkApprovalBinding,
  checkCodexRequest,
  classifyCodexError,
  codexFailureSentences,
  codexAppServerDeclaration,
  codexChatRefusal,
  codexReadIsolation,
  codexRuntimeVersion,
  type CodexReadIsolation,
  codexApprovalKind,
  codexApprovalResponse,
  codexFailClosedApproval,
  codexTokenUsage,
  encodeCodexRequestId,
  idSchema,
  isTerminalEvent,
  parseAgentEvent,
  readCodexErrorInfo,
  type AgentEvent,
  type AgentProvider,
  type AgentRequest,
  type ApprovalDecision,
  type ApprovalRequestedEvent,
  type BillingStatus,
  type CapturedAction,
  type CapturedFile,
  type ProviderError,
  type PlanAccessResult,
  type PlanConnectionClassification,
  type ProviderHealth,
  type RunIdentity,
  type RunStartOutcome,
  type Usage,
} from "@founderos/providers";
import {
  codexConfigurationRefusal,
  codexThreadParams,
  dedicatedCredentialKey,
  hasDedicatedCredentials,
  initializeAppServer,
  object,
  openAppServer,
  type CodexProcessConfig,
} from "./process.js";
import {
  CodexLeftoverError,
  endLeftoverTrees,
  processTreeDir,
} from "./process-tree.js";
import { RUN_LEASE_MS } from "../lease.js";
import { RpcError, RpcTimeoutError, type RpcId } from "./rpc.js";

type Config = CodexProcessConfig & {
  billingMode: "plan" | "api";
  /**
   * FounderOS's own Sign in with ChatGPT connection.
   * When set in plan mode, spawns use the plan token instead of native
   * Codex sign-in. The worker constructs this from the plan store.
   */
  resolvePlanAccessToken?: () => Promise<PlanAccessResult>;
  approvals: Pick<ApprovalStore, "request" | "get" | "consume" | "revoke">;
  /** How long a successful health probe may be reused. Defaults to 30s. */
  healthCacheMs?: number;
  /** The recorded verification that turns need. Only tests pass another one. */
  readIsolation?: CodexReadIsolation;
};
type Frame = { method: string; params: unknown; id?: RpcId };
type Pending = {
  id: RpcId;
  event: ApprovalRequestedEvent;
  decision?: ApprovalDecision["decision"];
  busy: boolean;
  /** For a file change: the item whose captured changes were hashed. */
  itemKey?: string;
};
type Run = {
  identity: RunIdentity;
  projectId: string;
  /** Aborted once its process is being ended, or may no longer start. */
  signal: AbortSignal;
  cancel: () => Promise<boolean>;
  respond: AgentProvider["respondToApproval"];
};

const providerId = "codex-app-server";
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
const MAX_APPROVAL_MS = 5 * 60_000;
const DEFAULT_HEALTH_CACHE_MS = 30_000;
const MAX_HEALTH_CACHE_MS = 300_000;

function error(code: ProviderError["code"], message: string): ProviderError {
  return {
    code,
    message,
    retryable: false,
    providerCode: null,
    retryAfter: null,
  };
}

/** A failure Codex reported: the sentence of its code, never native text. */
function nativeError(info: unknown) {
  const result = classifyCodexError({
    ...readCodexErrorInfo(info),
    message: "Codex turn failed.",
  });
  return result.code === "unknown"
    ? { ...result, providerCode: null }
    : { ...result, message: codexFailureSentences[result.code] };
}

function requestError(cause: unknown) {
  if (cause instanceof RpcError) {
    const normalized = nativeError(object(cause.data).codexErrorInfo);
    if (normalized.code !== "unknown") return normalized;
    return cause.code === -32600 || cause.code === -32602
      ? error("invalid_request", "Codex refused the request.")
      : error("unknown", "Codex refused the request.");
  }
  if (cause instanceof RpcTimeoutError)
    return error(
      "temporarily_unavailable",
      "Codex did not respond before the request deadline.",
    );
  return error(
    "temporarily_unavailable",
    "The Codex App Server connection ended.",
  );
}

function identifier(value: unknown): string | undefined {
  const parsed = idSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// Stable object key order, so equal actions have equal text and hashes.
function canonical(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = object(value);
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The opaque tool ID stored and shown for a native item: stable within a run,
 * different between runs, and the native ID cannot be read from it.
 */
function toolCallId(runId: string, itemId: unknown) {
  if (typeof itemId !== "string") throw new Error("Invalid Codex item ID.");
  return `tool_${sha256(JSON.stringify([runId, itemId]))}`;
}

function modelName(value: unknown) {
  return typeof value === "string" && /^[\w.:/-]{1,100}$/.test(value)
    ? value
    : null;
}

/** A folder by its resolved path and, when it is another, the configured one. */
function bothNames(folder: string, configured?: string) {
  const resolve = (path: string) => {
    try {
      return realpathSync.native(path);
    } catch {
      return path;
    }
  };
  const resolved = resolve(folder);
  const names = new Set([folder, resolved]);
  if (configured && resolve(configured) === resolved) names.add(configured);
  return [...names];
}

/** The same directory, also when the runtime resolved a symbolic link. */
function samePath(reported: string, requested: string) {
  if (reported === requested) return true;
  try {
    return realpathSync(reported) === realpathSync(requested);
  } catch {
    return false;
  }
}

/**
 * Whether the runtime reports exactly the restriction that was asked for: the
 * profile, the run directory as the only root, and no writes or network.
 */
function confirmsReadProfile(
  thread: Record<string, unknown>,
  profile: string,
  sandboxDir: string,
) {
  const active = object(thread.activePermissionProfile);
  const sandbox = object(thread.sandbox);
  const roots = thread.runtimeWorkspaceRoots;
  return (
    active.id === profile &&
    active.extends == null &&
    sandbox.type === "readOnly" &&
    sandbox.networkAccess === false &&
    Array.isArray(roots) &&
    roots.length === 1 &&
    typeof roots[0] === "string" &&
    samePath(roots[0], sandboxDir)
  );
}

export function createCodexAdapter(config: Config): AgentProvider {
  const active = new Map<string, Run>();
  // Each marker in a preview stands for one folder, under both its names.
  const environmentCodexHome = process.env.CODEX_HOME;
  const previewRoots = {
    home: bothNames(homedir()),
    providerHome: bothNames(config.codexHome, process.env.FOUNDEROS_CODEX_HOME),
    processHome: bothNames(
      config.home,
      process.env.FOUNDEROS_CODEX_ISOLATED_HOME,
    ),
    environmentCodexHome:
      environmentCodexHome && isAbsolute(environmentCodexHome)
        ? bothNames(environmentCodexHome)
        : [],
  };
  const nativeThreads = new Set<string>();
  let billing: BillingStatus = "unknown";
  // Billing is tied to the credential session it was observed under; a
  // ready-to-ready replacement (new sign-in) must not inherit "active".
  let billingCredentialKey: string | null = null;
  // Monotonic counter, incremented every time an adverse billing status is
  // recorded from direct evidence (a run's billing error or a signed-out
  // account read). A run captures it when its turn starts; see the
  // completion path for how recovery to `active` is gated on it.
  let billingEvidence = 0;

  function isBillingBlocker(status: BillingStatus): boolean {
    return (
      status === "sign_in_required" ||
      status === "consent_required" ||
      status === "not_eligible" ||
      status === "usage_limited"
    );
  }

  // Record an adverse status from direct evidence. A generic
  // temporarily_unavailable never replaces a specific blocker (a timeout is
  // weaker evidence than a reported usage limit), but the evidence counter
  // still advances so a completion from a turn started earlier cannot clear
  // the blocker it does not mention.
  function recordBilling(status: BillingStatus) {
    billingEvidence++;
    if (status === "temporarily_unavailable" && isBillingBlocker(billing))
      return;
    billing = status;
  }

  // A successful account read proves sign-in and basic reachability only. It
  // clears sign_in_required and temporarily_unavailable, and never a
  // specific blocker: consent, eligibility and usage limits are checks the
  // probe does not perform.
  function probeSignedIn() {
    if (billing === "sign_in_required" || billing === "temporarily_unavailable")
      billing = "unknown";
  }
  const method = config.billingMode === "plan" ? "chatgpt" : "api_key";
  const healthCacheMs =
    config.healthCacheMs === undefined ||
    !Number.isFinite(config.healthCacheMs) ||
    config.healthCacheMs < 0
      ? DEFAULT_HEALTH_CACHE_MS
      : Math.min(config.healthCacheMs, MAX_HEALTH_CACHE_MS);
  let cachedHealth:
    | {
        result: ProviderHealth;
        credentialKey: string | null;
        expiresAt: number;
      }
    | undefined;
  let healthProbe: Promise<ProviderHealth> | undefined;
  let healthProbeKey: string | null | undefined;

  // Billing is shared with run outcomes, so a reused result still reports the
  // latest billing status instead of the value frozen at probe time.
  function healthSnapshot(result: ProviderHealth): ProviderHealth {
    return {
      ...result,
      auth: { ...result.auth },
      billing: { ...result.billing, status: billing },
    };
  }

  type SpawnPlan =
    | { mode: "native"; config: CodexProcessConfig }
    | { mode: "plan"; config: CodexProcessConfig; credentialKey: string }
    | { mode: "blocked"; classification: PlanConnectionClassification };

  /**
   * Resolve credentials before spawning. In plan mode with a FounderOS plan
   * connection, the spawn carries the plan token and no native account is
   * expected. A blocked classification refuses the turn and sets billing
   * honestly; it never falls back to native sign-in or API billing.
   */
  async function spawnPlan(): Promise<SpawnPlan> {
    if (!config.resolvePlanAccessToken || config.billingMode !== "plan") {
      return { mode: "native", config };
    }
    const result = await config.resolvePlanAccessToken();
    if (result.status === "ready") {
      if (
        billingCredentialKey !== null &&
        billingCredentialKey !== result.credentialKey
      ) {
        billing = "unknown";
      }
      billingCredentialKey = result.credentialKey;
      probeSignedIn();
      return {
        mode: "plan",
        config: { ...config, planAccessToken: result.accessToken },
        credentialKey: result.credentialKey,
      };
    }
    recordBilling(result.classification.billingStatus);
    billingCredentialKey = result.credentialKey;
    return { mode: "blocked", classification: result.classification };
  }

  /**
   * Record a run's adverse billing outcome only for the credential
   * session that launched the run. A late failure from a previous
   * session must not mark its replacement limited before that
   * session's own turn runs. Native mode (key null) always applies.
   * Recording follows the shared evidence-counter rules.
   */
  function recordAttributedBilling(
    key: string | null,
    status: BillingStatus,
  ): void {
    if (key === null || key === billingCredentialKey) recordBilling(status);
  }

  function planBlockedError(
    classification: PlanConnectionClassification,
  ): ProviderError {
    switch (classification.billingStatus) {
      case "consent_required":
        return error(
          "plan_consent_required",
          "ChatGPT plan usage is not enabled for this connection. Sign in again and allow plan usage.",
        );
      case "not_eligible":
        return error(
          "not_eligible",
          "This account cannot use FounderOS plan sign-in.",
        );
      case "usage_limited":
        return error("usage_limit", "ChatGPT plan usage limit reached.");
      case "temporarily_unavailable":
        return error(
          "temporarily_unavailable",
          "ChatGPT plan connection is temporarily unavailable.",
        );
      default:
        return error(
          "auth_required",
          "Sign in to FounderOS with ChatGPT to use the plan.",
        );
    }
  }

  async function currentCredentialKey(): Promise<string | null> {
    if (config.resolvePlanAccessToken && config.billingMode === "plan") {
      return (await config.resolvePlanAccessToken()).credentialKey;
    }
    return dedicatedCredentialKey(config.codexHome);
  }

  async function probeHealth(): Promise<ProviderHealth> {
    let status: "healthy" | "unavailable" | "degraded" = "unavailable";
    let auth: "signed_in" | "signed_out" | "unknown" = "unknown";
    let message: string | null = null;
    const controller = new AbortController();
    try {
      const spawn = await spawnPlan();
      if (spawn.mode === "blocked") {
        auth = "signed_out";
      } else {
        await endLeftoverTrees(processTreeDir(config.codexHome));
        const { rpc } = openAppServer(spawn.config, controller.signal);
        await initializeAppServer(rpc, config.codexHome);
        auth =
          spawn.mode === "plan"
            ? "signed_in"
            : (await signedIn(rpc))
              ? "signed_in"
              : "signed_out";
        if (auth === "signed_in")
          message = await codexConfigurationRefusal(rpc, config.home);
        status = auth === "signed_in" && !message ? "healthy" : "degraded";
      }
    } catch {
      // A failed probe says nothing about billing, so it never overwrites a
      // status recorded by a run or an earlier probe.
    } finally {
      controller.abort();
    }
    return {
      contractVersion: CONTRACT_VERSION,
      providerId,
      status,
      checkedAt: new Date().toISOString(),
      runtimeVersion: null,
      auth: { status: auth, method },
      billing: {
        mode: config.billingMode,
        status: billing,
        resetsAt: null,
        usageSettingsUrl: null,
      },
      message,
    };
  }

  // One stat validates the cache: a replaced, refreshed or removed credential
  // file re-probes immediately instead of waiting out the TTL. Server-side
  // sign-in or billing changes are picked up at expiry, and a failed probe is
  // shared in-flight but never cached. An in-flight probe is shared only by
  // callers that observed the same credential state; a caller whose
  // credentials changed waits for it to settle, then re-evaluates.
  async function healthNow(): Promise<ProviderHealth> {
    const credentialKey = await currentCredentialKey();
    const cached = cachedHealth;
    if (
      cached &&
      cached.credentialKey === credentialKey &&
      Date.now() < cached.expiresAt
    ) {
      return healthSnapshot(cached.result);
    }
    if (healthProbe) {
      if (healthProbeKey === credentialKey) {
        return healthSnapshot(await healthProbe);
      }
      await healthProbe.catch(() => undefined);
      return healthNow();
    }
    healthProbeKey = credentialKey;
    healthProbe = probeHealth()
      .then((result) => {
        cachedHealth =
          result.status === "unavailable"
            ? undefined
            : {
                result,
                credentialKey,
                expiresAt: Date.now() + healthCacheMs,
              };
        return result;
      })
      .finally(() => {
        healthProbe = undefined;
        healthProbeKey = undefined;
      });
    return healthSnapshot(await healthProbe);
  }

  async function signedIn(rpc: ReturnType<typeof openAppServer>["rpc"]) {
    if (!(await hasDedicatedCredentials(config.codexHome))) {
      recordBilling("sign_in_required");
      return false;
    }
    const result = object(
      await rpc.request("account/read", { refreshToken: false }),
    );
    // Only the documented shape is sign-in evidence: `account` is null
    // (signed out) or an object with a string `type`, and
    // `requiresOpenaiAuth` is a boolean. Anything else is a malformed
    // response, not a sign-out — throw so it takes the failed-probe path
    // and leaves the recorded billing status untouched.
    const rawAccount = result.account;
    const accountValid =
      rawAccount === null ||
      (typeof rawAccount === "object" &&
        !Array.isArray(rawAccount) &&
        typeof object(rawAccount).type === "string");
    if (!accountValid || typeof result.requiresOpenaiAuth !== "boolean")
      throw new Error("Invalid account response.");
    const expected = config.billingMode === "plan" ? "chatgpt" : "apiKey";
    const matches =
      object(result.account).type === expected &&
      result.requiresOpenaiAuth === true;
    if (!matches) recordBilling("sign_in_required");
    else probeSignedIn();
    return matches;
  }

  async function start(
    request: AgentRequest,
    signal: AbortSignal,
    resume: boolean,
  ): Promise<RunStartOutcome> {
    const identity: RunIdentity = {
      runId: request.runId,
      ...(request.providerSessionId
        ? { providerSessionId: request.providerSessionId }
        : {}),
    };
    let runCredentialKey: string | null = null;
    // The plan token is in the Codex process, and an approved command runs
    // outside the sandbox, where it can read the token.
    let denyCommands = false;
    // Set once the turn is known to be alone on its thread, until a process may start.
    let noProcess = false;
    const reject = (failure: ProviderError): RunStartOutcome => ({
      status: "rejected",
      identity,
      error: failure,
      ...(noProcess ? { noProcess } : {}),
    });
    if (
      !agentRequestSchema.safeParse(request).success ||
      request.billingMode !== config.billingMode ||
      resume !== (request.providerSessionId !== undefined) ||
      active.has(request.runId) ||
      (request.providerSessionId !== undefined &&
        nativeThreads.has(request.providerSessionId))
    ) {
      return reject(
        error(
          "invalid_request",
          "Codex run configuration or identity is invalid.",
        ),
      );
    }
    const unsupported = checkCodexRequest(codexAppServerDeclaration, request);
    if (unsupported) return { ...unsupported, identity };
    if (signal.aborted)
      return reject(
        error("invalid_request", "The Codex run was stopped before launch."),
      );

    const frames: { frame: Frame; bytes: number }[] = [];
    let queuedBytes = 0;
    let wake: (() => void) | undefined;
    let closed = false;
    let ended = false;
    let expired = false;
    let cancellationRequested = false;
    let turnSent = false;
    let model = request.modelId ?? null;
    let billingEvidenceAtTurnStart = 0;
    let interrupt: Promise<boolean> | undefined;
    let interruptDeadline: NodeJS.Timeout | undefined;
    let usage: Usage = UNKNOWN_USAGE;
    let toolStarted = false;
    let outputBytes = 0;
    const streamedBytes = new Map<string, number>();
    const pathFragments = new Map<string, string>();

    function redactMessage(messageId: string, text: string, delta: boolean) {
      if (!delta) {
        pathFragments.delete(messageId);
        return text.replaceAll(config.codexHome, "[Codex home]");
      }
      const combined = ((pathFragments.get(messageId) ?? "") + text).replaceAll(
        config.codexHome,
        "[Codex home]",
      );
      // A stream chunk can end in the middle of the configured path.
      let trailing = Math.min(config.codexHome.length - 1, combined.length);
      while (
        trailing > 0 &&
        !combined.endsWith(config.codexHome.slice(0, trailing))
      )
        trailing--;
      if (trailing > 0) pathFragments.set(messageId, combined.slice(-trailing));
      else pathFragments.delete(messageId);
      return combined.slice(0, combined.length - trailing);
    }
    let toolCalls = 0;
    let failure: ProviderError | undefined;
    const pending = new Map<string, Pending>();
    const seenRequests = new Set<string>();
    const resolvedRequests = new Set<string>();
    // Changes by turn and item, as first announced. Null: no safe capture.
    const fileChanges = new Map<string, CapturedFile[] | null>();
    const itemKey = (turnId: unknown, itemId: unknown) =>
      JSON.stringify([turnId, itemId]);
    const controller = new AbortController();
    const processSignal = AbortSignal.any([signal, controller.signal]);
    const deadline = setTimeout(() => {
      expired = true;
      controller.abort();
    }, request.limits.maxDurationMs);
    function push(frame: Frame, bytes: number) {
      if (closed || ended) return;
      queuedBytes += bytes;
      if (queuedBytes > MAX_QUEUED_BYTES || frames.length >= 4096) {
        controller.abort();
        return;
      }
      frames.push({ frame, bytes });
      wake?.();
    }
    let connection: ReturnType<typeof openAppServer> | undefined;
    function cleanup() {
      clearTimeout(deadline);
      clearTimeout(interruptDeadline);
      ended = true;
      active.delete(request.runId);
      if (identity.providerSessionId)
        nativeThreads.delete(identity.providerSessionId);
      void connection?.close();
    }
    async function stopTurn() {
      if (!identity.providerTurnId || closed || ended || !connection)
        return false;
      const rpc = connection.rpc;
      interrupt ??= (async () => {
        try {
          await rpc.request("turn/interrupt", {
            threadId: identity.providerSessionId,
            turnId: identity.providerTurnId,
          });
          if (!ended && !closed)
            interruptDeadline = setTimeout(
              () => controller.abort(),
              config.timeoutMs ?? 10_000,
            );
          return true;
        } catch {
          controller.abort();
          return false;
        }
      })();
      return interrupt;
    }

    /**
     * Captures a file change as it arrives. A later announcement that differs
     * makes the item unsafe, and stops the turn if an approval was bound to it.
     */
    function captureChanges(method: string, params: Record<string, unknown>) {
      const item = object(params.item);
      const announced = method === "item/started" && item.type === "fileChange";
      if (!announced && method !== "item/fileChange/patchUpdated") return;
      if (params.threadId !== identity.providerSessionId) return;
      const key = itemKey(params.turnId, announced ? item.id : params.itemId);
      const changes = captureFileChanges(
        announced ? item.changes : params.changes,
      );
      if (!fileChanges.has(key)) {
        if (announced && fileChanges.size < 4096) fileChanges.set(key, changes);
        return;
      }
      const captured = fileChanges.get(key);
      if (captured && canonical(captured) === canonical(changes)) return;
      fileChanges.set(key, null);
      for (const entry of pending.values()) {
        if (entry.itemKey !== key) continue;
        failure = error(
          "policy_blocked",
          "Codex changed a file change after asking to approve it.",
        );
        void stopTurn();
      }
    }

    const binding = (event: ApprovalRequestedEvent) => ({
      ...identity,
      approvalId: event.payload.approvalId,
      providerRequestId: event.payload.providerRequestId,
      actionHash: event.payload.actionHash,
    });
    const run: Run = {
      identity,
      projectId: request.projectId,
      signal: processSignal,
      async cancel() {
        cancellationRequested = true;
        if (!turnSent) {
          controller.abort();
          return true;
        }
        // A cancellation can arrive before turn/start returns its native ID.
        return identity.providerTurnId ? stopTurn() : true;
      },
      async respond(event, decision) {
        const approvalId = event.payload.approvalId;
        const requestId = event.payload.providerRequestId;
        const entry = pending.get(requestId);
        const outcome = { approvalId, identity };
        const refuse = () =>
          ({
            ...outcome,
            status: "rejected",
            reason: resolvedRequests.has(requestId)
              ? "withdrawn"
              : "not_pending",
          }) as const;
        if (
          resolvedRequests.has(requestId) ||
          !entry ||
          entry.busy ||
          event.payload.approvalId !== entry.event.payload.approvalId ||
          event.payload.actionHash !== entry.event.payload.actionHash ||
          event.providerSessionId !== entry.event.providerSessionId ||
          event.providerTurnId !== entry.event.providerTurnId ||
          entry.decision ||
          (entry.itemKey !== undefined && !fileChanges.get(entry.itemKey)) ||
          closed ||
          ended ||
          cancellationRequested ||
          failure
        ) {
          return refuse();
        }
        const check = checkApprovalBinding(entry.event, decision, {
          now: new Date(),
          stillPending: true,
        });
        if (!approvalDecisionSchema.safeParse(decision).success || !check.ok) {
          return {
            ...outcome,
            status: "rejected",
            reason: check.ok ? "not_pending" : check.reason,
          };
        }
        const result = codexApprovalResponse(
          entry.event.payload.kind,
          decision.decision,
        );
        if (result.status !== "ok") return refuse();
        entry.busy = true;
        try {
          const record = await config.approvals.get(approvalId);
          if (resolvedRequests.has(requestId)) {
            return refuse();
          }
          if (decision.decision === "approve_once") {
            if (
              approvalDenyOnlyReason(entry.event.payload.preview) !== null ||
              record?.state !== "approved" ||
              (await config.approvals.consume(binding(entry.event))).status !==
                "consumed"
            ) {
              return refuse();
            }
          } else if (record?.state !== "denied") {
            return refuse();
          }
          // The approval may be used up by now. Only what this adapter has seen
          // can still hold the reply back: a stop that so far exists only in
          // the database does not.
          if (
            closed ||
            ended ||
            cancellationRequested ||
            failure ||
            resolvedRequests.has(requestId) ||
            (entry.itemKey !== undefined && !fileChanges.get(entry.itemKey)) ||
            pending.get(requestId) !== entry ||
            !connection
          ) {
            return refuse();
          }
          entry.decision = decision.decision;
          await connection.rpc.respond(entry.id, result.result);
          return {
            ...outcome,
            status: "delivered",
            decision: decision.decision,
          };
        } catch {
          controller.abort();
          return {
            ...outcome,
            status: "delivery_unknown",
            error: error(
              "temporarily_unavailable",
              "Codex approval delivery could not be confirmed.",
            ),
          };
        } finally {
          entry.busy = false;
        }
      },
    };
    active.set(request.runId, run);
    if (identity.providerSessionId)
      nativeThreads.add(identity.providerSessionId);

    function event(type: AgentEvent["type"], payload: unknown) {
      const parsed = parseAgentEvent({
        ...identity,
        contractVersion: CONTRACT_VERSION,
        timestamp: new Date().toISOString(),
        type,
        payload,
      });
      if (!parsed.ok) throw new Error("Invalid normalized Codex event.");
      return parsed.event;
    }

    async function* events() {
      const watching = new AbortController();
      /**
       * Stops the turn when an open approval was revoked or is gone, since
       * nothing would ever answer it. Decisions are delivered, and expiry is
       * settled, by the run supervisor alone.
       */
      async function watchApprovals() {
        while (!closed && !ended && !watching.signal.aborted) {
          await delay(250, undefined, { signal: watching.signal });
          for (const [requestId, entry] of pending) {
            if (entry.decision || entry.busy) continue;
            const record = await config.approvals.get(
              entry.event.payload.approvalId,
            );
            // Codex may have withdrawn the request during the read above.
            if (resolvedRequests.has(requestId)) continue;
            if (record === null || record.state === "revoked") {
              failure = error(
                "policy_blocked",
                "The Codex approval is no longer available.",
              );
              await stopTurn();
            }
          }
        }
      }
      void watchApprovals().catch(() => {
        if (!watching.signal.aborted) controller.abort();
      });
      try {
        if (identity.providerTurnId)
          yield event("session.started", {
            providerId,
            resumed: resume,
            modelId: model,
          });
        while (identity.providerTurnId) {
          const next = frames.shift();
          if (!next) {
            if (closed) break;
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = undefined;
            continue;
          }
          queuedBytes -= next.bytes;
          for await (const normalized of normalize(next.frame)) {
            if (isTerminalEvent(normalized)) ended = true;
            yield normalized;
            if (ended) return;
          }
        }
        yield event("run.interrupted", {
          cause: expired ? "timeout" : "process_exited",
          sideEffects: "unknown",
          usage,
        });
      } catch {
        controller.abort();
        yield event("run.interrupted", {
          cause: "provider_disconnected",
          sideEffects: "unknown",
          usage,
        });
      } finally {
        watching.abort();
        cleanup();
      }
    }

    async function* normalize(frame: Frame): AsyncGenerator<AgentEvent> {
      const params = object(frame.params);
      const turn = object(params.turn);
      if (frame.id !== undefined) {
        const kind = codexApprovalKind(frame.method);
        const id = encodeCodexRequestId(frame.id);
        const bindable =
          id !== null &&
          params.threadId === identity.providerSessionId &&
          params.turnId === identity.providerTurnId &&
          typeof params.itemId === "string" &&
          !seenRequests.has(id);
        const key = itemKey(params.turnId, params.itemId);
        let action: CapturedAction | null = null;
        if (kind === "file_change") {
          const files = fileChanges.get(key);
          if (files) action = { kind, files };
        } else if (
          typeof params.command === "string" &&
          typeof params.cwd === "string"
        ) {
          action = {
            kind: "command",
            command: params.command,
            cwd: params.cwd,
          };
        }
        const denial = codexApprovalResponse(kind, "deny");
        if (
          denyCommands &&
          kind === "command" &&
          bindable &&
          denial.status === "ok" &&
          // At the cap, the request takes the path below, which stops the run.
          seenRequests.size < 4096 &&
          connection
        ) {
          seenRequests.add(id);
          await connection.rpc.respond(frame.id, denial.result);
          yield event("warning", {
            code: "plan_command_denied",
            message:
              "Codex asked to run a command with more access. FounderOS denied it, because with the ChatGPT plan such a command could read the plan's access token.",
          });
          return;
        }
        const supported =
          codexApprovalResponse(kind, "deny").status === "ok" &&
          params.grantRoot == null &&
          params.networkApprovalContext == null &&
          params.additionalPermissions == null &&
          (params.kind === undefined || params.kind === "command");
        if (!bindable || !supported || !action) {
          const plan = codexFailClosedApproval(
            !bindable
              ? "request_id_unrepresentable"
              : "approval_kind_unsupported",
          );
          failure = plan.error;
          yield event("warning", plan.warning);
          await stopTurn();
          return;
        }
        if (
          failure ||
          cancellationRequested ||
          closed ||
          resolvedRequests.has(id)
        )
          return;
        if (seenRequests.size >= 4096) {
          failure = error(
            "policy_blocked",
            "Codex exceeded the run approval limit.",
          );
          await stopTurn();
          return;
        }
        seenRequests.add(id);
        const record = await config.approvals.request({
          ...identity,
          kind,
          summary:
            kind === "command"
              ? "Codex requested an escalated command."
              : "Codex requested a file change.",
          providerRequestId: id,
          actionHash: sha256(canonical(action)),
          preview: buildApprovalPreview(action, previewRoots),
          policyVersionId: request.policyVersionId,
          riskTier: "R3",
          expiresInMs: Math.min(MAX_APPROVAL_MS, request.limits.maxDurationMs),
        });
        if (record.status !== "requested") {
          failure = error(
            "policy_blocked",
            "The Codex approval could not be recorded.",
          );
          await stopTurn();
          return;
        }
        // The changes may have been altered while the request was recorded.
        if (action.kind === "file_change" && !fileChanges.get(key)) {
          await config.approvals.revoke(
            record.approval.id,
            { kind: "system" },
            "The file change was altered after it was requested.",
          );
          failure = error(
            "policy_blocked",
            "Codex changed a file change after asking to approve it.",
          );
          await stopTurn();
          return;
        }
        const approval = toApprovalRequestedEvent(record.approval);
        pending.set(id, {
          id: frame.id,
          event: approval,
          busy: false,
          ...(action.kind === "file_change" ? { itemKey: key } : {}),
        });
        yield approval;
        return;
      }
      if (params.threadId !== identity.providerSessionId) return;
      if (frame.method === "serverRequest/resolved") {
        const id = encodeCodexRequestId(params.requestId);
        const entry = id === null ? undefined : pending.get(id);
        if (entry && id !== null) {
          pending.delete(id);
          if (!entry.decision) {
            await config.approvals.revoke(
              entry.event.payload.approvalId,
              { kind: "system" },
              "Codex withdrew the approval request.",
            );
          }
          yield event("approval.resolved", {
            approvalId: entry.event.payload.approvalId,
            outcome:
              entry.decision === "approve_once"
                ? "approved"
                : entry.decision === "deny"
                  ? "denied"
                  : "revoked",
            resolvedBy: entry.decision ? "owner" : "provider",
          });
        }
        return;
      }
      if ((params.turnId ?? turn.id) !== identity.providerTurnId) return;
      const item = object(params.item);
      const tool =
        item.type === "commandExecution" || item.type === "fileChange";
      switch (frame.method) {
        case "item/agentMessage/delta":
        case "item/completed": {
          if (
            frame.method === "item/completed" &&
            item.type !== "agentMessage"
          ) {
            if (tool)
              yield item.status === "completed"
                ? event("tool.completed", {
                    toolCallId: toolCallId(request.runId, item.id),
                    summary: null,
                    artifactId: null,
                  })
                : event("tool.failed", {
                    toolCallId: toolCallId(request.runId, item.id),
                    error: error(
                      "policy_blocked",
                      "Codex did not complete the tool action.",
                    ),
                  });
            break;
          }
          const delta = frame.method === "item/agentMessage/delta";
          const text = delta ? params.delta : item.text;
          if (typeof text !== "string")
            throw new Error("Invalid message text.");
          const messageId = identifier(delta ? params.itemId : item.id);
          if (!messageId) throw new Error("Invalid Codex message ID.");
          const bytes = Buffer.byteLength(text);
          const streamed = streamedBytes.get(messageId) ?? 0;
          outputBytes += delta ? bytes : Math.max(0, bytes - streamed);
          if (delta) streamedBytes.set(messageId, streamed + bytes);
          else streamedBytes.delete(messageId);
          if (
            outputBytes > request.limits.maxOutputBytes ||
            Buffer.byteLength(text) > request.limits.maxOutputBytes
          ) {
            failure = error(
              "policy_blocked",
              "Codex exceeded the run output limit.",
            );
            await stopTurn();
            break;
          }
          const sanitized = redactMessage(messageId, text, delta);
          if (!failure && (sanitized.length || !delta))
            yield event(delta ? "message.delta" : "message.completed", {
              messageId,
              text: sanitized,
            });
          break;
        }
        case "item/started":
          if (tool) {
            toolStarted = true;
            if (++toolCalls > request.limits.maxToolCalls) {
              failure = error(
                "policy_blocked",
                "Codex exceeded the run tool limit.",
              );
              await stopTurn();
            }
            yield event("tool.requested", {
              toolCallId: toolCallId(request.runId, item.id),
              toolName: item.type,
              kind:
                item.type === "commandExecution" ? "command" : "file_change",
              summary: "Codex started a built-in tool.",
            });
          }
          break;
        case "thread/tokenUsage/updated":
          usage = {
            ...UNKNOWN_USAGE,
            tokens: codexTokenUsage(object(params.tokenUsage).last),
          };
          yield event("usage.updated", { usage });
          break;
        case "error":
          if (params.willRetry === true) {
            const retry = nativeError(object(params.error).codexErrorInfo);
            yield event("warning", {
              // A code from our own closed set, never native text.
              code: `retry_${retry.code}`,
              message: "Codex is retrying the model request.",
            });
          }
          break;
        case "turn/completed": {
          const sideEffects = toolStarted ? "possible" : "none";
          if (failure)
            yield event("run.failed", { error: failure, sideEffects, usage });
          else if (turn.status === "completed") {
            // Recovery to active requires both gates: this turn started
            // after the last adverse billing recording, and it
            // launched under the still-current credential session. A
            // turn that overlapped another run's usage-limit result, or
            // that ran under a replaced session, carries stale evidence
            // however it ends.
            if (
              billingEvidenceAtTurnStart === billingEvidence &&
              (runCredentialKey === null ||
                runCredentialKey === billingCredentialKey)
            )
              billing = "active";
            yield event("run.completed", { usage });
          } else if (turn.status === "interrupted") {
            yield event("run.interrupted", {
              cause: cancellationRequested
                ? "cancel_requested"
                : "provider_disconnected",
              sideEffects,
              usage,
            });
          } else {
            const terminalError = nativeError(
              object(turn.error).codexErrorInfo,
            );
            const adverse = billingStatusAfterError(terminalError);
            if (adverse) recordAttributedBilling(runCredentialKey, adverse);
            yield event("run.failed", {
              error: terminalError,
              sideEffects,
              usage,
            });
          }
          break;
        }
      }
    }

    const readIsolation = config.readIsolation ?? codexReadIsolation;
    /** Refuses unless isolation is verified for this version and platform. */
    const isolationRefusal = (runtimeVersion: string | null) =>
      codexChatRefusal(
        { runtimeVersion, platform: `${process.platform}-${process.arch}` },
        readIsolation,
      );

    noProcess = true;
    try {
      // Before any process starts: the version is checked again on the
      // process that would run the turn.
      const unverified = isolationRefusal(readIsolation.runtimeVersion);
      if (unverified) {
        cleanup();
        return reject(error("policy_blocked", unverified));
      }
      const spawn = await spawnPlan();
      if (spawn.mode === "blocked") {
        cleanup();
        return reject(planBlockedError(spawn.classification));
      }
      const planMode = spawn.mode === "plan";
      if (!planMode && readIsolation.withoutPlanToken !== "verified") {
        cleanup();
        return reject(
          error(
            "policy_blocked",
            "Live Codex chat works only with the ChatGPT plan connection in Settings. It is not verified with Codex's own sign-in or an API key.",
          ),
        );
      }
      runCredentialKey = planMode ? spawn.credentialKey : null;
      denyCommands = planMode;
      // The end of a run can be stored before its process is told to stop. A
      // run of another project then still counts as live here, and is waited
      // for: a lost run is stopped within its lease. Once a run is aborted,
      // its process counts as an ending tree, for which the next step waits.
      const waitUntil = Date.now() + RUN_LEASE_MS;
      while (
        !processSignal.aborted &&
        [...active.values()].some(
          (one) => one.projectId !== request.projectId && !one.signal.aborted,
        )
      ) {
        if (Date.now() >= waitUntil) {
          cleanup();
          return reject(
            error(
              "policy_blocked",
              "A Codex run of another project has not stopped yet, so no Codex process was started. Try again.",
            ),
          );
        }
        await delay(50);
      }
      // No run may rely on an earlier run's processes having ended until
      // they are proven gone.
      try {
        await endLeftoverTrees(processTreeDir(config.codexHome));
      } catch (cause) {
        cleanup();
        return reject(
          error(
            "policy_blocked",
            cause instanceof CodexLeftoverError
              ? cause.message
              : "The processes of earlier Codex runs could not be checked, so no Codex process was started. Try again; if this persists, restart the worker.",
          ),
        );
      }
      if (processSignal.aborted) {
        cleanup();
        return reject(
          error("invalid_request", "The Codex run was stopped before launch."),
        );
      }
      const readProfile = `founderos-read-${randomUUID()}`;
      noProcess = false;
      connection = openAppServer(
        { ...spawn.config, readProfile },
        processSignal,
        {
          onNotification(method, params, bytes) {
            if (
              method === "serverRequest/resolved" &&
              object(params).threadId === identity.providerSessionId
            ) {
              const id = encodeCodexRequestId(object(params).requestId);
              if (id !== null) resolvedRequests.add(id);
              if (resolvedRequests.size > 4096) controller.abort();
            }
            captureChanges(method, object(params));
            push({ method, params }, bytes);
          },
          onRequest: (id, method, params, bytes) =>
            push({ id, method, params }, bytes),
          onClose() {
            closed = true;
            wake?.();
          },
        },
      );
      const { rpc } = connection;
      const { userAgent } = await initializeAppServer(
        rpc,
        config.codexHome,
        true,
      );
      const otherRuntime = isolationRefusal(codexRuntimeVersion(userAgent));
      if (otherRuntime) {
        cleanup();
        return reject(error("policy_blocked", otherRuntime));
      }
      const unsafe = await codexConfigurationRefusal(rpc, request.sandboxDir);
      if (unsafe) {
        cleanup();
        return reject(error("policy_blocked", unsafe));
      }
      if (!planMode && !(await signedIn(rpc))) {
        cleanup();
        return reject(
          error(
            "auth_required",
            "Sign in to Codex with the configured billing mode.",
          ),
        );
      }
      const thread = object(
        await rpc.request(resume ? "thread/resume" : "thread/start", {
          ...(resume
            ? { threadId: request.providerSessionId, excludeTurns: true }
            : {}),
          ...(request.modelId ? { model: request.modelId } : {}),
          ...codexThreadParams(request.sandboxDir, readProfile),
        }),
      );
      const threadId = identifier(object(thread.thread).id);
      if (
        !threadId ||
        (resume && threadId !== request.providerSessionId) ||
        (!resume && nativeThreads.has(threadId))
      )
        throw new Error("Unexpected Codex thread.");
      identity.providerSessionId = threadId;
      nativeThreads.add(threadId);
      // The runtime names the model it chose when the request names none.
      model ??= modelName(thread.model);
      if (!confirmsReadProfile(thread, readProfile, request.sandboxDir)) {
        cleanup();
        return reject(
          error(
            "policy_blocked",
            "Codex did not confirm restricted file reads, so no turn was started.",
          ),
        );
      }
      if (!planMode && !(await hasDedicatedCredentials(config.codexHome))) {
        recordBilling("sign_in_required");
        cleanup();
        return reject(
          error("auth_required", "Sign in to the dedicated Codex home."),
        );
      }
      processSignal.throwIfAborted();
      billingEvidenceAtTurnStart = billingEvidence;
      turnSent = true;
      const result = object(
        await rpc.request("turn/start", {
          threadId,
          input: [{ type: "text", text: request.prompt, text_elements: [] }],
        }),
      );
      const turnId = identifier(object(result.turn).id);
      if (!turnId) throw new Error("Missing Codex turn identity.");
      identity.providerTurnId = turnId;
      if (cancellationRequested) void stopTurn();
      return { status: "started", identity, events: events() };
    } catch (cause) {
      if (turnSent && !(cause instanceof RpcError)) {
        if (cause instanceof RpcTimeoutError) expired = true;
        void connection?.close();
        return { status: "started", identity, events: events() };
      }
      cleanup();
      const rejection = requestError(cause);
      const adverse = billingStatusAfterError(rejection);
      if (adverse) recordAttributedBilling(runCredentialKey, adverse);
      return reject(rejection);
    }
  }

  return {
    providerId,
    health: healthNow,
    execute: (request, signal) => start(request, signal, false),
    resume: (request, signal) => start(request, signal, true),
    async cancel(identity) {
      const run = active.get(identity.runId);
      if (
        !run ||
        (identity.providerSessionId &&
          identity.providerSessionId !== run.identity.providerSessionId) ||
        (identity.providerTurnId &&
          identity.providerTurnId !== run.identity.providerTurnId)
      ) {
        return { status: "not_found", identity };
      }
      return (await run.cancel())
        ? { status: "requested", identity: run.identity }
        : {
            status: "delivery_unknown",
            identity: run.identity,
            error: error(
              "temporarily_unavailable",
              "Codex interruption could not be confirmed.",
            ),
          };
    },
    async respondToApproval(pending, decision) {
      const run = active.get(pending.runId);
      return run
        ? run.respond(pending, decision)
        : {
            status: "rejected",
            identity: { runId: pending.runId },
            approvalId: pending.payload.approvalId,
            reason: "not_pending",
          };
    },
  };
}
