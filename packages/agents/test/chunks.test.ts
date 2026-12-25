import { describe, expect, it } from "vitest";
import { chunkDocument, MAX_CHUNK_CHARS, MAX_CHUNKS } from "../src/chunks.js";

describe("chunkDocument", () => {
  it("follows headings, skips front matter and keeps exact offsets", () => {
    const text =
      "\uFEFF---\r\nid: hidden\r\n---\r\n# One\r\n\r\nalpha\r\n\r\n## Two\r\nbeta\r\n```\r\n# not a heading\r\n```\r\n# Three\r\ngamma";
    const chunks = chunkDocument(text);
    expect(chunks.map((c) => c.heading)).toEqual(["One", "One › Two", "Three"]);
    for (const chunk of chunks) {
      expect(chunk.text).toBe(text.slice(chunk.start, chunk.end));
      expect(chunk.text).not.toContain("hidden");
    }
    expect(chunks[1]!.text).toContain("# not a heading");
  });

  it("bounds size, overlaps, covers everything and is deterministic", () => {
    const words = Array.from({ length: 2000 }, (_, i) => `w${i}`);
    const paragraphs = `${words.slice(0, 900).join(" ")}\n\n${words.slice(900).join("\n\n")}`;
    for (const text of [paragraphs, "😀".repeat(4000)]) {
      const chunks = chunkDocument(text);
      expect(chunkDocument(text)).toEqual(chunks);
      expect(chunks.length).toBeGreaterThan(2);
      let covered = 0;
      for (const chunk of chunks) {
        expect(chunk.end - chunk.start).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
        expect(chunk.text).toBe(text.slice(chunk.start, chunk.end));
        expect(/\p{Cs}/u.test(chunk.text)).toBe(false);
        expect(text.slice(covered, chunk.start).trim()).toBe("");
        covered = Math.max(covered, chunk.end);
      }
      expect(covered).toBe(text.length);
    }
    const [first, second] = chunkDocument(paragraphs);
    expect(second!.start).toBeLessThan(first!.end);
  });

  it("gives an empty document one empty chunk", () => {
    expect(chunkDocument("---\nid: a\n---\n")).toEqual([
      { start: 0, end: 0, heading: "", text: "" },
    ]);
  });
});

describe("chunk limits", () => {
  it("reads a crafted heading line in linear time", () => {
    // Backtracks quadratically when the spaces can belong to two parts.
    const line = `#${" ".repeat(100_000)}x\u2028y`;
    const started = performance.now();
    chunkDocument(line);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("stops one piece past the limit, which shows that the text goes on", () => {
    const pieces = (count: number) =>
      chunkDocument("# a\ntext\n".repeat(count));
    expect(pieces(MAX_CHUNKS)).toHaveLength(MAX_CHUNKS);
    const chunks = pieces(MAX_CHUNKS + 500);
    expect(chunks).toHaveLength(MAX_CHUNKS + 1);
    expect(chunks[0]!.start).toBe(0);
  });
});

it("keeps NUL out of headings", () => {
  const [chunk] = chunkDocument("# a\0b\ntext");
  expect(chunk!.heading).toBe("a b");
});
