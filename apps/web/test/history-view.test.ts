import type { RunRecord } from "@founderos/agents";
import { describe, expect, it } from "vitest";
import type { BrowserEvent } from "../src/chat/projection";
import { createEventProjector, createRedactor } from "../src/chat/projection";
import {
  createEventBudget,
  exportRedactor,
  runExport,
} from "../src/history/export";
import {
  addToTimeline,
  carriedOutText,
  emptyTimeline,
  failureText,
  parseRunFilters,
  runDuration,
  runsApiPath,
  runsPageUrl,
  versionText,
} from "../src/history/view";
import { chatRunSpec } from "../src/chat/run-spec";

describe("run filters", () => {
  it("keeps valid values and drops the rest", () => {
    expect(
      parseRunFilters({
        state: "active",
        from: "2026-03-01",
        to: "2026-02-30",
        before: "x",
      }),
    ).toEqual({ state: "active", from: "2026-03-01", to: "", before: "x" });
    expect(parseRunFilters({ state: ["failed"], from: "nope" })).toEqual({
      state: "",
      from: "",
      to: "",
      before: "",
    });
  });

  it("asks for whole local days, the last one included", () => {
    const url = new URL(
      runsApiPath({
        state: "",
        from: "2026-03-01",
        to: "2026-03-01",
        before: "",
      }),
      "http://local",
    );
    expect(url.searchParams.get("since")).toBe(
      new Date(2026, 2, 1).toISOString(),
    );
    expect(url.searchParams.get("until")).toBe(
      new Date(2026, 2, 2).toISOString(),
    );
    expect(url.searchParams.has("state")).toBe(false);
  });

  it("keeps the filters and cursor in the page URL", () => {
    expect(
      runsPageUrl("p", { state: "failed", from: "", to: "", before: "c" }),
    ).toBe("/runs?project=p&state=failed&before=c");
  });
});

describe("run facts", () => {
  it("never invents a duration", () => {
    const at = "2026-03-01T00:00:00.000Z";
    expect(
      runDuration({ state: "running", startedAt: at, endedAt: null }),
    ).toBe("In progress");
    expect(
      runDuration({ state: "cancelled", startedAt: null, endedAt: at }),
    ).toBe("Never started");
  });

  it("does not claim a used approval ran", () => {
    expect(carriedOutText("consumed")).toMatch(/^Unknown/);
    expect(carriedOutText("denied")).toBe("Not carried out");
  });

  it("leaves deltas and replays out of the timeline", () => {
    const base = { runId: "r", timestamp: "2026-03-01T00:00:00.000Z" };
    const events: BrowserEvent[] = [
      {
        ...base,
        seq: 1,
        type: "session.started",
        resumed: false,
        modelId: null,
      },
      { ...base, seq: 2, type: "message.delta", messageId: "m", text: "a" },
      { ...base, seq: 3, type: "tool.started", toolCallId: "t" },
    ];
    const timeline = [...events, ...events].reduce(
      addToTimeline,
      emptyTimeline,
    );
    expect(timeline.entries.map((entry) => entry.seq)).toEqual([1, 3]);
  });

  it.each([
    ["cancel_requested", "Run stopped before it finished"],
    ["timeout", "Run interrupted"],
  ])("tells a requested stop from an interruption: %s", (cause, title) => {
    const event = {
      runId: "r",
      timestamp: "2026-03-01T00:00:00.000Z",
      seq: 1,
      type: "run.interrupted",
      cause,
      sideEffects: "none",
    } as BrowserEvent;
    expect(addToTimeline(emptyTimeline, event).entries).toMatchObject([
      { title, detail: "" },
    ]);
  });
});

describe("run export", () => {
  const run = {
    id: "run",
    conversationId: "conversation",
    state: "succeeded",
    providerId: "fixture",
    modelId: null,
    billingMode: "local",
    agentVersionId: "agent",
    skillVersionIds: [],
    policyVersionId: "policy",
    createdAt: "2026-03-01T00:00:00.000Z",
    startedAt: null,
    endedAt: null,
    error: null,
    usage: null,
    terminationIntent: null,
    interruptCause: null,
    sideEffects: null,
    historyMessageIds: [],
    projectId: "project",
    lastEventSeq: 3,
    providerSessionId: "native-session",
    providerTurnId: "native-turn",
    ownerId: "worker-owner",
  } as unknown as RunRecord;
  const event: BrowserEvent = {
    seq: 1,
    runId: "run",
    timestamp: "2026-03-01T00:00:00.000Z",
    type: "warning",
    code: "note",
    message: "Wrote /srv/private/space/notes.md",
  };
  const redact = exportRedactor(createRedactor([]), [
    { path: "/srv/private/space", marker: "[workspace]" },
    { path: "/srv/private/sandboxes/space", marker: "[sandboxes]" },
    { path: "/opt/my app", marker: "[checkout]" },
  ]);
  const build = (events: BrowserEvent[]) =>
    runExport({
      run,
      context: null,
      approvals: [],
      events,
      redact,
      exportedAt: "2026-03-02T00:00:00.000Z",
    });

  it("names the chat's own versions and keeps any other as it is", () => {
    expect(build([]).run).toMatchObject({
      agentVersionId: "agent",
      policyVersionId: "policy",
    });
    const file = runExport({
      run: {
        ...run,
        agentVersionId: "founderos-chat-default.v0",
        policyVersionId: "founderos-chat-policy.v0",
      },
      context: null,
      approvals: [],
      events: [],
      redact,
      exportedAt: "2026-03-02T00:00:00.000Z",
    });
    expect(file.run).toMatchObject({
      agentVersionId: "Built-in chat",
      policyVersionId: "Built-in chat",
    });
  });

  it("holds only named fields, without native IDs or private folders", () => {
    const file = build([event]);
    expect(Object.keys(file.run)).toEqual([
      "id",
      "conversationId",
      "state",
      "providerId",
      "modelId",
      "billingMode",
      "agentVersionId",
      "skillVersionIds",
      "policyVersionId",
      "queuedAt",
      "startedAt",
      "endedAt",
      "error",
      "interruptCause",
      "sideEffects",
      "usage",
    ]);
    const text = JSON.stringify(file);
    for (const secret of [
      "native-session",
      "native-turn",
      "worker-owner",
      "/srv/private",
    ])
      expect(text).not.toContain(secret);
  });

  it("names known folders by markers", () => {
    const file = build([
      {
        ...event,
        message: "/srv/private/sandboxes/space/branches/b and /opt/my app/x",
      },
    ]);
    expect(file.events[0]).toMatchObject({
      message: "[sandboxes]/branches/b and [checkout]/x",
    });
  });

  it("holds back a folder with a space split across deltas", () => {
    const project = createEventProjector(redact);
    const text = ["See /opt/my ", "app/notes now "].map((part, index) => {
      const projected = project({
        seq: index + 1,
        event: {
          type: "message.delta",
          runId: "run",
          timestamp: event.timestamp,
          payload: { messageId: "m", text: part },
        },
      } as never);
      return projected.type === "message.delta" ? projected.text : "";
    });
    expect(text.join("")).toBe("See [checkout]/notes now ");
  });

  it("states a cut", () => {
    const budget = createEventBudget(300);
    expect(budget.add(event)).toBe(true);
    expect(budget.add({ ...event, seq: 2 })).toBe(false);
    expect(build(budget.events).truncated).toMatchObject({
      omittedEvents: 2,
    });
  });
});

describe("built-in versions", () => {
  const spec = chatRunSpec({
    providerId: "fixture",
    billingMode: "local",
    workspace: { id: "workspace", dir: "/tmp/workspace" },
    branchId: "branch",
  });

  it("names the chat's own agent and policy versions", () => {
    expect(versionText(spec.agentVersionId)).toBe("Built-in chat");
    expect(versionText(spec.policyVersionId)).toBe("Built-in chat");
    expect(versionText("agent.v2")).toBe("agent.v2");
  });
});

describe("failure text", () => {
  it("shows a worker's own refusal as it was stored", () => {
    for (const message of [
      "A document this session was given has been withdrawn; send again. Nothing was sent to a provider.",
      "The run's project could not be verified. Nothing was sent to a provider.",
    ])
      expect(failureText({ message, retryAfter: null })).toBe(message);
  });

  it("adds a reported waiting time", () => {
    const message =
      "Codex reported too many requests in a short time. Wait before you send the message again.";
    expect(
      failureText({ message, retryAfter: "2026-01-02T03:04:05.000Z" }),
    ).toMatch(
      /^Codex reported too many requests in a short time\. Wait before you send the message again\. The provider said retrying may work after .*2026.*\.$/,
    );
  });
});
