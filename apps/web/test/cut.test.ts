import { describe, expect, it } from "vitest";
import { cut } from "../src/opportunities/cut";

describe("cut", () => {
  it("never leaves half of a character and stays within the limit", () => {
    expect(cut("abc", 5)).toBe("abc");
    expect(cut("ab\u{1f600}", 4)).toBe("ab\u{1f600}");
    expect(cut("ab\u{1f600}", 3)).toBe("ab");
  });
});
