import { signalMarkdown, type SignalDetail } from "@founderos/agents";
import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";

const hostile = [
  "[click](https://evil.example) <img src=x onerror=alert(1)>",
  "![i](https://evil.example/i.png) www.evil.example a@evil.example",
  "# heading ```` ``` <https://evil.example> https://evil.example",
  "```\n\n<script>alert(1)</script>\n[x]: https://evil.example\n\n[x]",
].join("\n");

const version = {
  version: 1,
  statement: hostile,
  excerpt: hostile,
  excerptStart: 0,
  excerptEnd: hostile.length,
  kind: "fact" as const,
  status: "supported" as const,
  evidence: [
    {
      note: hostile,
      url: "https://evil.example/`)",
      stance: "context" as const,
    },
  ],
  reason: hostile,
  sourceRunId: null,
  model: false,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const detail: SignalDetail = {
  signal: {
    id: "s",
    title: hostile,
    content: hostile,
    sha256: "0".repeat(64),
    sourceUrl: "https://evil.example/a",
    author: hostile,
    publishedOn: "2026-01-01",
    question: hostile,
    state: "assessed",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  claims: [{ id: "c", versions: [version] }],
  assessments: [
    {
      version: 1,
      verdict: "promotional",
      summary: hostile,
      limitations: hostile,
      scores: { novelty: { score: 1, reason: hostile } },
      weights: { novelty: 15 },
      mean: 1,
      coverage: 100,
      sourceRunId: null,
      model: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  insights: [
    {
      id: "i",
      signalId: "s",
      statement: hostile,
      implications: hostile,
      tags: [hostile],
      sourceRunId: null,
      model: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      claims: [{ id: "c", statement: hostile, status: "supported" }],
      support: "supported",
      outside: false,
    },
  ],
};

describe("signal Markdown export", () => {
  it("turns no source text into markup or links", () => {
    const parser = new MarkdownIt({ html: true, linkify: true });
    parser.validateLink = () => true;
    const tokens = parser
      .parse(signalMarkdown(detail), {})
      .flatMap((token) => [token, ...(token.children ?? [])]);
    const types = new Set(tokens.map((token) => token.type));
    for (const type of ["link_open", "image", "html_inline", "html_block"]) {
      expect(types).not.toContain(type);
    }
    // The original is kept whole.
    expect(
      tokens.some(
        (token) => token.type === "fence" && token.content === `${hostile}\n`,
      ),
    ).toBe(true);
  });
});
