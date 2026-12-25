import { describe, expect, it } from "vitest";
import { openRunStates, runStates, terminalRunStates } from "../src/runs.js";

describe("open run states", () => {
  it("are exactly the run states that have not ended", () => {
    expect([...openRunStates, ...terminalRunStates].sort()).toEqual(
      [...runStates].sort(),
    );
    expect(
      openRunStates.filter((state) => terminalRunStates.includes(state)),
    ).toEqual([]);
  });
});
