import type { Message, RunRecord } from "@founderos/agents";
import { describe, expect, it } from "vitest";
import { createRedactor } from "../src/chat/projection";
import { readConversationExport } from "../src/history/conversation-export";
import { exportRedactor } from "../src/history/export";

/* Synthetic records only. */

const at = "2026-03-01T00:00:00.000Z";
const redact = exportRedactor(createRedactor([]), [
  { path: "/srv/space", marker: "[workspace]" },
]);

function message(id: string, position: number, more: Partial<Message> = {}) {
  return {
    id,
    conversationId: "c",
    branchId: "root",
    position,
    role: "user",
    status: "completed",
    content: `Text of ${id} in /srv/space/notes`,
    createdAt: at,
    updatedAt: at,
    completedAt: at,
    ...more,
  } satisfies Message;
}

const run = (id: string, more: Partial<RunRecord> = {}) =>
  ({
    id,
    state: "succeeded",
    providerId: "fixture",
    modelId: null,
    billingMode: "local",
    agentVersionId: "agent",
    policyVersionId: "policy",
    historyMessageIds: [],
    providerSessionId: "native-session",
    parentRunId: null,
    error: null,
    usage: null,
    createdAt: at,
    startedAt: at,
    endedAt: at,
    ...more,
  }) as unknown as RunRecord;

function read(
  messages: Message[],
  options: {
    runs?: Record<string, RunRecord>;
    maxBytes?: number;
    getMessage?: (id: string) => Promise<Message | null>;
  } = {},
) {
  const loaded: string[] = [];
  const branchIds = [...new Set(messages.map((m) => m.branchId))];
  const file = readConversationExport({
    conversation: {
      id: "c",
      title: "Notes in /srv/space/x",
      projectId: "p",
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      signalId: null,
    },
    outline: branchIds.map((id) => {
      const own = messages.filter((m) => m.branchId === id);
      return {
        id,
        parentBranchId: id === "root" ? null : "root",
        parentMessageId: id === "root" ? null : "m2",
        createdAt: new Date(at),
        messageCount: own.length,
        lastPosition: own.at(-1)!.position,
      };
    }),
    messageIndex: (branchId, { after, upTo }) =>
      Promise.resolve(
        messages
          .filter(
            (m) =>
              m.branchId === branchId &&
              m.position > after &&
              m.position <= upTo,
          )
          .slice(0, 2)
          .map((m) => ({
            id: m.id,
            position: m.position,
            bytes: Buffer.byteLength(m.content),
            runId: options.runs?.[m.id]?.id ?? null,
            reportedModelId: null,
          })),
      ),
    getMessage: (id) => {
      loaded.push(id);
      return (
        options.getMessage?.(id) ??
        Promise.resolve(messages.find((m) => m.id === id) ?? null)
      );
    },
    getRun: (id) =>
      Promise.resolve(
        Object.values(options.runs ?? {}).find((r) => r.id === id) ?? null,
      ),
    contexts: () => Promise.resolve(new Map()),
    redact,
    exportedAt: at,
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
  return { file, loaded };
}

describe("conversation export", () => {
  it("replaces known folders everywhere and keeps unknown values null", async () => {
    const { file } = read(
      [message("m1", 1), message("m2", 2, { role: "assistant" })],
      { runs: { m2: run("r1") } },
    );
    const body = await file;
    const text = JSON.stringify(body);
    expect(text).not.toContain("/srv/space");
    expect(text).not.toContain("native-session");
    expect(body.conversation.title).toBe("Notes in [workspace]/x");
    expect(body.truncated).toBeNull();
    expect(body.branches[0]!.messages[1]).toMatchObject({
      turn: {
        requestedModelId: null,
        reportedModelId: null,
        usage: null,
        context: null,
        session: "new",
      },
    });
  });

  it("passes over a turn that never started when it names the session", async () => {
    const reply = { role: "assistant" } as const;
    const { file } = read(
      [
        message("m1", 1, reply),
        message("m2", 2, reply),
        message("m3", 3, reply),
      ],
      {
        runs: {
          m1: run("r1"),
          m2: run("r2", {
            state: "cancelled",
            startedAt: null,
            providerSessionId: null,
          }),
          m3: run("r3"),
        },
      },
    );
    expect(
      (await file).branches[0]!.messages.map(({ turn }) => turn?.session),
    ).toEqual(["new", null, "resumed"]);
  });

  it("says exactly what a cut left out, and does not read it", async () => {
    const big = "x".repeat(3000);
    const { file, loaded } = read(
      [
        message("m1", 1),
        message("m2", 2),
        message("m3", 3, { content: big }),
        message("m4", 4),
        message("b1", 3, { branchId: "later" }),
      ],
      { maxBytes: 2500 },
    );
    const body = await file;
    expect(body.branches).toHaveLength(1);
    expect(body.branches[0]).toMatchObject({
      messageCount: 4,
      omittedMessages: 2,
    });
    expect(body.branches[0]!.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(body.truncated).toMatchObject({
      omittedMessages: 3,
      omittedBranches: 1,
    });
    expect(loaded).toEqual(["m1", "m2"]);
  });

  it("reads a reply again when its run ended in between", async () => {
    const pending = message("m1", 1, {
      role: "assistant",
      status: "streaming",
      content: "",
      completedAt: null,
    });
    const final = message("m1", 1, { role: "assistant", content: "Done." });
    let reads = 0;
    const { file } = read([pending], {
      runs: { m1: run("r1") },
      getMessage: () => Promise.resolve(reads++ === 0 ? pending : final),
    });
    expect((await file).branches[0]!.messages[0]).toMatchObject({
      status: "completed",
      content: "Done.",
    });
  });
});
