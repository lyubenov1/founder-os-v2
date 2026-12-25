import { fixtureProviderEnabled } from "@founderos/worker/fixture-provider";
import { chatProviderOptions } from "../src/chat/provider-options";
import { liveProvidersEnabled } from "../src/chat/run-spec";

/** Display names by provider ID, for server pages. */
export function providerNames(): Record<string, string> {
  return Object.fromEntries(
    chatProviderOptions({
      fixtureEnabled: fixtureProviderEnabled(),
      liveProvidersEnabled: liveProvidersEnabled(),
    }).map((option) => [option.providerId, option.displayName]),
  );
}
