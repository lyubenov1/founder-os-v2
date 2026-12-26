import { UNKNOWN_USAGE } from "@founderos/providers";
import { describe, expect, it } from "vitest";
import type { BrowserEvent, BrowserEventPayload } from "../src/chat/projection";
import { requestErrorText } from "../src/chat/client";
import { chatProviderOptions } from "../src/chat/provider-options";
import {
  interruptCauseText,
  activityText,
  applyEvent,
  emptyActivity,
  groupConversations,
  isFailClosedWarning,
  approvalOutcomeText,
  openApprovals,
  titleFromMessage,
  usageSummary,
  type ChatConversation,
  type RunActivity,
  blockedRunText,
  sessionForecastText,
} from "../src/chat/view";

const runId = "00000000-0000-4000-8000-000000000001";

function event(seq: number, payload: BrowserEventPayload): BrowserEvent {
  return {
    seq,
    runId,
    timestamp: "2026-12-11T10:00:00.000Z",
    ...payload,
  };
}

function play(events: BrowserEvent[], from = emptyActivity(runId)) {
  return events.reduce<RunActivity>(applyEvent, from);
}

const hash = "a".repeat(64);

describe("applyEvent", () => {
  it("streams text, ignores replayed events and joins messages as the server stores them", () => {
    const events = [
      event(1, { type: "session.started", resumed: false, modelId: "m-1" }),
      event(2, { type: "message.delta", messageId: "m1", text: "Hello" }),
      event(3, { type: "message.delta", messageId: "m1", text: " world" }),
      event(4, { type: "message.delta", messageId: "m2", text: "Second" }),
    ];
    const once = play(events);
    // A reconnect replays events already applied.
    const replayed = play(events, once);
    expect(replayed).toBe(once);
    expect(activityText(once)).toBe("Hello world\n\nSecond");
    expect(once.modelId).toBe("m-1");

    const done = play(
      [
        event(5, {
          type: "message.completed",
          messageId: "m1",
          text: "Hello, world",
        }),
        event(6, { type: "run.completed", usage: UNKNOWN_USAGE }),
      ],
      once,
    );
    expect(activityText(done)).toBe("Hello, world\n\nSecond");
    expect(done.terminal).toEqual({ type: "run.completed" });
  });

  it("ignores events of another run", () => {
    const other = {
      ...event(1, { type: "message.delta", messageId: "m1", text: "x" }),
      runId: "other",
    };
    expect(applyEvent(emptyActivity(runId), other).lastSeq).toBe(0);
  });

  it("takes an unfinished message's held-back end from the terminal event", () => {
    const activity = play([
      event(1, { type: "message.delta", messageId: "m1", text: "Working on" }),
      {
        ...event(2, {
          type: "run.interrupted",
          cause: "cancel_requested",
          sideEffects: "none",
          usage: UNKNOWN_USAGE,
        }),
        unfinishedMessages: [
          { messageId: "m1", text: "Working on a long task." },
        ],
      },
    ]);
    expect(activityText(activity)).toBe("Working on a long task.");
    expect(activity.terminal).toEqual({
      type: "run.interrupted",
      cause: "cancel_requested",
      sideEffects: "none",
    });
  });

  it("tracks tools and approvals until they resolve", () => {
    const requested = play([
      event(1, {
        type: "tool.requested",
        toolCallId: "call-1",
        toolName: "shell",
        kind: "command",
        summary: "List files",
      }),
      event(2, {
        type: "approval.requested",
        approvalId: "ap-1",
        kind: "command",
        summary: "Run `ls`",
        actionHash: hash,
        preview: null,
        expiresAt: "2026-12-11T10:10:00.000Z",
      }),
    ]);
    expect(openApprovals(requested, false)).toHaveLength(1);
    expect(openApprovals(requested, true)).toHaveLength(0);
    expect(approvalOutcomeText(null)).toBe("No longer open");
    expect(requested.tools[0]).toMatchObject({
      toolName: "shell",
      state: "requested",
    });

    const resolved = play(
      [
        event(3, {
          type: "approval.resolved",
          approvalId: "ap-1",
          outcome: "denied",
          resolvedBy: "owner",
        }),
        event(4, {
          type: "tool.failed",
          toolCallId: "call-1",
          error: {
            code: "policy_blocked",
            message: "Denied",
            retryable: false,
            retryAfter: null,
          },
        }),
      ],
      requested,
    );
    expect(openApprovals(resolved, false)).toHaveLength(0);
    expect(resolved.approvals[0]!.outcome).toBe("denied");
    expect(resolved.tools[0]!.state).toBe("failed");
  });

  it("keeps fail-closed approval warnings", () => {
    const activity = play([
      event(1, {
        type: "warning",
        code: "approval_kind_unsupported",
        message: "Stopped without approving anything.",
      }),
    ]);
    expect(activity.warnings).toHaveLength(1);
    expect(isFailClosedWarning(activity.warnings[0]!.code)).toBe(true);
    expect(isFailClosedWarning("rate_limited")).toBe(false);
  });
});

describe("usageSummary", () => {
  it("never shows unknown usage or cost as zero", () => {
    for (const usage of [null, UNKNOWN_USAGE]) {
      const summary = usageSummary(usage);
      expect(summary).toEqual({
        tokens: "Tokens unknown",
        cost: "Cost unknown",
      });
    }
    const reported = usageSummary({
      tokens: {
        status: "reported",
        scope: "turn",
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 234,
        reasoningOutputTokens: 0,
        totalTokens: 1234,
      },
      cost: { status: "unknown" },
    });
    expect(reported).toEqual({
      tokens: "1,234 tokens (this turn)",
      cost: "Cost unknown",
    });
  });
});

describe("chatProviderOptions", () => {
  it("offers only providers the turn API accepts, and never calls one working", () => {
    const off = chatProviderOptions({
      fixtureEnabled: false,
      liveProvidersEnabled: false,
    });
    expect(off.map((option) => option.providerId)).toEqual([
      "codex-app-server",
      "claude-code",
    ]);
    expect(off.every((option) => !option.selectable)).toBe(true);
    expect(off[0]).toMatchObject({ status: "Off", health: "Not checked" });
    // Not the opt-in, which would change nothing.
    expect(off[0]!.detail).toContain("not verified");
    expect(off[1]!.detail).toContain("not supported yet");
    expect(off[1]).toMatchObject({ status: "Deferred", selectable: false });

    const fixture = chatProviderOptions({
      fixtureEnabled: true,
      liveProvidersEnabled: false,
    });
    expect(fixture.at(-1)).toMatchObject({
      providerId: "fixture",
      selectable: true,
      test: true,
      billingMode: "Local",
    });

    const live = chatProviderOptions({
      fixtureEnabled: false,
      liveProvidersEnabled: true,
    });
    // Opting in does not offer Codex while its read isolation is unverified.
    expect(live[0]).toMatchObject({
      selectable: false,
      status: "Off",
      health: "Not checked",
      billingMode: null,
      // No "Using ChatGPT plan" while live chat is off.
      usageUrl: null,
    });
    expect(live[0]!.detail).toContain("not verified");
    expect(live[1]!.selectable).toBe(false);
    for (const option of [...off, ...fixture, ...live])
      expect(option.status).not.toMatch(/working|healthy|connected/i);
  });
});

describe("interruptCauseText", () => {
  it("names the owner only for a run the owner cancelled", () => {
    expect(interruptCauseText("cancel_requested", "cancelled")).toBe(
      "You cancelled this run.",
    );
    expect(interruptCauseText("cancel_requested", "interrupted")).toBe(
      "FounderOS stopped this run before it finished.",
    );
  });
});

describe("conversation helpers", () => {
  it("groups conversations by last update", () => {
    const now = new Date(2026, 11, 11, 15, 0);
    const at = (date: Date, id: string): ChatConversation => ({
      id,
      title: id,
      createdAt: date.toISOString(),
      updatedAt: date.toISOString(),
    });
    const groups = groupConversations(
      [
        at(new Date(2026, 11, 11, 9), "today"),
        at(new Date(2026, 11, 10, 9), "yesterday"),
        at(new Date(2026, 11, 6, 9), "week"),
        at(new Date(2026, 10, 1), "older"),
      ],
      now,
    );
    expect(groups.map((group) => [group.label, group.items[0]!.id])).toEqual([
      ["Today", "today"],
      ["Yesterday", "yesterday"],
      ["Previous 7 days", "week"],
      ["Older", "older"],
    ]);
  });

  it("titles a conversation from its first line", () => {
    expect(titleFromMessage("  Hello there\nmore")).toBe("Hello there");
    expect(titleFromMessage("x".repeat(80))).toHaveLength(60);
  });
});

describe("runs that cannot start", () => {
  it("tells a missing registration apart from a refused run", () => {
    const unregistered = requestErrorText({
      status: 503,
      code: "workspace_unregistered",
    });
    expect(unregistered).toContain("pnpm local:setup");
    expect(unregistered).toContain("kept");
    expect(unregistered).not.toContain("will not start");
  });
});

describe("a refused live run and a refused project", () => {
  it("says what happened and what to do", () => {
    const text = blockedRunText("Live providers are off.");
    expect(text).toContain("will not start. Live providers are off.");
    // The button under the run is labelled Stop.
    expect(text).toContain("stop it");
    expect(
      requestErrorText({ status: 409, code: "live_run_active" }),
    ).toContain("Wait for it to finish or stop it");
    expect(
      requestErrorText({ status: 400, code: "history_too_large" }),
    ).toContain("too large");
  });
});

describe("session forecast", () => {
  it("says why a new session will likely start, and nothing otherwise", () => {
    expect(sessionForecastText(null, "Codex")).toBeNull();
    expect(sessionForecastText({ status: "resumed" }, "Codex")).toBeNull();
    expect(sessionForecastText({ status: "new" }, "Codex")).toBe(
      "Your next message will likely start a new Codex session, because the last turn has no session to continue. It will not include the earlier messages unless you select them.",
    );
    expect(
      sessionForecastText({ status: "new_after_unconfirmed_stop" }, "Codex"),
    ).toContain(
      "because the provider did not confirm that the last turn ended.",
    );
    expect(
      sessionForecastText(
        { status: "new_after_change", changed: ["modelId", "context"] },
        "Codex",
      ),
    ).toContain(
      "because the marked documents changed or one the session was given is no longer available and the model changed.",
    );
  });
});
