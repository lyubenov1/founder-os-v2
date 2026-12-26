import type {
  CapabilityName,
  CapabilitySet,
  CapabilityState,
  ProviderDeclaration,
} from "./capabilities.js";
import type { EvidenceRef } from "./primitives.js";
import { CONTRACT_VERSION } from "./primitives.js";

const PROVIDER_COMPATIBILITY = "docs/PROVIDER_COMPATIBILITY.md";
const APP_SERVER_DOCS = "https://developers.openai.com/codex/app-server/";
const CONFIG_REFERENCE = "https://developers.openai.com/codex/config-reference";
const PREVIEW_LIMITS =
  "https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations";
const LIFECYCLE_FIXTURES = "tests/fixtures/providers/codex/lifecycle";

/** The installed codex-cli 0.174.0 generated schema declares these methods. */
function schema(methods: string): EvidenceRef {
  return {
    kind: "schema",
    ref: PROVIDER_COMPATIBILITY,
    note: `codex-cli 0.174.0 schema: ${methods}`,
  };
}

/** Live run on codex-cli 0.174.0, native Codex ChatGPT sign-in. */
function live(note: string): EvidenceRef {
  return { kind: "live", ref: PROVIDER_COMPATIBILITY, note };
}

function fixtures(names: string): EvidenceRef {
  return { kind: "fixture", ref: LIFECYCLE_FIXTURES, note: names };
}

const docs: EvidenceRef = { kind: "documentation", ref: APP_SERVER_DOCS };
const notVerified = "Not verified yet, so it is not used.";

function supported(evidence: EvidenceRef[]): CapabilityState {
  return { status: "supported", evidence };
}

function unverified(
  evidence: EvidenceRef[],
  reason = notVerified,
): CapabilityState {
  return { status: "unverified", reason, evidence };
}

/**
 * Reconciled with the live lifecycle runs on codex-cli 0.174.0. The
 * authorized worker smoke on 0.176.0 re-verified streaming, native threads
 * and resume, interruption and command-approval denial; the other live
 * evidence is from 0.174.0. Those turns used the native Codex ChatGPT sign-in
 * in an isolated Codex home. The acceptance on 0.179.0 used FounderOS's own
 * plan connection: streaming, native threads, resume, interruption, file
 * approval, tools and token usage. See docs/PROVIDER_COMPATIBILITY.md.
 */
const codexCapabilities: CapabilitySet = {
  streaming: supported([
    live("86 item/agentMessage/delta between turn/started and turn/completed"),
    fixtures("stream-followup.json"),
  ]),
  nativeThreads: supported([
    live(
      "thread/start with cwd, read-only sandbox and on-request approvals; follow-up turn recalled turn 1",
    ),
    fixtures("stream-followup.json"),
  ]),
  resume: supported([
    live(
      "thread/resume in a new process after a clean exit and after SIGTERM mid-turn; the killed turn reads as interrupted",
    ),
    fixtures("restart-resume.json, process-exit.json"),
  ]),
  interrupt: supported([
    live("turn/interrupt returned {}; turn/completed interrupted 11 ms later"),
    fixtures("interrupt.json"),
  ]),
  approvals: supported([
    live(
      "command and file-change approvals accepted and declined once each, bound to thread and turn; permission approvals not triggered",
    ),
    fixtures(
      "approval-accept.json, approval-deny.json, file-approval-accept.json, file-approval-deny.json",
    ),
    {
      kind: "documentation",
      ref: PROVIDER_COMPATIBILITY,
      note: "Only command and file_change kinds; see codexApprovalKindStatus",
    },
  ]),
  tools: supported([
    live(
      "built-in commandExecution ran without approval in the read-only sandbox; fileChange ran after approval",
    ),
    fixtures("harmless-tool.json, file-approval-accept.json"),
    {
      kind: "documentation",
      ref: PROVIDER_COMPATIBILITY,
      note: "Built-in Codex tools only; see checkCodexRequest",
    },
  ]),
  mcp: unverified(
    [
      live(
        "mcpServer/startupStatus/updated for the built-in codex_apps, even in an isolated home; no configured server was exercised",
      ),
      {
        kind: "documentation",
        ref: CONFIG_REFERENCE,
        note: "Whether features.apps stops codex_apps is unverified",
      },
      {
        kind: "documentation",
        ref: PREVIEW_LIMITS,
        note: "The plan route preview lists no hosted MCP",
      },
    ],
    "Not verified yet. Codex may still start its own built-in apps server, although FounderOS asks it not to.",
  ),
  structuredOutput: unverified([schema("turn/start outputSchema"), docs]),
  attachments: unverified([schema("thread/attachment/*"), docs]),
  tokenUsage: supported([
    live(
      "thread/tokenUsage/updated with last-turn and thread totals per turn; plan cost unknown",
    ),
    fixtures("file-approval-accept.json, file-approval-deny.json"),
  ]),
};

/** The opt-in worker adapter passed the live acceptance on 0.179.0. */
export const codexAppServerDeclaration: ProviderDeclaration = {
  contractVersion: CONTRACT_VERSION,
  providerId: "codex-app-server",
  displayName: "Codex App Server",
  availability: { status: "available" },
  runtime: { name: "codex-cli", version: "0.179.0" },
  // Documented routes. Neither is enabled until the owner configures it.
  billingModes: ["plan", "api"],
  capabilities: codexCapabilities,
  lastVerifiedAt: "2026-12-26",
};

const claudeDeferred: CapabilityState = {
  status: "blocked",
  reason: "Claude integration is not supported yet.",
  evidence: [
    {
      kind: "documentation",
      ref: PROVIDER_COMPATIBILITY,
      note: "Manual native CLI handoff checked; no mode approved",
    },
  ],
};

/**
 * Claude Code is deferred. No mode is approved, so no billing
 * mode is offered and every capability is blocked.
 */
export const claudeCodeDeclaration: ProviderDeclaration = {
  contractVersion: CONTRACT_VERSION,
  providerId: "claude-code",
  displayName: "Claude Code",
  availability: {
    status: "deferred",
    reason: "Claude integration is not supported yet.",
  },
  runtime: null,
  billingModes: [],
  capabilities: Object.fromEntries(
    (Object.keys(codexCapabilities) as CapabilityName[]).map((name) => [
      name,
      claudeDeferred,
    ]),
  ) as CapabilitySet,
  lastVerifiedAt: null,
};

export const providerDeclarations = [
  codexAppServerDeclaration,
  claudeCodeDeclaration,
] as const;
