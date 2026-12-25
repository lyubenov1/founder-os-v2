import { branchSandboxDir } from "@founderos/core/workspace-location";
import {
  CONTRACT_VERSION,
  UNKNOWN_USAGE,
  type AgentEvent,
} from "@founderos/providers";
import { describe, expect, it } from "vitest";
import {
  browserEvent,
  createEventProjector,
  createRedactor,
  sensitiveRoots,
} from "../src/chat/projection";
import {
  CHAT_AGENT_VERSION,
  chatRunSpec,
  chooseProvider,
  liveProvidersEnabled,
} from "../src/chat/run-spec";

const envelope = {
  contractVersion: CONTRACT_VERSION as typeof CONTRACT_VERSION,
  runId: "8a1f0f0e-0000-4000-8000-000000000001",
  providerSessionId: "thread-secret",
  providerTurnId: "turn-secret",
  providerEventId: "item-secret",
  timestamp: "2026-12-11T10:00:00.000Z",
};

const redact = createRedactor(["/srv/founder", "/opt/codex-root"]);

describe("browser projection", () => {
  it("shows a stored preview exactly as the worker wrote it", () => {
    const preview = {
      kind: "command" as const,
      command: "cat /srv/founder/a '/x/.codex'",
      cwd: "/opt/codex-root",
    };
    const sent = browserEvent(
      {
        seq: 1,
        event: {
          ...envelope,
          type: "approval.requested",
          payload: {
            approvalId: "approval-1",
            providerRequestId: "native-request-7",
            kind: "command",
            summary: "Run cat",
            actionHash: "a".repeat(64),
            preview,
            expiresAt: null,
          },
        },
      },
      redact,
    );
    expect(sent).toMatchObject({ preview });
  });

  it("drops native IDs from every event", () => {
    const events: AgentEvent[] = [
      {
        ...envelope,
        type: "session.started",
        payload: { providerId: "fixture", resumed: false, modelId: null },
      },
      {
        ...envelope,
        type: "approval.requested",
        payload: {
          approvalId: "approval-1",
          providerRequestId: "native-request-7",
          kind: "command",
          summary: "Run ls",
          actionHash: "a".repeat(64),
          preview: null,
          expiresAt: null,
        },
      },
      {
        ...envelope,
        type: "run.failed",
        payload: {
          error: {
            code: "temporarily_unavailable",
            message: "Codex failed",
            retryable: true,
            providerCode: "native-code-42",
            retryAfter: null,
          },
          sideEffects: "none",
          usage: UNKNOWN_USAGE,
        },
      },
    ];
    for (const event of events) {
      const projected = JSON.stringify(browserEvent({ seq: 3, event }, redact));
      for (const secret of [
        "thread-secret",
        "turn-secret",
        "item-secret",
        "native-request-7",
        "native-code-42",
        "providerCode",
      ]) {
        expect(projected).not.toContain(secret);
      }
      expect(JSON.parse(projected)).toMatchObject({
        seq: 3,
        runId: envelope.runId,
        type: event.type,
      });
    }
  });

  it("keeps unknown usage unknown rather than zero", () => {
    const projected = browserEvent(
      {
        seq: 9,
        event: {
          ...envelope,
          type: "run.completed",
          payload: { usage: UNKNOWN_USAGE },
        },
      },
      redact,
    );
    expect(projected).toMatchObject({
      usage: { tokens: { status: "unknown" }, cost: { status: "unknown" } },
    });
  });

  it("redacts home and Codex home paths in text written by a provider", () => {
    expect(redact("cat /srv/founder/.ssh/id_ed25519")).toBe(
      "cat [path]/.ssh/id_ed25519",
    );
    expect(redact("reading /opt/codex-root/auth.json")).toBe(
      "reading [path]/auth.json",
    );
    expect(redact("config at ~/.codex/config.toml")).toBe("config at [path]");
    expect(redact("home /var/tmp/x/codex-home/sessions/a.jsonl")).toBe(
      "home [path]",
    );
    expect(redact("plain text stays")).toBe("plain text stays");
    const projected = browserEvent(
      {
        seq: 1,
        event: {
          ...envelope,
          type: "tool.requested",
          payload: {
            toolCallId: "t1",
            toolName: "shell",
            kind: "command",
            summary: "ls /srv/founder/FounderOS",
          },
        },
      },
      redact,
    );
    expect(projected).toMatchObject({ summary: "ls [path]/FounderOS" });
  });

  it("collects the configured Codex homes and the home folder, longest first", () => {
    const roots = sensitiveRoots({
      CODEX_HOME: "/a/b/codex/",
      FOUNDEROS_CODEX_HOME: "/x",
    });
    expect(roots).toContain("/a/b/codex");
    expect(roots).not.toContain("/x/");
    expect([...roots].sort((a, b) => b.length - a.length)).toEqual(roots);
  });
});

describe("chat run configuration", () => {
  it("refuses live providers unless the owner opted in, and the fixture unless enabled", () => {
    expect(
      chooseProvider("codex-app-server", { fixtureEnabled: true }).status,
    ).toBe("unavailable");
    // The opt-in alone is not enough while read isolation is unverified.
    expect(
      chooseProvider("codex-app-server", {
        fixtureEnabled: false,
        liveProvidersEnabled: true,
      }),
    ).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("not verified") as string,
    });
    expect(liveProvidersEnabled({})).toBe(false);
    expect(liveProvidersEnabled({ FOUNDEROS_CHAT_LIVE_PROVIDERS: "1" })).toBe(
      true,
    );
    expect(chooseProvider("claude-code", { fixtureEnabled: true }).status).toBe(
      "unavailable",
    );
    expect(chooseProvider("fixture", { fixtureEnabled: false }).status).toBe(
      "unavailable",
    );
    expect(chooseProvider("fixture", { fixtureEnabled: true })).toMatchObject({
      status: "usable",
      billingMode: "local",
    });
  });

  it("keeps the sandbox beside the workspace, one per branch", () => {
    const dir = branchSandboxDir("/srv/f/FounderOS/workspace-3", "b1");
    expect(dir).toBe("/srv/f/FounderOS/sandboxes/workspace-3/branches/b1");
    expect(dir.startsWith("/srv/f/FounderOS/workspace-3/")).toBe(false);
  });

  it("builds the run on the server with fixed versions and no gateway tools", () => {
    const spec = chatRunSpec({
      providerId: "fixture",
      billingMode: "local",
      workspace: { id: "w1", dir: "/w/workspace" },
      branchId: "b1",
    });
    expect(spec).toMatchObject({
      agentVersionId: CHAT_AGENT_VERSION,
      skillVersionIds: [],
      execution: {
        workspaceId: "w1",
        tools: [],
        sandboxDir: "/w/sandboxes/workspace/branches/b1",
      },
    });
    expect(spec).not.toHaveProperty("modelId");
  });
});

describe("streamed text redaction", () => {
  const text =
    "Read /srv/founder/notes.md then /srv/x/codex-home/auth.json and ~/.codex/config.toml done.";
  const stored = (seq: number, event: AgentEvent) => ({ seq, event });
  const delta = (chunk: string): AgentEvent => ({
    ...envelope,
    type: "message.delta",
    payload: { messageId: "m", text: chunk },
  });

  it("never releases a path split across deltas, at any split point", () => {
    for (let first = 1; first < text.length; first += 1) {
      for (const second of [first + 1, Math.min(text.length - 1, first + 7)]) {
        if (second <= first || second >= text.length) continue;
        const project = createEventProjector(redact);
        const chunks = [
          text.slice(0, first),
          text.slice(first, second),
          text.slice(second),
        ];
        const released = chunks.map((chunk, index) => {
          const event = project(stored(index + 1, delta(chunk)));
          return event.type === "message.delta" ? event.text : "";
        });
        const joined = released.join("");
        for (const secret of [
          "/srv/founder",
          "codex-home",
          ".codex",
          "auth.json",
          "config.toml",
        ]) {
          expect(joined, `${first}/${second}`).not.toContain(secret);
        }
        expect(redact(text).startsWith(joined), `${first}/${second}`).toBe(
          true,
        );
      }
    }
  });

  it("holds back the start of a home folder whose path contains a space", () => {
    const spaced = createRedactor(["/srv/Jane Doe"]);
    const sample = "open /srv/Jane Doe/plan.md now.";
    for (let split = 1; split < sample.length; split += 1) {
      const project = createEventProjector(spaced);
      const released = [sample.slice(0, split), sample.slice(split)]
        .map((chunk, index) => project(stored(index + 1, delta(chunk))))
        .map((event) => (event.type === "message.delta" ? event.text : ""))
        .join("");
      expect(released, String(split)).not.toContain("Jane");
      expect(spaced(sample).startsWith(released), String(split)).toBe(true);
    }
  });

  it("redacts a quoted Codex-home path with a space, split at any point", () => {
    const sample =
      'Open "/srv/Shared Data/codex-home/sessions/auth file.json" now.';
    expect(redact(sample)).toBe('Open "[path]" now.');
    for (let split = 1; split < sample.length; split += 1) {
      const project = createEventProjector(redact);
      const released = [sample.slice(0, split), sample.slice(split)]
        .map((chunk, index) => project(stored(index + 1, delta(chunk))))
        .map((event) => (event.type === "message.delta" ? event.text : ""))
        .join("");
      for (const secret of ["Shared", "codex-home", "auth"]) {
        expect(released, String(split)).not.toContain(secret);
      }
      expect(redact(sample).startsWith(released), String(split)).toBe(true);
      const completed = project(
        stored(3, {
          ...envelope,
          type: "message.completed",
          payload: { messageId: "m", text: sample },
        }),
      );
      expect(completed).toMatchObject({ text: 'Open "[path]" now.' });
    }
  });

  it("keeps apostrophes in prose streaming", () => {
    const project = createEventProjector(redact);
    const event = project(stored(1, delta("It's done, don't wait ")));
    expect(event).toMatchObject({ text: "It's done, don't wait " });
  });

  it("redacts a quoted path left open when the run ends, at any point", () => {
    const sample = 'Open "/srv/Shared Data/codex-home/sessions/auth file.json';
    expect(redact(sample)).toBe('Open "[path]');
    expect(redact(`${sample}\nnext line`)).toBe('Open "[path]\nnext line');
    for (let end = 6; end <= sample.length; end += 1) {
      const project = createEventProjector(redact);
      const partial = sample.slice(0, end);
      const deltas = project(stored(1, delta(partial)));
      const ended = project(
        stored(2, {
          ...envelope,
          type: "run.failed",
          payload: {
            error: {
              code: "temporarily_unavailable",
              message: "Lost.",
              retryable: true,
              providerCode: null,
              retryAfter: null,
            },
            sideEffects: "none",
            usage: UNKNOWN_USAGE,
          },
        }),
      );
      const text = ended.unfinishedMessages?.[0]?.text ?? "";
      // Until the Codex-home segment arrives, the text is an ordinary path.
      const secrets = partial.includes("codex-home")
        ? ["Shared", "codex-home", "auth"]
        : [];
      for (const secret of secrets) {
        expect(text, String(end)).not.toContain(secret);
        expect(
          deltas.type === "message.delta" ? deltas.text : "",
          String(end),
        ).not.toContain(secret);
      }
    }
  });

  it("redacts a double-quoted path whose folder holds an apostrophe, streamed or cut short", () => {
    const sample = `Open "/srv/Bob's Files/codex-home/auth.json" now.`;
    expect(redact(sample)).toBe('Open "[path]" now.');
    for (let split = 1; split < sample.length; split += 1) {
      const project = createEventProjector(redact);
      const released = [sample.slice(0, split), sample.slice(split)]
        .map((chunk, index) => project(stored(index + 1, delta(chunk))))
        .map((event) => (event.type === "message.delta" ? event.text : ""))
        .join("");
      for (const secret of ["Bob", "codex-home", "auth"]) {
        expect(released, String(split)).not.toContain(secret);
      }
    }
    for (let end = 6; end <= sample.length; end += 1) {
      const partial = sample.slice(0, end);
      if (!partial.includes("codex-home")) continue;
      const project = createEventProjector(redact);
      project(stored(1, delta(partial)));
      const ended = project(
        stored(2, {
          ...envelope,
          type: "run.interrupted",
          payload: {
            cause: "cancel_requested",
            sideEffects: "none",
            usage: UNKNOWN_USAGE,
          },
        }),
      );
      const text = ended.unfinishedMessages?.[0]?.text ?? "";
      for (const secret of ["Bob", "codex-home", "auth"]) {
        expect(text, String(end)).not.toContain(secret);
      }
    }
  });

  it("carries the rest of an unfinished reply on the terminal event", () => {
    const project = createEventProjector(redact);
    project(stored(1, delta("Working on /srv/x/codex-home/a")));
    const ended = project(
      stored(2, {
        ...envelope,
        type: "run.interrupted",
        payload: {
          cause: "cancel_requested",
          sideEffects: "none",
          usage: UNKNOWN_USAGE,
        },
      }),
    );
    expect(ended.unfinishedMessages).toEqual([
      { messageId: "m", text: "Working on [path]" },
    ]);
  });

  it("sends the whole redacted text on completion", () => {
    const project = createEventProjector(redact);
    project(stored(1, delta(text.slice(0, 20))));
    const completed = project(
      stored(2, {
        ...envelope,
        type: "message.completed",
        payload: { messageId: "m", text },
      }),
    );
    expect(completed).toMatchObject({ text: redact(text) });
  });
});
