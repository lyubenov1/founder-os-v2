import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PlanPrivacyNotice } from "../app/settings/plan-privacy-notice";
import { codexChatOn } from "../src/chat/page-providers";

const notice = (chatOn: boolean) =>
  renderToStaticMarkup(createElement(PlanPrivacyNotice, { chatOn }));

describe("the plan privacy notice", () => {
  it("says whether live chat is on", () => {
    expect(notice(false)).toContain("Live chat is off, so no messages");
    expect(notice(false)).not.toContain("Live chat is on");
    expect(notice(true)).toContain("Live chat is on. For each message");
    expect(notice(true)).not.toContain("Live chat is off");
    for (const text of [notice(false), notice(true)]) {
      expect(text).toContain("earlier messages of the conversation");
      expect(text).toContain("FounderOS denies");
      expect(text).not.toContain("can itself use the network");
      expect(text).toContain("stays valid until you sign out");
    }
  });

  it("follows the chat page, which needs the opt-in", () => {
    // The opt-in is not set here.
    expect(codexChatOn()).toBe(false);
    vi.stubEnv("FOUNDEROS_CHAT_LIVE_PROVIDERS", "1");
    expect(codexChatOn()).toBe(true);
    vi.unstubAllEnvs();
  });
});
