import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlanPrivacyNotice } from "../app/settings/plan-privacy-notice";
import { codexChatOn, pageProviderOptions } from "../src/chat/page-providers";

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

  it("follows the chat page, which needs the opt-in and a single project", () => {
    // The opt-in is not set here.
    expect(codexChatOn(1)).toBe(false);
    const selectable = (projects: number, liveProvidersEnabled: boolean) =>
      pageProviderOptions(projects, {
        fixtureEnabled: true,
        liveProvidersEnabled,
      }).find((option) => option.providerId === "codex-app-server")?.selectable;
    expect(selectable(1, true)).toBe(true);
    expect(selectable(1, false)).toBe(false);
    expect(selectable(2, true)).toBe(false);
  });
});
