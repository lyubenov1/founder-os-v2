import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createThrottle, refreshInterval } from "../src/chat/throttle";

describe("streaming refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits longer for longer replies", () => {
    expect(refreshInterval(100)).toBe(150);
    expect(refreshInterval(50_000)).toBe(1_000);
  });

  it.each([
    ["short", 10, 150],
    ["long", 50_000, 1_000],
  ])("passes on a %s reply once per interval", (_, length, interval) => {
    const shown: string[] = [];
    const throttle = createThrottle((value) => shown.push(value));
    const reply = "a".repeat(length);
    throttle.push(reply);
    vi.advanceTimersByTime(0);
    expect(shown).toEqual([reply]);
    // Deltas keep arriving; they neither refresh early nor postpone.
    for (let time = 10; time < interval; time += 10) {
      throttle.push(`${reply.slice(4)}${1_000 + time}`);
      vi.advanceTimersByTime(10);
    }
    expect(shown).toHaveLength(1);
    vi.advanceTimersByTime(10);
    expect(shown).toEqual([reply, `${reply.slice(4)}${990 + interval}`]);
  });

  it("drops a scheduled refresh when cancelled", () => {
    const emit = vi.fn();
    const throttle = createThrottle(emit);
    throttle.push("a");
    throttle.cancel();
    vi.runAllTimers();
    expect(emit).not.toHaveBeenCalled();
  });
});
