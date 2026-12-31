import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProposalReview } from "../app/memory/proposal-review";
import type { ProposalDetail } from "../src/knowledge/client";

const detail = (
  text: string,
  target: Partial<ProposalDetail["target"]> = {},
  over: Partial<ProposalDetail> = {},
): ProposalDetail => ({
  id: "id",
  state: "proposed",
  automatic: false,
  author: "model",
  source: {
    messageId: "message",
    runId: null,
    documentId: null,
    sha256: null,
    record: null,
  },
  outside: false,
  leftBehind: false,
  version: 1,
  text,
  textSha256: "0".repeat(64),
  kind: "fact",
  reason: "",
  target: {
    scope: "project",
    mode: "append",
    path: "projects/p/knowledge/a.md",
    title: "Notes",
    documentId: "document",
    passage: null,
    expectedRevision: null,
    ...target,
  },
  targetChanged: false,
  before: "Base.",
  alreadyPresent: false,
  laterChanged: false,
  after: `Base. ${text}`,
  events: [],
  ...over,
});

const render = (value: ProposalDetail) =>
  renderToStaticMarkup(
    createElement(ProposalReview, {
      projectId: "p",
      detail: value,
      busy: false,
      onAction: () => undefined,
    }),
  );

const NOTICE = "invisible or misleading characters";

describe("reviewing a proposal", () => {
  it("makes invisible and reordering characters visible", () => {
    // "hi" in tag characters, then a right-to-left override.
    const hidden = "\u{E0068}\u{E0069}\u202E";
    const html = render(
      detail(`CSV.${hidden}`, {
        mode: "replace",
        passage: "old\u200B",
        title: "No\u2066tes",
        path: "projects/p/knowledge/a\u200F.md",
      }),
    );
    expect(html).not.toMatch(/[\u{E0000}-\u{E007F}\u202E\u200B\u2066\u200F]/u);
    const mark = (codes: string) =>
      `<mark><span class="visually-hidden">hidden character </span><strong>${codes}</strong></mark>`;
    // In the exact text and in the document after the change.
    expect(
      html.split(`CSV.${mark("\\u{E0068}\\u{E0069}\\u{202E}")}`),
    ).toHaveLength(3);
    expect(html).toContain(`old${mark("\\u{200B}")}`);
    expect(html).toContain(`No${mark("\\u{2066}")}tes`);
    expect(html).toContain(`a${mark("\\u{200F}")}.md`);
    // Three in the text, one each in the title, path and passage.
    expect(html).toMatch(/characters: 6 in the\s+proposal and 3 in/);
    expect(html).toContain(NOTICE);
  });

  it("tells a hidden character from the same code typed as text", () => {
    const html = render(detail("typed \\u{200B}, real \u200B"));
    expect(html).toContain("typed \\u{200B}, real <mark>");
    expect(html).toMatch(/characters: 1 in the/);
    expect(render(detail("typed \\u{200B}"))).not.toContain(NOTICE);
  });

  it("does not call ordinary text and line ends misleading", () => {
    const html = render(
      detail("Zażółć\tgęślą.\r\n« Ж\u00a0» 日本 🙂 👩‍👩‍👧 ❤️ 1️⃣\r\n"),
    );
    expect(html).toContain("Zażółć\tgęślą.\n« Ж\u00a0» 日本 🙂 👩‍👩‍👧 ❤️ 1️⃣\n");
    expect(html).not.toContain(NOTICE);
    // A lone CR is a line break to Markdown, but not to every reader.
    expect(render(detail("a\rb"))).toContain("<strong>\\u{D}</strong>");
    // A joiner outside an emoji is not part of ordinary writing.
    expect(render(detail("a\u200Db"))).toContain(NOTICE);
  });

  it("says that rejecting did not remove text already in the document", () => {
    const html = render(
      detail("CSV.", {}, { state: "rejected", leftBehind: true }),
    );
    expect(html).toContain("The destination document holds this text.");
    expect(html).toContain("Rejecting did not remove it.");
  });
});
