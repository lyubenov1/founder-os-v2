import { expect, it, vi } from "vitest";

import { chooseProvider } from "../src/chat/run-spec";

// As on the day that Codex read isolation is verified.
vi.mock("@founderos/providers", async (original) => ({
  ...(await original<typeof import("@founderos/providers")>()),
  codexChatRefusal: () => null,
}));

it("keeps a verified provider off until the owner opts in", () => {
  const choose = (liveProvidersEnabled?: boolean) =>
    chooseProvider("codex-app-server", {
      fixtureEnabled: true,
      liveProvidersEnabled,
    });
  for (const choice of [choose(), choose(false)])
    expect(choice).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining(
        "FOUNDEROS_CHAT_LIVE_PROVIDERS",
      ) as string,
    });
  expect(choose(true).status).toBe("usable");
});
