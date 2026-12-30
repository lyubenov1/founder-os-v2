import { fixtureProviderEnabled } from "@founderos/worker/fixture-provider";
import { chatProviderOptions } from "./provider-options";
import { liveProvidersEnabled } from "./run-spec";

/** The provider choices of the chat page. */
export const pageProviderOptions = () =>
  chatProviderOptions({
    fixtureEnabled: fixtureProviderEnabled(),
    liveProvidersEnabled: liveProvidersEnabled(),
  });

/** Whether live Codex chat is on, by the chat page's own check. */
export const codexChatOn = () =>
  pageProviderOptions().some(
    (option) => option.providerId === "codex-app-server" && option.selectable,
  );
