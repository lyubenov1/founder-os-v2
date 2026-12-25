import { localWebConfig } from "@founderos/security";
import { describe, expect, it } from "vitest";
import { createRedactor } from "../src/chat/projection";
import { createHistoryApi, type HistoryApiOptions } from "../src/history/api";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3025" });
const runId = "0b3f6a52-7f4e-4c0e-9a0d-1c2b3a4d5e6f";
const projectId = "1c4a7b63-8a5f-4d1f-8b1e-2d3c4b5e6f70";
const workspaceDir = "/srv/my data/space";
const checkout = "/opt/my app";
const run = {
  id: runId,
  lastEventSeq: 3,
  providerSessionId: null,
  terminationIntent: null,
  error: null,
  usage: null,
  historyMessageIds: [],
  projectId,
};

/** A reply whose folders are split across streamed pieces. */
const parts = [
  "In /srv/my ",
  "data/space/notes and /srv/my data/sandboxes/space/x and /opt/my ",
  "app/y end ",
];

const options = {
  config,
  owners: () => ({ getOwner: () => Promise.resolve({ id: 1 }) }),
  workspace: () => Promise.resolve({ id: "w", dir: workspaceDir }),
  projects: () => ({
    getProject: () => Promise.resolve({ id: projectId, archivedAt: null }),
  }),
  runs: () => ({
    get: () => Promise.resolve(run),
    eventReader: () => ({
      next: () =>
        Promise.resolve({
          status: "ok",
          state: "running",
          lastSeq: parts.length,
          caughtUp: true,
          events: parts.map((text, index) => ({
            seq: index + 1,
            event: {
              type: "message.delta",
              runId,
              timestamp: "2026-03-01T00:00:00.000Z",
              payload: { messageId: "m", text },
            },
          })),
        }),
    }),
  }),
  approvals: () => ({ listForRun: () => Promise.resolve([]) }),
  context: () => ({ forRuns: () => Promise.resolve(new Map()) }),
  redact: createRedactor([]),
  checkout,
} as unknown as HistoryApiOptions;

describe("run export route", () => {
  it("names the workspace, sandbox and checkout folders by markers", async () => {
    const response = await createHistoryApi(options).exportRun(
      new Request(
        `${config.origin}/api/history/runs/${runId}/export?project=${projectId}`,
        {
          headers: {
            host: config.host,
            origin: config.origin,
            cookie: `${config.cookieName}=${"a".repeat(64)}`,
          },
        },
      ),
      { params: Promise.resolve({ runId }) },
    );
    expect(response.status).toBe(200);
    const file = (await response.json()) as { events: { text: string }[] };
    expect(file.events.map((event) => event.text).join("")).toBe(
      "In [workspace]/notes and [sandboxes]/x and [checkout]/y end ",
    );
  });
});

describe("history list routes", () => {
  it.each([
    ["listRuns", "before=2026-02-30T00:00:00.000000Z_"],
    ["listApprovals", "before=2026-02-30T00:00:00.000000Z_"],
    ["listRuns", "before=0000-01-01T00:00:00.000000Z_"],
    ["listRuns", "since=0000-01-01T00:00:00Z"],
    ["listRuns", "until=0000-01-01T00:00:00Z"],
  ] as const)(
    "%s refuses a date that does not exist: %s",
    async (list, query) => {
      const value = query.startsWith("before") ? `${query}${runId}` : query;
      const response = await createHistoryApi(options)[list](
        new Request(
          `${config.origin}/api/history?project=${projectId}&${value}`,
          {
            headers: {
              host: config.host,
              origin: config.origin,
              cookie: `${config.cookieName}=${"a".repeat(64)}`,
            },
          },
        ),
        { params: Promise.resolve({}) },
      );
      expect(response.status).toBe(400);
    },
  );
});
