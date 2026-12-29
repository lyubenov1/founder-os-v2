import { describe, expect, it } from "vitest";
import {
  hypothesisSchema,
  observationSchema,
  weightsSchema,
} from "../src/opportunity-inputs.js";
import {
  DEFAULT_WEIGHTS,
  OPEN_STAGES,
  OPPORTUNITY_DIMENSIONS,
  STAGES,
  experimentTargets,
  stageTargets,
  summarizeScore,
  validWeights,
  type DimensionScores,
} from "../src/opportunity-rules.js";

const scores = (known: Record<string, number>) =>
  Object.fromEntries(
    OPPORTUNITY_DIMENSIONS.map((d) => [
      d,
      { score: known[d] ?? null, reason: "r" },
    ]),
  ) as DimensionScores;

describe("opportunity rules", () => {
  it("moves forward one step, back to any earlier stage, or aside", () => {
    expect(stageTargets("captured", null)).toEqual([
      "screening",
      "parked",
      "rejected",
    ]);
    expect(stageTargets("validating", null)).toEqual([
      "captured",
      "screening",
      "researching",
      "validated",
      "parked",
      "rejected",
    ]);
  });

  it("reopens no further than the stage held before", () => {
    expect(stageTargets("parked", "screening")).toEqual([
      "captured",
      "screening",
      "rejected",
    ]);
    expect(stageTargets("rejected", "captured")).toEqual([
      "captured",
      "parked",
    ]);
  });

  it("makes only a validated opportunity a venture, for good", () => {
    expect(
      STAGES.filter((s) => stageTargets(s, null).includes("venture")),
    ).toEqual(["validated"]);
    expect(stageTargets("venture", null)).toEqual([]);
    expect(OPEN_STAGES).not.toContain("venture");
  });

  it("finishes experiments only once", () => {
    expect(experimentTargets("draft")).toEqual(["planned", "abandoned"]);
    expect(experimentTargets("running")).toEqual(["completed", "abandoned"]);
    expect(experimentTargets("completed")).toEqual([]);
  });

  it("averages only the scored dimensions and names the rest", () => {
    const summary = summarizeScore(
      scores({ pain: 8, bootstrappability: 2 }),
      DEFAULT_WEIGHTS,
    );
    expect(summary.mean).toBeCloseTo((8 * 25 + 2 * 5) / 30);
    expect(summary.scoredWeight).toBe(30);
    expect(summary.unknown).toHaveLength(5);
    expect(summarizeScore(scores({}), DEFAULT_WEIGHTS)).toMatchObject({
      mean: null,
      scoredWeight: 0,
    });
    // A scored zero counts; an unknown does not.
    expect(summarizeScore(scores({ pain: 0 }), DEFAULT_WEIGHTS).mean).toBe(0);
  });

  it("refuses what the database cannot store", () => {
    const valid = (statement: string) =>
      hypothesisSchema.safeParse({
        id: "00000000-0000-4000-8000-000000000001",
        statement,
      }).success;
    expect(valid("Paired \ud83d\ude00")).toBe(true);
    for (const text of ["a\0b", "\ud800", "a\udc00b"]) {
      expect(valid(text)).toBe(false);
    }
    const on = (observedOn: string) =>
      observationSchema.safeParse({
        id: "00000000-0000-4000-8000-000000000001",
        experimentId: "00000000-0000-4000-8000-000000000002",
        observedOn,
        what: "x",
        source: "x",
        quantity: null,
        kind: "did",
      }).success;
    expect(on("0001-01-01")).toBe(true);
    expect(on("0000-01-01")).toBe(false);
  });

  it("accepts only whole weights that total 100", () => {
    expect(validWeights(DEFAULT_WEIGHTS)).toBe(true);
    for (const pain of [24, 26, 25.5]) {
      const weights = { ...DEFAULT_WEIGHTS, pain };
      expect(validWeights(weights)).toBe(false);
      expect(
        weightsSchema.safeParse({ expectedVersion: 1, weights }).success,
      ).toBe(false);
    }
  });
});
