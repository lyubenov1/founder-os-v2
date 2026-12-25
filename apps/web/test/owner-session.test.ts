import { localWebConfig } from "@founderos/security";
import { expect, it, vi } from "vitest";
import { readOwnerSession } from "../src/owner-session";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3001" });
const cookie = `${config.cookieName}=${"a".repeat(64)}`;
const headers = (extra: Record<string, string> = {}) =>
  new Headers({ host: config.host, cookie, ...extra });

it("returns no cause of a failed session lookup and logs only its class", async () => {
  const logs = (["error", "warn", "log"] as const).map((name) =>
    vi.spyOn(console, name).mockImplementation(() => undefined),
  );
  try {
    const session = await readOwnerSession(headers(), config, () => ({
      getOwner: () =>
        Promise.reject(new Error("synthetic-database-credential")),
    }));
    // The page shows a fixed text for this value.
    expect(session).toBe("auth_unavailable");
    expect(logs.flatMap((log) => log.mock.calls)).toEqual([
      ["FounderOS web: the session check failed: Error"],
    ]);
  } finally {
    for (const log of logs) log.mockRestore();
  }
});

it.each([
  { host: "invalid.test" },
  { origin: "https://invalid.test" },
  { "sec-fetch-site": "cross-site" },
] as Record<string, string>[])(
  "refuses %j before it reads the session",
  async (extra) => {
    const getOwner = vi.fn(() => Promise.resolve(null));
    expect(
      await readOwnerSession(headers(extra), config, () => ({ getOwner })),
    ).toBe("request_rejected");
    expect(getOwner).not.toHaveBeenCalled();
  },
);
