import { createHash } from "node:crypto";
import { createApprovalStore } from "@founderos/agents";
import type { Database } from "@founderos/database/connection";
import {
  UNKNOWN_USAGE,
  type AgentProvider,
  type ApprovalPreview,
  type ProviderId,
} from "@founderos/providers";
import {
  createFixtureProvider,
  type FixtureEvent,
  type FixtureScript,
} from "@founderos/providers/fixture";

/*
 * The deterministic fixture provider for end-to-end tests of the chat API.
 * It is registered only when FOUNDEROS_FIXTURE_PROVIDER=1, in both
 * the web app and the worker. It replays scripted streams, never contacts a
 * provider and reads no credentials. A turn plays the script its message
 * names; any other message fails with a typed error. The analysis scripts are
 * also played when the message only contains their name, as the request made
 * from a signal does; their replies are scripted, not an assessment.
 */

export const fixtureProviderFlag = "FOUNDEROS_FIXTURE_PROVIDER";

export function fixtureProviderEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return env[fixtureProviderFlag] === "1";
}

const session = "fixture-session";
const turn = "fixture-turn";

function delta(messageId: string, text: string): FixtureEvent {
  return {
    type: "message.delta",
    providerSessionId: session,
    providerTurnId: turn,
    payload: { messageId, text },
  };
}

const started: FixtureEvent = {
  type: "session.started",
  providerSessionId: session,
  providerTurnId: turn,
  payload: { providerId: "fixture", resumed: false, modelId: null },
};

function completed(messageId: string, text: string): FixtureEvent {
  return {
    type: "message.completed",
    providerSessionId: session,
    providerTurnId: turn,
    payload: { messageId, text },
  };
}

const done: FixtureEvent = {
  type: "run.completed",
  providerSessionId: session,
  providerTurnId: turn,
  payload: { usage: UNKNOWN_USAGE },
};

/** Words streamed one by one, `delayMs` apart. */
function words(messageId: string, text: string, delayMs: number) {
  return text.split(" ").map((word, index) => ({
    kind: "emit" as const,
    delayMs,
    event: delta(messageId, index === 0 ? word : ` ${word}`),
  }));
}

const streamText =
  "This reply comes from the FounderOS fixture provider. It streams one word at a time so a test can reconnect in the middle.";

/** Markdown with content that must stay inert. `.invalid` never resolves. */
const markdownText = [
  "# Report",
  "| Item | State |\n| --- | --- |\n| one | ready |",
  "```\nconst answer = 42;\n```",
  "[Read more](https://link.invalid/page) [bad](javascript:alert(1))",
  "![chart](https://image.invalid/pixel.png)",
  "![ref][pixel]\n\n[pixel]: https://reference.invalid/pixel.png",
  '<img src="https://html.invalid/pixel.png" onerror="alert(1)">',
  '<iframe src="https://frame.invalid/"></iframe>',
  "<style>body { background: url(https://style.invalid/bg.png) }</style>",
  "<script>alert(1)</script>",
].join("\n\n");

/** What a signal must say for every excerpt but one of this reply to be in it. */
const analysisText = JSON.stringify({
  summary: "Scripted test reply: a post that sells a course.",
  verdict: "promotional",
  scores: [
    { dimension: "evidenceQuality", value: 2, rationale: "No numbers given." },
    { dimension: "novelty", value: null, rationale: "Cannot be judged." },
  ],
  claims: [
    {
      text: "Revenue doubled in a week",
      kind: "fact",
      // A reply cannot make a claim count as checked.
      status: "supported",
      excerpt: "doubled revenue",
      limitations: "The post shows no accounts.",
    },
    {
      text: "Everyone can do it",
      kind: "promotion",
      status: "unverified",
      excerpt: "words the post does not have",
      limitations: "",
    },
  ],
  insights: [
    {
      statement: "Treat the post as marketing",
      sources: [1],
      implications: "Ask for numbers before acting.",
    },
  ],
  opportunities: [
    {
      customer: "Small shops",
      problem: "Cannot tell advice from advertising",
      proposedSolution: "A checklist for such posts",
      assumptions: ["Shops read such posts"],
    },
  ],
  actions: ["Ask the author for accounts"],
  limitations: ["Only the post itself was read"],
});

/** A scripted reply to a request made from a signal. */
function analysisScript(text: string): FixtureScript {
  return {
    embedded: true,
    steps: [
      { kind: "emit", event: started },
      { kind: "emit", event: completed("m1", text) },
      { kind: "emit", event: done },
    ],
  };
}

const listPreview = {
  kind: "command" as const,
  command: "ls",
  cwd: "/sandbox",
};

/** An approval script with the given preview, or none. */
function approvalScript(
  name: string,
  preview?: ApprovalPreview,
): FixtureScript {
  return {
    steps: [
      { kind: "emit", event: started },
      {
        kind: "request_approval",
        providerRequestId: `fixture-request-${name}`,
        approvalKind: preview?.kind ?? "command",
        summary: "A scripted request for approval",
        actionHash: createHash("sha256").update(name).digest("hex"),
        ...(preview ? { preview } : {}),
        expiresInMs: 10 * 60 * 1000,
        approved: [completed("m1", "The action ran.")],
        denied: [completed("m1", "The action was not run.")],
      },
      { kind: "emit", event: done },
    ],
  };
}

/** Script names, sent as the message text. */
export const fixtureScripts: Readonly<Record<string, FixtureScript>> = {
  /** About three seconds of streaming, then success. */
  "fixture:stream": {
    steps: [
      { kind: "emit", event: started },
      ...words("m1", streamText, 120),
      { kind: "emit", event: completed("m1", streamText) },
      { kind: "emit", event: done },
    ],
  },
  "fixture:markdown": {
    steps: [
      { kind: "emit", event: started },
      { kind: "emit", event: delta("m1", markdownText) },
      { kind: "emit", event: completed("m1", markdownText) },
      { kind: "emit", event: done },
    ],
  },
  /** Scripted test replies to an analysis request: good, not JSON, cut off. */
  "fixture:analysis-good": analysisScript(
    `\`\`\`json\n${analysisText}\n\`\`\``,
  ),
  "fixture:analysis-malformed": analysisScript(
    "Scripted test reply: this is prose, not the shape that was asked for.",
  ),
  "fixture:analysis-partial": analysisScript(
    analysisText.slice(0, analysisText.indexOf('"insights"')),
  ),
  /** Writes a Codex-home path split across two deltas, for redaction tests. */
  "fixture:paths": {
    steps: [
      { kind: "emit", event: started },
      { kind: "emit", event: delta("m1", "Reading /var/data/codex-") },
      { kind: "emit", delayMs: 300, event: delta("m1", "home/auth.json now.") },
      {
        kind: "emit",
        event: completed("m1", "Reading /var/data/codex-home/auth.json now."),
      },
      { kind: "emit", event: done },
    ],
  },
  /** Streams a little, then runs until cancelled. */
  "fixture:long": {
    steps: [
      { kind: "emit", event: started },
      ...words("m1", "Working on a long task.", 50),
      { kind: "wait_for_cancel" },
    ],
  },
  /** An approval without a preview: it can only be denied. */
  "fixture:approval-no-preview": approvalScript("no-preview"),
  /**
   * A file change long enough to scroll, with text that looks like markup.
   * Only its last file is cut, so it can only be denied.
   */
  "fixture:approval-files": approvalScript("files", {
    kind: "file_change",
    files: Array.from({ length: 12 }, (_, index) => ({
      path: `notes/file-${index + 1}.md`,
      change: "add" as const,
      movePath: null,
      addedLines: 3,
      removedLines: 0,
      excerpt: `<img src=x onerror=alert(1)>\n${"long ".repeat(40)}\nend`,
      incomplete: index === 11 ? ("cut" as const) : null,
    })),
    truncated: true,
  }),
  /** A file change shown completely, so it can be approved. */
  "fixture:approval-file": approvalScript("file", {
    kind: "file_change",
    files: [
      {
        path: "notes/plan.md",
        change: "add",
        movePath: null,
        addedLines: 2,
        removedLines: 0,
        excerpt: "# Plan\nShip it\n",
        incomplete: null,
      },
    ],
    truncated: false,
  }),
  /** Asks for an approval that expires after a moment, and waits. */
  "fixture:approval-expiry": {
    steps: [
      { kind: "emit", event: started },
      {
        kind: "request_approval",
        providerRequestId: "fixture-request-expiring",
        approvalKind: "command",
        summary: "Run `ls` in the sandbox directory",
        actionHash: createHash("sha256")
          .update("fixture:approval-expiry:ls")
          .digest("hex"),
        preview: listPreview,
        expiresInMs: 1_500,
        approved: [completed("m1", "The command ran.")],
      },
      { kind: "emit", event: done },
    ],
  },
  /** Asks to run a harmless command and waits for the owner's decision. */
  "fixture:approval": {
    steps: [
      { kind: "emit", event: started },
      {
        kind: "emit",
        event: {
          type: "tool.requested",
          providerSessionId: session,
          providerTurnId: turn,
          payload: {
            toolCallId: "call-1",
            toolName: "shell",
            kind: "command",
            summary: "List the files in the sandbox directory",
          },
        },
      },
      {
        kind: "request_approval",
        providerRequestId: "fixture-request-1",
        approvalKind: "command",
        summary: "Run `ls` in the sandbox directory",
        actionHash: createHash("sha256")
          .update("fixture:approval:ls")
          .digest("hex"),
        preview: listPreview,
        expiresInMs: 10 * 60 * 1000,
        approved: [
          {
            type: "tool.started",
            providerSessionId: session,
            providerTurnId: turn,
            payload: { toolCallId: "call-1" },
          },
          {
            type: "tool.completed",
            providerSessionId: session,
            providerTurnId: turn,
            payload: {
              toolCallId: "call-1",
              summary: "Listed the files",
              artifactId: null,
            },
          },
          completed("m1", "The command ran."),
        ],
        denied: [completed("m1", "The command was not run.")],
      },
      { kind: "emit", event: done },
    ],
  },
};

/** The fixture provider connected to the approval store, as a real adapter is. */
export function createWorkerFixtureProvider(db: Database): AgentProvider {
  const approvals = createApprovalStore(db);
  return createFixtureProvider({
    scripts: fixtureScripts,
    perRunNativeIds: true,
    approvals: {
      async record(request) {
        const result = await approvals.request(
          {
            runId: request.identity.runId,
            ...(request.identity.providerSessionId === undefined
              ? {}
              : { providerSessionId: request.identity.providerSessionId }),
            ...(request.identity.providerTurnId === undefined
              ? {}
              : { providerTurnId: request.identity.providerTurnId }),
            providerRequestId: request.providerRequestId,
            kind: request.kind,
            summary: request.summary,
            actionHash: request.actionHash,
            preview: request.preview,
            policyVersionId: "fixture-policy",
            riskTier: "R1",
            expiresInMs: request.expiresInMs,
          },
          { kind: "provider", id: "fixture" },
        );
        return result.status === "requested"
          ? {
              approvalId: result.approval.id,
              expiresAt: result.approval.expiresAt,
            }
          : null;
      },
      async consume(pending) {
        const result = await approvals.consume(
          {
            approvalId: pending.payload.approvalId,
            runId: pending.runId,
            ...(pending.providerSessionId === undefined
              ? {}
              : { providerSessionId: pending.providerSessionId }),
            ...(pending.providerTurnId === undefined
              ? {}
              : { providerTurnId: pending.providerTurnId }),
            providerRequestId: pending.payload.providerRequestId,
            actionHash: pending.payload.actionHash,
          },
          { kind: "provider", id: "fixture" },
        );
        return result.status === "consumed";
      },
    },
  });
}

/** Providers the worker registers. Production has none until the Codex adapter. */
export function workerProviders(
  db: Database,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Map<ProviderId, AgentProvider> {
  const providers = new Map<ProviderId, AgentProvider>();
  if (fixtureProviderEnabled(env)) {
    providers.set("fixture", createWorkerFixtureProvider(db));
  }
  return providers;
}
