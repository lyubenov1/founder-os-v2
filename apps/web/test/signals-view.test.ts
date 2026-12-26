import { describe, expect, it } from "vitest";
import {
  evidenceLinks,
  historyOrder,
  listAddress as opportunitiesAddress,
  readListFilters,
  type HistoryEntry,
  type LinkOverview,
} from "../src/opportunities/client";
import { listAddress, rangeText, readListView } from "../src/signals/client";

describe("signals list address", () => {
  it("keeps tab, state, words and page, and drops what is not valid", () => {
    const view = readListView({ state: "inbox", q: " pricing ", offset: "40" });
    expect(view).toEqual({
      tab: "signals",
      state: "inbox",
      query: "pricing",
      offset: 40,
    });
    expect(listAddress("p1", view)).toBe(
      "/signals?project=p1&state=inbox&q=pricing&offset=40",
    );
    expect(
      readListView({
        tab: "insights",
        state: "inbox",
        q: "x".repeat(201),
        offset: "-1",
      }),
    ).toEqual({ tab: "insights", state: "", query: "", offset: 0 });
    expect(readListView({ state: "deleted", offset: "1e3" })).toMatchObject({
      state: "",
      offset: 0,
    });
    expect(readListView({ state: ["inbox"], offset: "100001" })).toMatchObject({
      state: "",
      offset: 0,
    });
  });
});

describe("signals list range", () => {
  it("names the part shown and the total", () => {
    expect(rangeText({ offset: 0, total: 1 }, 1, "signal")).toBe("1 signal");
    expect(rangeText({ offset: 20, total: 45 }, 20, "signal")).toBe(
      "21–40 of 45 signals",
    );
    expect(rangeText({ offset: 40, total: 41 }, 1, "insight")).toBe(
      "41 of 41 insights",
    );
    expect(rangeText({ offset: 40, total: 3 }, 0, "signal")).toBe(
      "None of 3 signals on this page",
    );
  });
});

type Link = LinkOverview["links"][number];
const link = (opportunityId: string, insightId: string | null) =>
  ({ signalId: "s1", insightId, opportunityId, name: opportunityId }) as Link;

describe("evidence links", () => {
  it("names opportunities linked to a signal only through an insight, once", () => {
    const links = [
      link("a", "i1"),
      link("a", "i2"),
      link("b", null),
      link("b", "i1"),
      { ...link("c", "i3"), signalId: "s2" },
    ];
    const { own, through } = evidenceLinks(links, "s1", null);
    expect(own.map((l) => l.opportunityId)).toEqual(["b"]);
    expect(through.map((l) => l.opportunityId)).toEqual(["a"]);
    expect(evidenceLinks(links, "s1", "i1").through).toEqual([]);
  });
});

describe("history order", () => {
  it("puts the first revision before a link made at the same time", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const entries: HistoryEntry[] = [
      { at, kind: "unlink", seq: 0, key: "unlink-1" },
      { at, kind: "decision", seq: 1, key: "decision-1" },
      { at, kind: "link", seq: 0, key: "link-1" },
      { at, kind: "revision", seq: 2, key: "revision-2" },
      { at, kind: "revision", seq: 1, key: "revision-1" },
      { at: "2025-12-31T00:00:00.000Z", kind: "score", seq: 1, key: "score-1" },
    ];
    expect(entries.sort(historyOrder).map((e) => e.key)).toEqual([
      "score-1",
      "revision-1",
      "revision-2",
      "link-1",
      "decision-1",
      "unlink-1",
    ]);
  });
});

describe("opportunities list address", () => {
  it("keeps stage and text, and drops what is not valid", () => {
    expect(readListFilters({ stage: "open", text: "fees" })).toEqual({
      stage: "open",
      text: "fees",
    });
    expect(readListFilters({ stage: "gone", text: ["a"] })).toEqual({
      stage: "",
      text: "",
    });
    expect(opportunitiesAddress("p1", { stage: "parked", text: "a b" })).toBe(
      "/opportunities?project=p1&stage=parked&text=a+b",
    );
  });
});
