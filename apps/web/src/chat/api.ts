import type {
  ApprovalStore,
  ContextStore,
  RerunProblem,
  ConversationStore,
  EnqueueRun,
  ProjectStore,
  RunStore,
} from "@founderos/agents";
import {
  type RunRecord,
  conversationTitleSchema,
  isTerminalRunState,
} from "@founderos/agents";
import {
  CONTRACT_VERSION,
  providerIdSchema,
  sha256Schema,
} from "@founderos/providers";
import {
  isLocalRequest,
  readSessionCookie,
  type LocalWebConfig,
  type OwnerStore,
} from "@founderos/security";
import { z } from "zod";
import { csrfHeader } from "../csrf";
import { logFailure } from "../log-failure";
import { readJsonBytes } from "../request-body";
import {
  browserApproval,
  browserBranch,
  browserConversation,
  createEventProjector,
  browserMessage,
  browserProject,
  browserRun,
  type Redact,
  browserRunContext,
} from "./projection";
import { chatRunSpec, chooseProvider } from "./run-spec";

/*
 * The chat API. Every route checks the Host,
 * Origin and Fetch Metadata headers before it reads the session or the body.
 * Mutations also need the same-origin request header, which browsers must
 * preflight cross-origin. Responses never carry native payloads, credentials
 * or paths: see `projection.ts`.
 */

export type ChatApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly conversations: () => ConversationStore;
  readonly runs: () => RunStore;
  readonly approvals: () => ApprovalStore;
  readonly projects: () => ProjectStore;
  readonly context: () => ContextStore;
  /** Puts a turn's run on the durable queue inside the turn's transaction. */
  readonly enqueue: () => Promise<EnqueueRun>;
  /** The validated workspace, or null when it is missing or invalid. */
  readonly workspace: () => Promise<{ id: string; dir: string } | null>;
  /** Creates the project's folders. Repeating keeps what is there. */
  readonly prepareProject?: (dir: string, projectId: string) => Promise<void>;
  readonly fixtureEnabled: boolean;
  /** Whether live providers may be chosen. Off unless the owner opts in. */
  readonly liveProvidersEnabled?: boolean;
  readonly redact: Redact;
  readonly sse?: Partial<SseOptions>;
};

type SseOptions = {
  /** How often an idle stream checks for new events. */
  pollMs: number;
  /** Longest an idle stream stays silent. */
  heartbeatMs: number;
  /** Reconnect delay the browser is told to use. */
  retryMs: number;
  /** Frames queued for a slow client before the stream stops reading events. */
  highWaterMark: number;
  /** How long an open stream may go without checking the owner's session. */
  sessionMs: number;
  /** How long an open stream waits for one answer of the database. */
  answerMs: number;
};

const defaultSse: SseOptions = {
  pollMs: 200,
  heartbeatMs: 15_000,
  retryMs: 2_000,
  highWaterMark: 64,
  sessionMs: 1_000,
  answerMs: 10_000,
};

/** Largest request body: a 256 KiB message as JSON, with room for escaping. */
const MAX_BODY_BYTES = 1024 * 1024;

const noStore = { "Cache-Control": "no-store" };

const sseHeaders = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-store, no-transform",
  // An event stream's connection is not reused: once the stream ends, a
  // kept-alive socket would hold a stopping server open.
  Connection: "close",
  "X-Accel-Buffering": "no",
};

export function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...noStore, "Content-Type": "application/json" },
  });
}

export function failure(
  status: number,
  code: string,
  extra: Record<string, unknown> = {},
) {
  return json(status, { error: { code, ...extra } });
}

type Owner = { id: number };

export async function readBody(request: Request, maxBytes = MAX_BODY_BYTES) {
  const bytes = await readJsonBytes(request, maxBytes);
  try {
    return bytes && (JSON.parse(bytes.toString("utf8")) as unknown);
  } catch {
    return undefined;
  }
}

const uuid = z.uuid();

const createConversationBody = z.strictObject({
  title: conversationTitleSchema.optional(),
});
const renameConversationBody = z.strictObject({
  title: conversationTitleSchema,
});
const createProjectBody = z.strictObject({
  id: uuid,
  name: z.string().trim().min(1).max(100),
});
const createBranchBody = z.strictObject({ parentMessageId: uuid });
const startTurnBody = z.strictObject({
  content: z
    .string()
    .min(1)
    .max(256 * 1024),
  providerId: providerIdSchema,
  modelId: z.string().min(1).max(100).optional(),
  historyMessageIds: z.array(uuid).max(1000).optional(),
  context: z
    .strictObject({
      add: z.array(uuid).max(100),
      leaveOut: z.array(uuid).max(100),
    })
    .optional(),
});
const forecastQuery = z.strictObject({
  providerId: providerIdSchema,
  modelId: startTurnBody.shape.modelId,
  add: z.array(uuid).max(100),
  leaveOut: z.array(uuid).max(100),
});
const rerunBody = z.strictObject({
  /** The problems the owner saw and accepts. */
  confirmed: z.array(z.string().max(64)).max(200),
});
const decisionBody = z.strictObject({
  /** The run the owner saw the request in. */
  runId: uuid,
  /** The action hash the owner saw. A changed action never matches. */
  actionHash: sha256Schema,
  decision: z.enum(["approve_once", "deny"]),
});

function ssePositiveInt(value: string | null) {
  if (value === null || value === "") return 0;
  return /^\d{1,10}$/.test(value) ? Number(value) : null;
}

/** The promise's value, or a rejection once `ms` have passed. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("No answer in time.")), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const statusForConversationRejection = {
  invalid_input: 400,
  not_found: 404,
  parent_not_final: 409,
  scope_conflict: 409,
  invalid_history: 400,
  history_too_large: 400,
  live_isolation_unverified: 409,
  constraint_required: 409,
  constraint_unavailable: 409,
  constraints_too_large: 409,
  document_unavailable: 409,
} as const;

const contextMessages: Partial<Record<string, string>> = {
  constraint_required: "A constraint cannot be left out of a turn.",
  constraint_unavailable:
    "A constraint document is not available, so no turn can start. Restore it or unmark it on the Documents page.",
  constraints_too_large:
    "The constraints are over the limit of 20 documents and 64 KiB. Unmark some on the Documents page.",
  document_unavailable:
    "A chosen document is no longer available. Check the context and send again.",
};

/**
 * Whether the run continued the session of the turn before it on its branch, as
 * recorded on the runs. Null until the run has a session.
 */
function sessionChoice(
  run: RunRecord,
  runs: RunRecord[],
  messages: { id: string; position: number }[],
) {
  if (run.providerSessionId === null) return null;
  const position = new Map(messages.map((m) => [m.id, m.position]));
  const at = (candidate: RunRecord) =>
    position.get(candidate.userMessageId ?? "") ?? 0;
  const previous = runs
    .filter((candidate) => at(candidate) < at(run))
    .sort((a, b) => at(a) - at(b))
    .at(-1);
  return previous?.providerSessionId === run.providerSessionId
    ? "resumed"
    : "new";
}

export const liveIsolationMessage =
  "Live providers are off while this workspace has more than one project: provider read isolation is not verified.";

const unregistered = () =>
  failure(503, "workspace_unregistered", {
    message: "This workspace is not registered. Run pnpm local:setup.",
  });

/** The request checks and failure handling every owner API shares. */
export function createRouteGuard(
  config: LocalWebConfig,
  owners: ChatApiOptions["owners"],
) {
  /** The owner, or the response that refuses the request. */
  async function authorize(
    request: Request,
    mutation: boolean,
  ): Promise<Owner | Response> {
    if (
      !isLocalRequest(
        request.headers,
        config,
        mutation ? csrfHeader : undefined,
      )
    )
      return failure(403, "request_rejected");
    const token = readSessionCookie(request.headers, config);
    const owner = token ? await owners().getOwner(token) : null;
    return owner ?? failure(401, "sign_in_required");
  }

  /** Runs a handler, turning unexpected failures into a 503 with no details. */
  function route<P extends Record<string, string>>(
    mutation: boolean,
    handler: (request: Request, owner: Owner, params: P) => Promise<Response>,
  ) {
    return async (
      request: Request,
      context: { params: Promise<P> } = { params: Promise.resolve({} as P) },
    ) => {
      try {
        const owner = await authorize(request, mutation);
        if (owner instanceof Response) return owner;
        return await handler(request, owner, await context.params);
      } catch (error) {
        logFailure(request, error);
        return failure(503, "unavailable");
      }
    };
  }

  return route;
}

export function createChatApi(options: ChatApiOptions) {
  const { config, redact } = options;
  const sse = { ...defaultSse, ...options.sse };
  /** Closers of open event streams, for shutdown. */
  const openStreams = new Set<() => void>();
  /** Set once the server is stopping: new streams close at once and the browser retries. */
  let draining = false;

  const route = createRouteGuard(config, options.owners);

  async function body<T extends z.ZodType>(request: Request, schema: T) {
    const parsed = schema.safeParse(await readBody(request));
    return parsed.success ? parsed.data : null;
  }

  /**
   * The project the page says it shows, checked against the current
   * workspace on every request. The browser value is a choice, not access.
   */
  async function requestScope(request: Request) {
    const workspace = await options.workspace();
    if (!workspace) return failure(503, "workspace_unavailable");
    const projects = options.projects();
    if (!(await projects.getInitialProject(workspace.id)))
      return unregistered();
    const value = new URL(request.url).searchParams.get("project");
    if (!uuid.safeParse(value).success) return failure(400, "invalid_input");
    const project = await projects.getProject(workspace.id, value!);
    return project && project.archivedAt === null
      ? { workspace, scope: project.id }
      : failure(404, "not_found");
  }

  return {
    listProjects: route(false, async () => {
      const workspace = await options.workspace();
      if (!workspace) return failure(503, "workspace_unavailable");
      const projects = await options.projects().listProjects(workspace.id);
      // A registered workspace always has its initial project.
      if (projects.length === 0) return unregistered();
      return json(200, {
        projects: projects.map((project) => browserProject(project, redact)),
      });
    }),

    createProject: route(true, async (request) => {
      const input = await body(request, createProjectBody);
      if (!input) return failure(400, "invalid_input");
      const workspace = await options.workspace();
      if (!workspace) return failure(503, "workspace_unavailable");
      const outcome = await options
        .projects()
        .createProject({ ...input, workspaceId: workspace.id });
      if (outcome.status !== "rejected") {
        await options.prepareProject?.(workspace.dir, outcome.project.id);
        return json(outcome.status === "created" ? 201 : 200, {
          project: browserProject(outcome.project, redact),
        });
      }
      if (outcome.reason === "not_found") return unregistered();
      return failure(
        outcome.reason === "invalid_input" ? 400 : 409,
        outcome.reason,
        outcome.runningProject === undefined
          ? {}
          : {
              message: `A reply from a live provider is in progress in the project "${redact(outcome.runningProject)}". Wait for it to finish or stop it, then create the project. Stopping needs the background worker to be running.`,
            },
      );
    }),

    listConversations: route(false, async (request) => {
      const current = await requestScope(request);
      if (current instanceof Response) return current;
      const conversations = await options
        .conversations()
        .listConversations(100, current.scope);
      return json(200, {
        conversations: conversations.map(browserConversation),
      });
    }),

    createConversation: route(true, async (request) => {
      const input = await body(request, createConversationBody);
      if (!input) return failure(400, "invalid_input");
      const current = await requestScope(request);
      if (current instanceof Response) return current;
      const created = await options.conversations().createConversation({
        title: input.title ?? "New conversation",
        projectId: current.scope,
      });
      if (created.status !== "created")
        return failure(
          statusForConversationRejection[created.reason],
          created.reason,
        );
      return json(201, {
        conversation: browserConversation(created.conversation),
        branch: browserBranch(created.branch),
      });
    }),

    getConversation: route<{ conversationId: string }>(
      false,
      async (request, _owner, { conversationId }) => {
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const store = options.conversations();
        const conversation = await store.getConversation(
          conversationId,
          current.scope,
        );
        if (!conversation) return failure(404, "not_found");
        const branches = await store.listBranches(conversation.id);
        return json(200, {
          conversation: browserConversation(conversation),
          branches: branches.map(browserBranch),
        });
      },
    ),

    renameConversation: route<{ conversationId: string }>(
      true,
      async (request, _owner, { conversationId }) => {
        const input = await body(request, renameConversationBody);
        if (!input) return failure(400, "invalid_input");
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const renamed = await options
          .conversations()
          .renameConversation(conversationId, current.scope, input.title);
        if (renamed.status !== "renamed")
          return failure(
            statusForConversationRejection[renamed.reason],
            renamed.reason,
          );
        return json(200, {
          conversation: browserConversation(renamed.conversation),
        });
      },
    ),

    createBranch: route(true, async (request) => {
      const input = await body(request, createBranchBody);
      if (!input) return failure(400, "invalid_input");
      const current = await requestScope(request);
      if (current instanceof Response) return current;
      const created = await options
        .conversations()
        .branchFrom(input.parentMessageId, current.scope);
      if (created.status !== "created")
        return failure(
          statusForConversationRejection[created.reason],
          created.reason,
        );
      return json(201, { branch: browserBranch(created.branch) });
    }),

    getBranch: route<{ branchId: string }>(
      false,
      async (request, _owner, { branchId }) => {
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const store = options.conversations();
        const branch = await store.getBranch(branchId, current.scope);
        if (!branch) return failure(404, "not_found");
        const [messages, runs] = await Promise.all([
          store.transcript(branch.id),
          options.runs().listForBranch(branch.id),
        ]);
        const open = runs.filter((run) => run.state === "awaiting_approval");
        const approvals = (
          await Promise.all(
            open.map((run) => options.approvals().listForRun(run.id)),
          )
        )
          .flat()
          .filter((approval) => approval.state === "pending");
        const projects = await options
          .projects()
          .listProjects(current.workspace.id);
        const contexts = await options.context().forRuns(
          current.workspace.id,
          current.scope,
          runs.map((run) => run.id),
        );
        const liveBlocked =
          projects.filter((project) => project.archivedAt === null).length > 1;
        return json(200, {
          branch: browserBranch(branch),
          messages: (messages ?? []).map((message) =>
            browserMessage(message, redact),
          ),
          runs: runs.map((run) => ({
            ...browserRun(run, redact),
            context: browserRunContext(contexts.get(run.id), redact),
            session: sessionChoice(run, runs, messages ?? []),
            blockedReason:
              liveBlocked &&
              run.state === "queued" &&
              run.providerId !== "fixture"
                ? liveIsolationMessage
                : null,
          })),
          pendingApprovals: approvals.map((approval) =>
            browserApproval(approval, redact),
          ),
        });
      },
    ),

    /**
     * Whether the next turn on the branch would continue its provider session,
     * by the rule the run applies when it starts. A forecast: the run decides.
     */
    forecastTurn: route<{ branchId: string }>(
      false,
      async (request, _owner, { branchId }) => {
        const query = new URL(request.url).searchParams;
        const input = forecastQuery.safeParse({
          providerId: query.get("providerId"),
          modelId: query.get("modelId") ?? undefined,
          add: query.getAll("add"),
          leaveOut: query.getAll("leaveOut"),
        });
        if (!input.success || !uuid.safeParse(branchId).success)
          return failure(400, "invalid_input");
        const choice = chooseProvider(input.data.providerId, {
          fixtureEnabled: options.fixtureEnabled,
          liveProvidersEnabled: options.liveProvidersEnabled ?? false,
        });
        if (choice.status !== "usable")
          return failure(409, "provider_unavailable", {
            message: choice.reason,
          });
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const branch = await options
          .conversations()
          .getBranch(branchId, current.scope);
        if (!branch) return failure(404, "not_found");
        const { providerId, modelId, add, leaveOut } = input.data;
        const forecast = await options.runs().forecastSession(
          branch.id,
          current.scope,
          chatRunSpec({
            providerId,
            billingMode: choice.billingMode,
            ...(modelId === undefined ? {} : { modelId }),
            workspace: current.workspace,
            branchId: branch.id,
          }),
          options.context().selection({ add, leaveOut }),
        );
        // The session's ID stays on the server.
        return json(200, {
          session:
            forecast === null
              ? null
              : forecast.status === "new_after_change"
                ? { status: forecast.status, changed: forecast.changed }
                : { status: forecast.status },
        });
      },
    ),

    startTurn: route<{ branchId: string }>(
      true,
      async (request, _owner, { branchId }) => {
        const input = await body(request, startTurnBody);
        if (!input || !uuid.safeParse(branchId).success)
          return failure(400, "invalid_input");
        const choice = chooseProvider(input.providerId, {
          fixtureEnabled: options.fixtureEnabled,
          liveProvidersEnabled: options.liveProvidersEnabled ?? false,
        });
        if (choice.status !== "usable")
          return failure(409, "provider_unavailable", {
            message: choice.reason,
          });
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const { workspace } = current;
        const started = await options.conversations().startTurn(
          {
            branchId,
            content: input.content,
            projectId: current.scope,
            ...(input.historyMessageIds === undefined
              ? {}
              : { historyMessageIds: input.historyMessageIds }),
            run: chatRunSpec({
              providerId: input.providerId,
              billingMode: choice.billingMode,
              ...(input.modelId === undefined
                ? {}
                : { modelId: input.modelId }),
              workspace,
              branchId,
            }),
          },
          await options.enqueue(),
          options
            .context()
            .selection(input.context ?? { add: [], leaveOut: [] }),
        );
        if (
          started.status === "rejected" &&
          started.reason === "live_isolation_unverified"
        )
          return failure(409, "provider_unavailable", {
            message: liveIsolationMessage,
          });
        if (started.status !== "started")
          return failure(
            statusForConversationRejection[started.reason],
            started.reason,
            contextMessages[started.reason] === undefined
              ? {}
              : { message: contextMessages[started.reason] },
          );
        return json(202, {
          runId: started.runId,
          userMessage: browserMessage(started.userMessage, redact),
          assistantMessage: browserMessage(started.assistantMessage, redact),
        });
      },
    ),

    /**
     * Runs a finished turn again, on the same branch, with the same pinned
     * revisions. Anything that changed is reported first and needs the
     * owner's confirmation.
     */
    rerun: route<{ runId: string }>(
      true,
      async (request, _owner, { runId }) => {
        const input = await body(request, rerunBody);
        if (!input) return failure(400, "invalid_input");
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const run = await options.runs().get(runId, current.scope);
        if (!run?.branchId || !run.userMessageId)
          return failure(404, "not_found");
        if (!isTerminalRunState(run.state))
          return failure(409, "run_not_finished", {
            message: "Wait for the run to finish first.",
          });
        const choice = chooseProvider(run.providerId, {
          fixtureEnabled: options.fixtureEnabled,
          liveProvidersEnabled: options.liveProvidersEnabled ?? false,
        });
        if (choice.status !== "usable")
          return failure(409, "provider_unavailable", {
            message: choice.reason,
          });
        const context = options.context();
        const checked = await context.rerunCheck(run.id);
        if (!checked)
          return failure(409, "context_not_recorded", {
            message: "This run's context was not recorded.",
          });
        const message = await options
          .conversations()
          .getMessage(run.userMessageId);
        if (!message) return failure(404, "not_found");
        let problems: RerunProblem[] | null = null;
        const started = await options.conversations().startTurn(
          {
            branchId: run.branchId,
            content: message.content,
            projectId: current.scope,
            historyMessageIds: run.historyMessageIds,
            run: {
              ...chatRunSpec({
                providerId: run.providerId,
                billingMode: choice.billingMode,
                ...(run.modelId === null ? {} : { modelId: run.modelId }),
                workspace: current.workspace,
                branchId: run.branchId,
              }),
              parentRunId: run.id,
            },
          },
          await options.enqueue(),
          context.rerunManifest(checked.original, input.confirmed, (found) => {
            problems = found;
          }),
        );
        if (started.status === "started")
          return json(202, { runId: started.runId });
        const found = problems as RerunProblem[] | null;
        if (found)
          return failure(409, "context_changed", {
            problems: found.map((problem) => ({
              ...problem,
              title: redact(problem.title),
            })),
          });
        return failure(
          statusForConversationRejection[started.reason],
          started.reason,
          contextMessages[started.reason] === undefined
            ? {}
            : {
                message:
                  started.reason === "constraint_unavailable"
                    ? "A constraint of this run is missing or excluded, so it cannot run again."
                    : contextMessages[started.reason],
              },
        );
      },
    ),

    getRun: route<{ runId: string }>(
      false,
      async (request, _owner, { runId }) => {
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const run = await options.runs().get(runId, current.scope);
        if (!run) return failure(404, "not_found");
        const approvals = await options.approvals().listForRun(run.id);
        return json(200, {
          run: browserRun(run, redact),
          approvals: approvals.map((approval) =>
            browserApproval(approval, redact),
          ),
        });
      },
    ),

    /**
     * Server-sent events of one run. Replays stored events after the
     * `Last-Event-ID` header (or the `after` query parameter on a first
     * connection), then follows new ones until the terminal event, and ends
     * with an `end` event carrying the final state. A stream also ends soon
     * after its session is signed out or expires. Closing the connection
     * never affects the run.
     */
    runEvents: route<{ runId: string }>(
      false,
      async (request, _owner, { runId }) => {
        const cursor = ssePositiveInt(
          request.headers.get("last-event-id") ??
            new URL(request.url).searchParams.get("after"),
        );
        if (cursor === null) return failure(400, "invalid_cursor");
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const runs = options.runs();
        const run = await runs.get(runId, current.scope);
        if (!run) return failure(404, "not_found");
        if (cursor > run.lastEventSeq) return failure(400, "invalid_cursor");
        if (draining) {
          // A 200 that ends at once makes EventSource retry; an error status would stop it.
          return new Response(`retry: ${sse.retryMs}\n\n`, {
            status: 200,
            headers: sseHeaders,
          });
        }

        // Read from the first event so text is redacted the same way on every connection.
        const reader = runs.eventReader(run.id, 0);
        const project = createEventProjector(redact);
        const session = readSessionCookie(request.headers, config);
        let sessionChecked = Date.now();
        const sessionEnded = async () => {
          if (Date.now() - sessionChecked < sse.sessionMs) return false;
          sessionChecked = Date.now();
          return !session || !(await options.owners().getOwner(session));
        };
        const closed = new AbortController();
        request.signal.addEventListener("abort", () => close(), {
          once: true,
        });
        const encoder = new TextEncoder();
        let lastWrite = Date.now();
        const write = (
          controller: ReadableStreamDefaultController<Uint8Array>,
          frame: string,
        ) => {
          controller.enqueue(encoder.encode(frame));
          lastWrite = Date.now();
        };
        let close = () => {};
        const finish = (
          controller: ReadableStreamDefaultController<Uint8Array>,
          frame: string,
        ) => {
          write(controller, frame);
          close();
        };

        const stream = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              close = () => {
                if (closed.signal.aborted) return;
                closed.abort();
                openStreams.delete(close);
                try {
                  controller.close();
                } catch {
                  // The client already went away.
                }
              };
              openStreams.add(close);
              write(controller, `retry: ${sse.retryMs}\n\n`);
            },
            async pull(controller) {
              // Each pull enqueues at least one frame or closes, so the stream never stalls.
              while (!closed.signal.aborted) {
                let page: Awaited<ReturnType<typeof reader.next>>;
                try {
                  if (await within(sse.answerMs, sessionEnded())) {
                    finish(
                      controller,
                      `event: stream_error\ndata: {"code":"sign_in_required"}\n\n`,
                    );
                    return;
                  }
                  page = await within(sse.answerMs, reader.next());
                } catch (error) {
                  if (closed.signal.aborted) return;
                  logFailure(request, error);
                  finish(
                    controller,
                    `event: stream_error\ndata: {"code":"unavailable"}\n\n`,
                  );
                  return;
                }
                if (closed.signal.aborted) return;
                if (page.status === "not_found") {
                  finish(
                    controller,
                    `event: stream_error\ndata: {"code":"not_found"}\n\n`,
                  );
                  return;
                }
                if (page.status === "invalid") {
                  finish(
                    controller,
                    `event: stream_error\ndata: {"code":"stored_events_invalid"}\n\n`,
                  );
                  return;
                }
                let sent = 0;
                for (const stored of page.events) {
                  const projected = project(stored);
                  if (stored.seq <= cursor) continue;
                  sent += 1;
                  write(
                    controller,
                    `id: ${stored.seq}\nevent: run_event\ndata: ${JSON.stringify(
                      projected,
                    )}\n\n`,
                  );
                }
                if (page.caughtUp && isTerminalRunState(page.state)) {
                  finish(
                    controller,
                    `event: end\ndata: ${JSON.stringify({ state: page.state, lastSeq: page.lastSeq })}\n\n`,
                  );
                  return;
                }
                if (sent > 0) return;
                if (!page.caughtUp) continue;
                await sleep(sse.pollMs, closed.signal);
                if (
                  !closed.signal.aborted &&
                  Date.now() - lastWrite >= sse.heartbeatMs
                ) {
                  write(controller, `: heartbeat\n\n`);
                  return;
                }
              }
            },
            cancel() {
              closed.abort();
              openStreams.delete(close);
            },
          },
          new CountQueuingStrategy({ highWaterMark: sse.highWaterMark }),
        );
        return new Response(stream, { status: 200, headers: sseHeaders });
      },
    ),

    /** Records the owner's intent to cancel. A second request changes nothing. */
    cancelRun: route<{ runId: string }>(
      true,
      async (request, _owner, { runId }) => {
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const outcome = await options
          .runs()
          .requestTermination(runId, "owner_cancel", current.scope);
        switch (outcome.status) {
          case "requested":
            return json(202, { status: "cancel_requested" });
          case "cancelled":
            return json(200, { status: "cancelled" });
          case "already_requested":
            return json(200, {
              status:
                outcome.intent === "owner_cancel"
                  ? "cancel_already_requested"
                  : "already_stopping",
            });
          case "already_terminal":
            return json(200, { status: "already_ended", state: outcome.state });
          case "not_found":
            return failure(404, "not_found");
          case "rejected":
            return failure(
              outcome.reason === "invalid_input" ? 404 : 409,
              outcome.reason,
            );
        }
      },
    ),

    /**
     * Records the owner's decision on a pending approval. The binding comes
     * from the stored request, and the run and action hash the owner saw must
     * match it. The worker that owns the run delivers the recorded decision.
     */
    decideApproval: route<{ approvalId: string }>(
      true,
      async (request, owner, { approvalId }) => {
        const input = await body(request, decisionBody);
        if (!input || !uuid.safeParse(approvalId).success)
          return failure(400, "invalid_input");
        const approvals = options.approvals();
        const current = await requestScope(request);
        if (current instanceof Response) return current;
        const record = await approvals.get(approvalId, current.scope);
        if (!record) return failure(404, "not_found");
        const result = await approvals.decide(
          {
            contractVersion: CONTRACT_VERSION,
            runId: input.runId,
            ...(record.providerSessionId === undefined
              ? {}
              : { providerSessionId: record.providerSessionId }),
            ...(record.providerTurnId === undefined
              ? {}
              : { providerTurnId: record.providerTurnId }),
            approvalId: record.id,
            providerRequestId: record.providerRequestId,
            actionHash: input.actionHash,
            decision: input.decision,
            decidedAt: new Date().toISOString(),
          },
          { kind: "owner", id: String(owner.id) },
        );
        if (result.status === "recorded")
          return json(200, {
            approval: browserApproval(result.approval, redact),
          });
        const status =
          result.reason === "invalid_input"
            ? 400
            : result.reason === "not_found"
              ? 404
              : 409;
        return failure(
          status,
          result.reason,
          result.state ? { state: result.state } : {},
        );
      },
    ),

    /**
     * Ends every open event stream, so a stopping server is not held open by
     * them, and ends new ones at once from then on. Browsers reconnect with
     * Last-Event-ID to the next server. The runs are not affected.
     */
    closeStreams() {
      draining = true;
      for (const close of [...openStreams]) close();
    },

    /** Event streams open now. */
    openStreamCount: () => openStreams.size,
  };
}

export type ChatApi = ReturnType<typeof createChatApi>;
