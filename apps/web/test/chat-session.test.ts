import { expect, it } from "vitest";
import { sessionAfter, sessionChoice } from "../src/chat/session";

/* Synthetic records only. */

const run = (providerSessionId: string | null, startedAt: string | null) => ({
  providerSessionId,
  startedAt,
});
const at = "2026-03-01T00:00:00.000Z";

it("passes over only a turn that never started", () => {
  const first = run("one", at);
  const cancelledInQueue = run(null, null);
  const next = run("one", at);
  const before = sessionAfter(cancelledInQueue, sessionAfter(first, null));
  expect(sessionChoice(first, null)).toBe("new");
  expect(sessionChoice(cancelledInQueue, "one")).toBeNull();
  expect(sessionChoice(next, before)).toBe("resumed");
  // Started, but without a session: nothing to continue.
  expect(sessionChoice(next, sessionAfter(run(null, at), "one"))).toBe("new");
});
