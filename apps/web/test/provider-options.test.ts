import { providerDeclarations } from "@founderos/providers";
import { describe, expect, it, vi } from "vitest";

const choice = vi.hoisted(() => ({ value: {} }));
vi.mock("../src/chat/run-spec", () => ({
  chooseProvider: () => choice.value,
  liveProvidersEnabled: () => true,
}));

const { chatProviderOptions } = await import("../src/chat/provider-options");
const { codexChatOn } = await import("../src/chat/page-providers");

const codex = () =>
  chatProviderOptions({
    fixtureEnabled: false,
    liveProvidersEnabled: true,
  })[0]!;

describe("the ChatGPT plan label", () => {
  it("links usage only when a turn would use the plan", () => {
    const declaration = providerDeclarations[0];
    choice.value = { status: "usable", declaration, billingMode: "plan" };
    expect(codex()).toMatchObject({
      selectable: true,
      billingMode: "ChatGPT plan",
      usageUrl: "https://chatgpt.com/settings/usage",
    });
    choice.value = { status: "usable", declaration, billingMode: "local" };
    expect(codex().usageUrl).toBeNull();
    choice.value = { status: "unavailable", reason: "Off." };
    expect(codex().usageUrl).toBeNull();
  });

  it("turns the notice's live chat on only where the chat page would", () => {
    const declaration = providerDeclarations[0];
    choice.value = { status: "usable", declaration, billingMode: "plan" };
    expect(codexChatOn(1)).toBe(true);
    // More than one project keeps live chat off on the chat page.
    expect(codexChatOn(2)).toBe(false);
    choice.value = { status: "unavailable", reason: "Off." };
    expect(codexChatOn(1)).toBe(false);
  });
});
