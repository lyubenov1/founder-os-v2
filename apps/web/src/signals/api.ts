import {
  analysisPrompt,
  isTerminalRunState,
  MAX_PROMPT_CHARS,
  MAX_SIGNAL_BYTES,
  readAnalysis,
  SCORE_WEIGHTS,
  signalMarkdown,
  SIGNAL_STATES,
  type ProjectStore,
  type SignalScope,
  type SignalStore,
} from "@founderos/agents";
import type { LocalWebConfig, OwnerStore } from "@founderos/security";
import { z } from "zod";
import type { ChatApiOptions } from "../chat/api";
import { conversationRefusal } from "../chat/refusals";
import { chatRunSpec, chooseProvider } from "../chat/run-spec";
import { titleFromMessage } from "../chat/view";
import { providerIdSchema } from "@founderos/providers";
import { createRouteGuard, failure, json, readBody } from "../route-guard";
import { requestedOrInitialProject } from "../project-scope";

/*
 * The signals API. Same request checks and error shape as the chat API. The
 * project comes from `?project=`, checked against the workspace; a signal of
 * another project answers not found. Nothing here fetches an address.
 * An analysis is an ordinary chat turn, with the checks and limits of one.
 */

export type SignalApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly projects: () => Pick<
    ProjectStore,
    "getProject" | "getInitialProject"
  >;
  readonly store: () => SignalStore;
  readonly workspace: () => Promise<{ id: string; dir: string } | null>;
  /** What starting a chat turn needs. */
  readonly chat: Pick<
    ChatApiOptions,
    | "conversations"
    | "context"
    | "enqueue"
    | "fixtureEnabled"
    | "liveProvidersEnabled"
    | "redact"
  >;
};

/** The largest original as JSON, with room for escaping. */
const MAX_BODY_BYTES = 8 * MAX_SIGNAL_BYTES;

const listParams = z.object({
  q: z
    .string()
    .trim()
    .max(200)
    .refine((value) => !value.includes("\0"))
    .default(""),
  state: z
    .union([z.literal(""), z.literal("active"), z.enum(SIGNAL_STATES)])
    .default(""),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const archiveBody = z.strictObject({ archived: z.boolean() });

const analyseBody = z.strictObject({
  /** The new conversation, so a repeated request starts one run. */
  id: z.uuid(),
  providerId: providerIdSchema,
  context: z.strictObject({
    add: z.array(z.uuid()).max(100),
    leaveOut: z.array(z.uuid()).max(100),
    /** What the page showed as included; anything else is refused. */
    documents: z.array(z.uuid()).max(1_000),
  }),
});

type One = { signalId: string };

const tooLarge = (message: string) =>
  failure(409, "turn_too_large", {
    message: `${message} Nothing was sent.`,
  });

export function createSignalApi(options: SignalApiOptions) {
  const route = createRouteGuard(options.config, options.owners);

  function scoped<P extends Record<string, string>>(
    mutation: boolean,
    handler: (
      scope: SignalScope,
      request: Request,
      params: P,
      workspace: { id: string; dir: string },
    ) => Promise<Response>,
  ) {
    return route<P>(mutation, async (request, _owner, params) => {
      const found = await requestedOrInitialProject(request, options);
      if (found instanceof Response) return found;
      return handler(
        { workspaceId: found.workspace.id, projectId: found.projectId },
        request,
        params,
        found.workspace,
      );
    });
  }

  const body = (request: Request) => readBody(request, MAX_BODY_BYTES);
  const query = (request: Request) =>
    listParams.safeParse(Object.fromEntries(new URL(request.url).searchParams));

  function refused(reason: string) {
    return failure(
      reason === "not_found"
        ? 404
        : reason === "stale" || reason === "conflict"
          ? 409
          : 400,
      reason,
    );
  }
  const saved = (
    outcome: { status: "saved" } | { status: "rejected"; reason: string },
  ) =>
    outcome.status === "rejected"
      ? refused(outcome.reason)
      : json(200, outcome);

  return {
    list: scoped(false, async (scope, request) => {
      const input = query(request);
      if (!input.success) return failure(400, "invalid_input");
      const { q, state, offset } = input.data;
      return json(200, {
        projectId: scope.projectId,
        ...(await options.store().list(scope, {
          query: q,
          offset,
          ...(state && { state }),
        })),
      });
    }),

    capture: scoped(true, async (scope, request) => {
      const outcome = await options.store().capture(scope, await body(request));
      if (outcome.status === "rejected") return refused(outcome.reason);
      return json(outcome.status === "captured" ? 201 : 200, outcome);
    }),

    get: scoped<One>(false, async (scope, _request, { signalId }) => {
      const detail = await options.store().get(scope, signalId);
      return detail
        ? json(200, {
            projectId: scope.projectId,
            weights: SCORE_WEIGHTS,
            ...detail,
          })
        : failure(404, "not_found");
    }),

    archive: scoped<One>(true, async (scope, request, { signalId }) => {
      const input = archiveBody.safeParse(await body(request));
      if (!input.success) return failure(400, "invalid_input");
      return saved(
        await options.store().setArchived(scope, signalId, input.data.archived),
      );
    }),

    addClaim: scoped<One>(true, async (scope, request, { signalId }) =>
      saved(
        await options.store().addClaim(scope, signalId, await body(request)),
      ),
    ),

    correctClaim: scoped<One & { claimId: string }>(
      true,
      async (scope, request, { signalId, claimId }) =>
        saved(
          await options
            .store()
            .correctClaim(scope, signalId, claimId, await body(request)),
        ),
    ),

    assess: scoped<One>(true, async (scope, request, { signalId }) =>
      saved(
        await options
          .store()
          .addAssessment(scope, signalId, await body(request)),
      ),
    ),

    addInsight: scoped<One>(true, async (scope, request, { signalId }) =>
      saved(
        await options.store().addInsight(scope, signalId, await body(request)),
      ),
    ),

    /** What an analysis would send, and the runs started so far. */
    analyses: scoped<One>(false, async (scope, _request, { signalId }) => {
      const detail = await options.store().get(scope, signalId);
      if (!detail) return failure(404, "not_found");
      const text = analysisPrompt(detail.signal);
      return json(200, {
        request: { text, size: text.length, limit: MAX_PROMPT_CHARS },
        runs: await options.store().analyses(scope, signalId),
      });
    }),

    /** Starts a new conversation with the signal quoted in its first turn. */
    analyse: scoped<One>(
      true,
      async (scope, request, { signalId }, workspace) => {
        const input = analyseBody.safeParse(await body(request));
        if (!input.success) return failure(400, "invalid_input");
        const { id, providerId, context } = input.data;
        const { chat } = options;
        const choice = chooseProvider(providerId, {
          fixtureEnabled: chat.fixtureEnabled,
          liveProvidersEnabled: chat.liveProvidersEnabled ?? false,
        });
        if (choice.status !== "usable")
          return failure(409, "provider_unavailable", {
            message: choice.reason,
          });
        const detail = await options.store().get(scope, signalId);
        if (!detail) return failure(404, "not_found");
        const { signal } = detail;
        const prompt = analysisPrompt(signal);
        if (prompt.length > MAX_PROMPT_CHARS)
          return tooLarge(
            `The request is ${prompt.length} characters; the limit is ${MAX_PROMPT_CHARS}.`,
          );
        let size = "";
        const started = await chat.conversations().startFromSignal(
          {
            id,
            signalId,
            projectId: scope.projectId,
            title: `Analysis: ${titleFromMessage(signal.title) || "untitled signal"}`,
            content: prompt,
            documents: context.documents,
            run: (branchId) =>
              chatRunSpec({
                providerId,
                billingMode: choice.billingMode,
                workspace,
                branchId,
              }),
          },
          await chat.enqueue(),
          chat.context().selection(context, {
            prompt,
            workspaceDir: workspace.dir,
            documents: context.documents,
            tooLarge: (message) => (size = message),
          }),
        );
        if (started.status !== "rejected")
          return json(202, {
            runId: started.runId,
            conversationId: started.conversationId,
          });
        return started.reason === "turn_too_large"
          ? tooLarge(size)
          : conversationRefusal(started.reason);
      },
    ),

    /** One run's state, and its reply as a draft. Nothing is stored. */
    analysis: scoped<One & { runId: string }>(
      false,
      async (scope, _request, { signalId, runId }) => {
        const found = await options.store().analysis(scope, signalId, runId);
        if (!found) return failure(404, "not_found");
        const { state, content, reply } = found;
        return json(200, {
          state,
          ended: isTerminalRunState(state),
          draft:
            reply === null
              ? null
              : readAnalysis(runId, reply, content, options.chat.redact),
        });
      },
    ),

    insights: scoped(false, async (scope, request) => {
      const input = query(request);
      if (!input.success) return failure(400, "invalid_input");
      const { q, offset } = input.data;
      return json(200, {
        projectId: scope.projectId,
        ...(await options.store().listInsights(scope, { query: q, offset })),
      });
    }),

    export: scoped<One>(false, async (scope, request, { signalId }) => {
      const format = new URL(request.url).searchParams.get("format");
      if (format !== "md" && format !== "json") {
        return failure(400, "invalid_input");
      }
      const detail = await options.store().get(scope, signalId);
      if (!detail) return failure(404, "not_found");
      const linked = await options.store().linkedOpportunities(scope, signalId);
      return new Response(
        format === "md"
          ? signalMarkdown(detail, linked)
          : JSON.stringify({ ...detail, opportunities: linked }, null, 2),
        {
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": `${format === "md" ? "text/markdown" : "application/json"}; charset=utf-8`,
            "Content-Disposition": `attachment; filename="signal-${detail.signal.id}.${format}"`,
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }),
  };
}
