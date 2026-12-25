import { frontMatterBlock, parseFrontMatter } from "@founderos/knowledge";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownPreview } from "../app/documents/markdown-preview";

const render = (text: string) =>
  renderToStaticMarkup(
    createElement(MarkdownPreview, { text, label: "Preview" }),
  );

describe("MarkdownPreview", () => {
  it.each(["\n", "\r\n"])("shows leading front matter as code (%j)", (end) => {
    const html = render(
      ["---", "id: abc", "title: Plan", "---", "# Body"].join(end),
    );
    expect(html).toContain("<code>---");
    expect(html).toContain("title: Plan");
    expect(html).not.toContain("<hr");
    expect(html.match(/<h\d/g)).toEqual(["<h2"]);
  });

  // The page repeats the rule of the workspace scan, which it cannot load.
  it.each([
    ["ordinary", "---\nid: a\n---\nText\n", true],
    ["BOM", "\uFEFF---\nid: a\n---\nText\n", true],
    ["CRLF", "---\r\nid: a\r\n---\r\nText\r\n", true],
    ["mixed line ends", "---\nid: a\r\n---\nText\n", true],
    ["empty", "---\n---\nText\n", true],
    ["closed at the end of the file", "---\nid: a\n---", true],
    ["lone CR", "---\rid: a\r---\rText\r", false],
    ["lone CR after the closing line", "---\nid: a\n---\rText\n", false],
    ["no closing line", "---\nid: a\nText\n", false],
    ["spaces after the first line", "--- \nid: a\n---\nText\n", false],
    ["spaces after the closing line", "---\nid: a\n--- \nText\n", false],
    ["a longer closing line", "---\nid: a\n----\nText\n", false],
  ])("finds the front matter the scan finds: %s", (_name, text, closed) => {
    const block = frontMatterBlock(text);
    expect(block !== "").toBe(closed);
    const shown = render(text).split('<div class="markdown">').length - 1;
    expect(shown).toBe(closed ? 2 : 1);
    if (closed) expect(render(text)).toContain(`<code>${block}</code>`);
    const parsed = parseFrontMatter(text);
    // Unclosed is a problem of the document; without a first line it has none.
    expect(parsed.ok && Object.keys(parsed.frontMatter)).toEqual(
      closed && block.includes("id")
        ? ["id"]
        : /^\uFEFF?---\r?\n/.test(text) && !closed
          ? false
          : [],
    );
  });

  it("leaves a later or unclosed block to Markdown", () => {
    expect(render("text\n\n---\n")).not.toContain("<pre");
    expect(render("---\nno end")).not.toContain("<pre");
    expect(render("---\nno end")).toContain("<hr");
  });
});
