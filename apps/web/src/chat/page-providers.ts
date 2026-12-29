import { fixtureProviderEnabled } from "@founderos/worker/fixture-provider";
import { liveIsolationMessage } from "./refusals";
import { chatProviderOptions } from "./provider-options";
import { liveProvidersEnabled } from "./run-spec";

/**
 * The provider choices of the chat page for a workspace with this many open
 * projects. Refused again by the server at turn creation and at claim.
 */
export function pageProviderOptions(
  projectCount: number,
  env: { fixtureEnabled: boolean; liveProvidersEnabled: boolean } = {
    fixtureEnabled: fixtureProviderEnabled(),
    liveProvidersEnabled: liveProvidersEnabled(),
  },
) {
  return chatProviderOptions(env).map((option) =>
    projectCount > 1 && option.providerId !== "fixture" && option.selectable
      ? {
          ...option,
          selectable: false,
          status: "Off",
          detail: liveIsolationMessage,
          billingMode: null,
          usageUrl: null,
        }
      : option,
  );
}

/** Whether live Codex chat is on, by the chat page's own check. */
export const codexChatOn = (projectCount: number) =>
  pageProviderOptions(projectCount).some(
    (option) => option.providerId === "codex-app-server" && option.selectable,
  );
