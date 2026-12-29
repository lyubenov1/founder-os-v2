import { randomUUID } from "node:crypto";
import { localWebConfig } from "@founderos/security";
import { expect, it, vi } from "vitest";
import { createChatApi } from "../src/chat/api";
import { createRedactor } from "../src/chat/projection";
import { logFailure } from "../src/log-failure";
import { createRouteGuard } from "../src/route-guard";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3001" });

it("logs the route and code of an unexpected failure, and nothing it was given", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const route = createRouteGuard(config, () => ({
      getOwner: () => Promise.resolve({ id: 1, onboardingCompletedAt: null }),
    }));
    const get = route(false, () => {
      const cause = Object.assign(
        new Error("password=synthetic at /srv/private/FounderOS"),
        { code: "57P01" },
      );
      return Promise.reject(new Error("Failed query: SELECT 1", { cause }));
    });
    const response = await get(
      new Request(
        `${config.origin}/api/documents/my-private-plan/revisions/12?q=private-words`,
        {
          headers: {
            host: config.host,
            cookie: `${config.cookieName}=${"a".repeat(64)}`,
          },
        },
      ),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: "unavailable" } });
    expect(logged.mock.calls).toEqual([
      ["FounderOS web: GET /api/documents failed: 57P01"],
    ]);
  } finally {
    logged.mockRestore();
  }
});

it("names the class of an error without a code", () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    logFailure("a read", new TypeError("synthetic"));
    logFailure("a read", "synthetic");
    expect(logged.mock.calls).toEqual([
      ["FounderOS web: a read failed: TypeError"],
      ["FounderOS web: a read failed: unknown"],
    ]);
  } finally {
    logged.mockRestore();
  }
});

it.each(["ended", "unreadable"])(
  "logs nothing when a stream closes while its session is checked: %s",
  async (session) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const owner = { id: 1, onboardingCompletedAt: new Date() };
      const project = { id: randomUUID(), archivedAt: null };
      const run = { id: randomUUID(), lastEventSeq: 0 };
      let checking = () => {};
      const checked = new Promise<void>((resolve) => (checking = resolve));
      let answer = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      const getOwner = vi
        .fn()
        .mockResolvedValueOnce(owner)
        .mockImplementation(async () => {
          checking();
          await answered;
          if (session === "ended") return null;
          throw new Error("synthetic");
        });
      const chat = createChatApi({
        config,
        redact: createRedactor([]),
        owners: () => ({ getOwner }),
        workspace: () => Promise.resolve({ id: randomUUID(), dir: "/srv" }),
        projects: () => ({
          getInitialProject: () => Promise.resolve(project),
          getProject: () => Promise.resolve(project),
        }),
        runs: () => ({
          get: () => Promise.resolve(run),
          eventReader: () => ({ next: () => Promise.reject(new Error()) }),
        }),
        sse: { sessionMs: 0 },
      } as unknown as Parameters<typeof createChatApi>[0]);
      const page = new AbortController();
      const response = await chat.runEvents(
        new Request(
          `${config.origin}/api/runs/${run.id}/events?project=${project.id}`,
          {
            signal: page.signal,
            headers: {
              host: config.host,
              cookie: `${config.cookieName}=${"a".repeat(64)}`,
            },
          },
        ),
        { params: Promise.resolve({ runId: run.id }) },
      );
      const text = response.text();
      await checked;
      page.abort();
      answer();
      expect(await text).toBe("retry: 2000\n\n");
      await new Promise((resolve) => setImmediate(resolve));
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  },
);
