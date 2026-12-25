import { describe, expect, it } from "vitest";
import {
  captureSchema,
  claimSupport,
  findExcerpt,
  isSourceUrl,
  MAX_SIGNAL_BYTES,
  weightedScore,
} from "../src/signal-rules.js";

const scored = (score: number) => ({ score, reason: "because" });

describe("signal rules", () => {
  it("weighs only scored dimensions and reports the scored share", () => {
    expect(weightedScore({})).toEqual({ mean: null, coverage: 0 });
    expect(
      weightedScore({ evidenceQuality: scored(8), novelty: scored(2) }),
    ).toEqual({ mean: 6, coverage: 45 });
    // A zero is a score; unknown is not.
    expect(weightedScore({ actionability: scored(0) })).toEqual({
      mean: 0,
      coverage: 20,
    });
  });

  it("matches excerpts exactly and stores their offsets", () => {
    const text = "🙂 Sales doubled. Sales doubled.";
    expect(findExcerpt(text, "Sales doubled.")).toEqual({ start: 3, end: 17 });
    expect(findExcerpt(text, "sales doubled.")).toBeNull();
    expect(findExcerpt(text, "")).toBeNull();
  });

  it("accepts http and https addresses without credentials only", () => {
    for (const good of ["http://example.com", "HTTPS://example.com/a?b=1"]) {
      expect(isSourceUrl(good), good).toBe(true);
    }
    for (const bad of [
      "javascript:alert(1)",
      "ftp://example.com",
      "https://user@example.com",
      "https://user:secret@example.com",
      "https:example.com",
      "https://exa mple.com",
      "https://",
      "example.com",
    ]) {
      expect(isSourceUrl(bad), bad).toBe(false);
    }
  });

  it("bounds the text in bytes and keeps it as given", () => {
    const parse = (content: string) => captureSchema.safeParse({ content });
    expect(parse(" a\n").data?.content).toBe(" a\n");
    expect(parse("é".repeat(MAX_SIGNAL_BYTES / 2)).success).toBe(true);
    expect(parse("é".repeat(MAX_SIGNAL_BYTES / 2 + 1)).success).toBe(false);
    for (const bad of ["  \n", "a\0b", "a\ud800"]) {
      expect(parse(bad).success).toBe(false);
    }
  });

  it("accepts only publication dates the database can store", () => {
    const parse = (publishedOn: string) =>
      captureSchema.safeParse({ content: "a", publishedOn }).success;
    expect(parse("0001-01-01")).toBe(true);
    expect(parse("0000-01-01")).toBe(false);
  });

  it("labels claim support", () => {
    expect(claimSupport([])).toBe("unsupported");
    expect(claimSupport(["mixed", "unverified"])).toBe("unsupported");
    expect(claimSupport(["supported", "contradicted"])).toBe(
      "partly_supported",
    );
    expect(claimSupport(["supported"])).toBe("supported");
  });
});
