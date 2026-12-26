import {
  CHATGPT_USAGE_SETTINGS_URL,
  providerDeclarations,
  type CapabilityName,
  type ProviderDeclaration,
  type ProviderId,
} from "@founderos/providers";
import { fixtureProviderDeclaration } from "@founderos/providers/fixture";
import { providerStatusLabel } from "../provider-status";
import { chooseProvider } from "./run-spec";

/*
 * The provider choices the chat composer shows. Whether a provider
 * can be selected comes from the same rule the API enforces when a turn
 * starts (`chooseProvider`), so the UI never offers a provider the server
 * would refuse. Health is not probed yet: it is shown as not checked, never
 * as working.
 */

const shownCapabilities: readonly CapabilityName[] = [
  "streaming",
  "interrupt",
  "approvals",
  "tokenUsage",
];

const capabilityLabels: Partial<Record<CapabilityName, string>> = {
  streaming: "Streaming",
  interrupt: "Interrupt",
  approvals: "Approvals",
  tokenUsage: "Token usage",
};

export type ChatProviderOption = {
  providerId: ProviderId;
  displayName: string;
  /** Whether a new turn may use it now. */
  selectable: boolean;
  /** Short status, never "working" unless a check says so. */
  status: string;
  /** Why it cannot be selected, or what to know before using it. */
  detail: string;
  health: string;
  billingMode: string | null;
  /** Where to manage plan usage, only when a turn would use the ChatGPT plan. */
  usageUrl: string | null;
  capabilities: { name: string; status: string }[];
  /** The scripted test provider. */
  test: boolean;
};

function option(
  declaration: ProviderDeclaration,
  options: { fixtureEnabled: boolean; liveProvidersEnabled: boolean },
): ChatProviderOption {
  const test = declaration.providerId === "fixture";
  const choice = chooseProvider(declaration.providerId, options);
  const capabilities = shownCapabilities.map((name) => ({
    name: capabilityLabels[name] ?? name,
    status: providerStatusLabel(declaration.capabilities[name].status),
  }));
  const common = {
    providerId: declaration.providerId,
    displayName: declaration.displayName,
    health: "Not checked",
    capabilities,
    test,
  };
  if (choice.status !== "usable") {
    const availability = declaration.availability.status;
    return {
      ...common,
      selectable: false,
      status:
        availability === "available"
          ? "Off"
          : providerStatusLabel(availability),
      detail: choice.reason,
      billingMode: null,
      usageUrl: null,
    };
  }
  return {
    ...common,
    selectable: true,
    status: test ? "Test fixture" : "Selectable",
    detail: test
      ? "Replays scripted test streams. Nothing is sent to a real provider."
      : "Health is not checked before a run. A run reports its own errors.",
    billingMode: choice.billingMode === "plan" ? "ChatGPT plan" : "Local",
    usageUrl: choice.billingMode === "plan" ? CHATGPT_USAGE_SETTINGS_URL : null,
  };
}

export function chatProviderOptions(options: {
  fixtureEnabled: boolean;
  liveProvidersEnabled: boolean;
}): ChatProviderOption[] {
  const declarations: ProviderDeclaration[] = [...providerDeclarations];
  if (options.fixtureEnabled) declarations.push(fixtureProviderDeclaration);
  return declarations.map((declaration) => option(declaration, options));
}
