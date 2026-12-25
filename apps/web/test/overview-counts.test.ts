import { describe, expect, it } from "vitest";
import {
  opportunityCountCard,
  runCountCard,
  signalCountCard,
} from "../src/overview-counts";

const none = { queued: 0, running: 0, awaiting_approval: 0 };

describe("runCountCard", () => {
  it("shows zero with an empty state when no run is in progress", () => {
    expect(runCountCard({ total: 0, byState: none })).toEqual({
      title: "Active runs",
      value: "0",
      description: "No runs are in progress.",
    });
  });

  it("shows the total and only the states that have runs", () => {
    expect(
      runCountCard({
        total: 4,
        byState: { queued: 2, running: 1, awaiting_approval: 1 },
      }),
    ).toMatchObject({
      value: "4",
      description: "1 running · 1 awaiting approval · 2 queued.",
    });
    expect(
      runCountCard({ total: 1, byState: { ...none, awaiting_approval: 1 } }),
    ).toMatchObject({ value: "1", description: "1 awaiting approval." });
  });

  it("says the count is unavailable rather than showing zero", () => {
    expect(runCountCard("unavailable")).toMatchObject({
      value: "Unavailable",
      description:
        "Runs could not be counted. Check the local database, then refresh.",
    });
  });
});

describe("record count cards", () => {
  for (const card of [signalCountCard, opportunityCountCard]) {
    it(`${card(1).title}: count, honest zero and unavailable`, () => {
      expect(card(3).value).toBe("3");
      expect(card(0).value).toBe("0");
      expect(card(0).description).not.toBe(card(3).description);
      expect(card("unavailable").value).toBe("Unavailable");
    });
  }
});
