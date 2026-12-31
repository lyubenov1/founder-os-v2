import {
  CONTRACT_VERSION,
  UNKNOWN_USAGE,
  type AgentEvent,
  type AgentProvider,
  type AgentRequest,
} from "@founderos/providers";
import { createResearchProvider } from "./research/provider.js";

/*
 * Scripted research for the browser tests, registered only together with the
 * fixture provider. It runs the real steps, but nothing is searched and every
 * text says that it is a scripted test reply.
 */

const page = "https://source.invalid/report";

function reply(prompt: string) {
  if (prompt.includes('{"topic": "...", "questions": ["..."]}'))
    return JSON.stringify({
      topic: "Scripted test subject",
      questions: ["What do small shops pay for such tools?"],
    });
  return prompt.includes("## Earlier assessment")
    ? "Scripted test reply: narrow the idea [1].\n\n## What changed\nThe price is now confirmed [1]."
    : "Scripted test reply: investigate the idea [1].";
}

export function createFixtureResearch() {
  const inner = {
    providerId: "fixture",
    execute(request: AgentRequest) {
      const base = {
        contractVersion: CONTRACT_VERSION as typeof CONTRACT_VERSION,
        runId: request.runId,
        providerSessionId: `fixture-research-${request.runId}`,
        providerTurnId: "fixture-research-turn",
        timestamp: new Date().toISOString(),
      };
      const events: AgentEvent[] = [
        {
          ...base,
          type: "session.started",
          payload: {
            providerId: "fixture",
            resumed: false,
            modelId: "fixture-model",
          },
        },
        {
          ...base,
          type: "message.completed",
          payload: { messageId: "m1", text: reply(request.prompt) },
        },
        { ...base, type: "run.completed", payload: { usage: UNKNOWN_USAGE } },
      ];
      return Promise.resolve({
        status: "started",
        identity: { runId: request.runId },
        events: (async function* () {
          await Promise.resolve();
          yield* events;
        })(),
      });
    },
    cancel: (identity: { runId: string }) =>
      Promise.resolve({ status: "requested", identity }),
  } as unknown as AgentProvider;
  return createResearchProvider({
    inner,
    accessToken: () =>
      Promise.resolve({ status: "ready", accessToken: "fixture" } as Awaited<
        ReturnType<Parameters<typeof createResearchProvider>[0]["accessToken"]>
      >),
    search(request) {
      const action = {
        type: "search" as const,
        queries: ["scripted test query"],
        sources: [page],
      };
      request.onAction?.(action);
      return Promise.resolve({
        status: "completed",
        stop: null,
        code: null,
        httpStatus: 200,
        text: "Scripted finding.",
        citations: [
          { url: page, title: "Scripted test source", start: 16, end: 17 },
        ],
        actions: [action],
        started: 1,
        tokens: null,
        durationMs: 1,
      });
    },
  });
}
