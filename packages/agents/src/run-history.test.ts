import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "./run-history.js";

const id = "0b3f6a52-7f4e-4c0e-9a0d-1c2b3a4d5e6f";

describe("history cursor", () => {
  it("round trips with microseconds", () => {
    const cursor = { at: "2026-03-04T05:06:07.123456Z", id };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each([
    "",
    "nonsense",
    `2026-03-04T05:06:07Z_${id}`,
    `2026-13-40T05:06:07.000000Z_${id}`,
    `2026-02-30T00:00:00.000000Z_${id}`,
    `2026-03-04T24:00:00.000000Z_${id}`,
    `0000-01-01T00:00:00.000000Z_${id}`,
    "2026-03-04T05:06:07.000000Z_not-a-uuid",
    `2026-03-04T05:06:07.000000Z_${id}' OR 1=1`,
  ])("refuses %s", (value) => {
    expect(decodeCursor(value)).toBeNull();
  });
});
