import { RESEARCH_AGENT_VERSION, type RunSpec } from "@founderos/agents";
import { branchSandboxDir } from "@founderos/core/workspace-location";
import {
  codexChatRefusal,
  providerDeclarations,
  type BillingMode,
  type ProviderDeclaration,
  type ProviderId,
} from "@founderos/providers";
import { fixtureProviderDeclaration } from "@founderos/providers/fixture";

/*
 * The server builds every run's configuration. The browser chooses
 * only the provider, optionally the model, and the context. Agent and policy versions
 * are fixed placeholders without a stored definition, and a chat run uses no
 * skills. Pages and exports show the placeholders as "Built-in chat"; the
 * stored values decide whether a session continues. A run never defaults to
 * paid API billing.
 */

export const CHAT_AGENT_VERSION = "founderos-chat-default.v0";
const CHAT_POLICY_VERSION = "founderos-chat-policy.v0";
/**
 * Recorded only for a turn without context. When the server compiles
 * context for a turn, the run records that manifest instead.
 */
const CHAT_CONTEXT_MANIFEST = "context-none.v0";

const CHAT_LIMITS = {
  maxDurationMs: 30 * 60 * 1000,
  maxOutputBytes: 4 * 1024 * 1024,
  maxToolCalls: 50,
} as const;

/** Billing modes a chat run may use without a separate spending decision. */
const unmeteredModes: readonly BillingMode[] = ["plan", "local"];

type ProviderChoice =
  | {
      status: "usable";
      declaration: ProviderDeclaration;
      billingMode: BillingMode;
    }
  | { status: "unavailable"; reason: string };

/**
 * Opt-in for chat with live providers. Off by default. Live Codex chat is
 * also refused until read isolation is verified, whatever this flag says.
 */
const liveProvidersFlag = "FOUNDEROS_CHAT_LIVE_PROVIDERS";

export function liveProvidersEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return env[liveProvidersFlag] === "1";
}

/**
 * Whether a new turn may use the provider. A provider must be declared
 * available and offer an unmetered billing mode. The fixture provider is
 * usable only when the test flag enables it in the web app and worker.
 */
export function chooseProvider(
  providerId: ProviderId,
  options: { fixtureEnabled: boolean; liveProvidersEnabled?: boolean },
): ProviderChoice {
  if (providerId === "fixture") {
    return options.fixtureEnabled
      ? {
          status: "usable",
          declaration: fixtureProviderDeclaration,
          billingMode: "local",
        }
      : {
          status: "unavailable",
          reason: "The fixture provider is not enabled.",
        };
  }
  // Reasons that no setting removes come before the owner's opt-in.
  if (providerId === "codex-app-server") {
    const reason = codexChatRefusal();
    if (reason) return { status: "unavailable", reason };
  }
  const declaration = providerDeclarations.find(
    (candidate) => candidate.providerId === providerId,
  );
  if (!declaration) {
    return { status: "unavailable", reason: "Unknown provider." };
  }
  if (declaration.availability.status !== "available") {
    return { status: "unavailable", reason: declaration.availability.reason };
  }
  if (!options.liveProvidersEnabled) {
    return {
      status: "unavailable",
      reason: `Live chat providers are off. Set ${liveProvidersFlag}=1 to allow them.`,
    };
  }
  const billingMode = unmeteredModes.find((mode) =>
    declaration.billingModes.includes(mode),
  );
  if (!billingMode) {
    return {
      status: "unavailable",
      reason:
        "The provider offers no billing mode that chat may use without a spending decision.",
    };
  }
  return { status: "usable", declaration, billingMode };
}

export function chatRunSpec(input: {
  providerId: ProviderId;
  billingMode: BillingMode;
  modelId?: string;
  workspace: { id: string; dir: string };
  branchId: string;
  research?: boolean;
}): RunSpec {
  return {
    providerId: input.providerId,
    ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
    billingMode: input.billingMode,
    agentVersionId: input.research
      ? RESEARCH_AGENT_VERSION
      : CHAT_AGENT_VERSION,
    skillVersionIds: [],
    policyVersionId: CHAT_POLICY_VERSION,
    contextManifestId: CHAT_CONTEXT_MANIFEST,
    execution: {
      workspaceId: input.workspace.id,
      sandboxDir: branchSandboxDir(input.workspace.dir, input.branchId),
      tools: [],
      limits: { ...CHAT_LIMITS },
    },
  };
}
