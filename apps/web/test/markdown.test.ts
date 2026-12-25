import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown, MARKDOWN_LIMITS } from "../app/markdown";

const render = (text: string) =>
  renderToStaticMarkup(createElement(Markdown, { text }));

/** Every element and attribute name in the output; text is escaped. */
function markup(html: string) {
  const tags = [...html.matchAll(/<([a-z0-9]+)((?:\s[^>]*)?)\/?>/gi)];
  return {
    elements: tags.map((tag) => tag[1]!),
    attributes: tags.flatMap((tag) =>
      [...tag[2]!.matchAll(/([a-z-]+)="/gi)].map((match) => match[1]!),
    ),
  };
}

const hrefs = (html: string) =>
  [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);

describe("Markdown", () => {
  it("renders headings, lists, tables, links and code", () => {
    const html = render(
      "# Title\n\n- one\n- two\n\n1. first\n\n|a|b|\n|-|-|\n|1|2|\n\n[docs](https://example.com/a)\n\n`x`\n\n```js\nconst a = 1;\n```",
    );
    expect(html).toContain('<h2 data-level="1">Title</h2>');
    expect(html).toMatch(/<ul>\s*<li>one<\/li>/);
    expect(html).toMatch(/<ol>\s*<li>first<\/li>/);
    expect(html).toContain("<td>1</td>");
    expect(html).toContain('aria-label="Table" tabindex="0"');
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain("<code>x</code>");
    expect(html).toContain('<pre tabindex="0"><code class="language-js">');
  });

  it("starts headings below the page's and never skips a level", () => {
    const html = render("### a\n\n###### b\n\n# c\n\n#### d");
    expect([...html.matchAll(/<h(\d)/g)].map((match) => match[1])).toEqual([
      "2",
      "3",
      "2",
      "3",
    ]);
  });

  it.each([
    "<script>alert(1)</script>",
    '<img src=x onerror="alert(1)">',
    "<svg onload=alert(1)><a href=javascript:alert(1)>x</a></svg>",
    '<iframe src="https://evil.invalid"></iframe>',
    "<style>body{background:url(https://evil.invalid)}</style>",
    'text <b id="chat-message" onclick="x()">bold</b>',
  ])("keeps raw HTML as text: %s", (source) => {
    const { elements, attributes } = markup(render(source));
    expect(elements.filter((tag) => !["div", "p"].includes(tag))).toEqual([]);
    expect(attributes).toEqual(["class"]);
  });

  it.each([
    "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:alert(1))",
    "[x](javascript&#58;alert(1))",
    "[x](&#106;avascript:alert(1))",
    "[x](javascript%3Aalert(1))",
    "[x](<java\tscript:alert(1)>)",
    "[x](<  javascript:alert(1)>)",
    "[x](java&#x09;script:alert(1))",
    "[x](java&#x0A;script:alert(1))",
    "[x](data:text/html;base64,PHNjcmlwdD4=)",
    "[x](vbscript:msgbox)",
    "[x](file:///etc/passwd)",
    "[x](//evil.invalid)",
    "[x](/settings)",
    "[x](#chat-message)",
    "[x](https:evil.invalid)",
    "[x][r]\n\n[r]: javascript:alert(1)",
    "<javascript:alert(1)>",
    "<data:text/html,x>",
    "![x](data:image/png;base64,AA==)",
    "[x](http://)",
    "<https://a.invalid:port>",
    `[x](https://example.com/${"a".repeat(MARKDOWN_LIMITS.url)})`,
  ])("makes no link of %j", (source) => {
    const html = render(source);
    expect(markup(html).elements).not.toContain("a");
    expect(markup(html).attributes).not.toContain("href");
  });

  it("opens links apart from the app and shows where they go", () => {
    const html = render("[https://bank.example](https://evil.invalid/login)");
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain("(evil.invalid)");
    expect(render("<https://bank.example@evil.invalid>")).toContain(
      "(evil.invalid)",
    );
    expect(render("<https://example.com/a>")).not.toContain("(example.com)");
    expect(render("<a@example.com>")).not.toContain("(a@example.com)");
    expect(render("[mail](mailto:a@example.com)")).toContain("(a@example.com)");
  });

  it.each([
    "![chart](https://evil.invalid/p.png)",
    "![chart][r]\n\n[r]: https://evil.invalid/p.png",
    "[![chart](https://evil.invalid/p.png)](https://example.com)",
  ])("loads no image: %j", (source) => {
    const html = render(source);
    const { elements, attributes } = markup(html);
    expect(elements).not.toContain("img");
    expect(attributes).not.toContain("src");
    // One link, never one nested in another.
    expect(hrefs(html)).toHaveLength(1);
    expect(html).toContain("chart");
  });

  it("runs nothing and sets no id from content", () => {
    const html = render(
      "---\ntitle: x\n---\n\n# chat-title\n\n$$x$$\n\n```mermaid\ngraph\n```\n\nnote[^1]\n\n[^1]: n",
    );
    expect(markup(html).attributes).not.toContain("id");
    expect(html).toContain("title: x");
    expect(html).toContain("$$x$$");
  });

  it("renders every prefix of a streamed reply", () => {
    const reply =
      "# T\n\n- **a** [l](https://example.com) ![i](https://example.com/i)\n\n|a|b|\n|-|-|\n|1|2|\n\n```js\nx\n```\n<script>";
    for (let end = 0; end <= reply.length; end++) {
      const html = render(reply.slice(0, end));
      expect(markup(html).elements).not.toContain("script");
      expect(html).not.toContain("markdown-plain");
    }
    expect(render("```\nstill open")).toContain("<pre");
    expect(render("[l](https://exa")).not.toContain("href");
  });

  it.each([
    ["long text", "a ".repeat(MARKDOWN_LIMITS.length)],
    ["deep quotes", `${"> ".repeat(5_000)}a`],
    ["deep lists", `${"- ".repeat(5_000)}a`],
    [
      "a list the parser would cut short",
      Array.from({ length: 12 }, (_, i) => `${"  ".repeat(i)}- n${i}`).join(
        "\n",
      ),
    ],
    [
      "a wide table",
      `${"|a".repeat(200)}|\n${"|-".repeat(200)}|\n${"|x|\n".repeat(200)}`,
    ],
  ])("shows %s as plain text", (_, source) => {
    expect(render(source)).toMatch(/^<div class="markdown-plain">/);
  });

  it("keeps everything that is nested within the bound", () => {
    const list = Array.from(
      { length: 9 },
      (_, i) => `${"  ".repeat(i)}- n${i}`,
    );
    const html = render(list.join("\n"));
    expect(html).toContain("n8");
    expect(html).not.toContain("markdown-plain");
    expect(render(`${"> ".repeat(18)}deep`)).toContain("<blockquote>");
    for (let depth = 1; depth < 40; depth++) {
      expect(render(`${"> ".repeat(depth)}word`)).toContain("word");
      expect(render(`${"- ".repeat(depth)}word`)).toContain("word");
    }
  });

  it("keeps list starts, column alignment and hard breaks", () => {
    const html = render("3. c\n\n|a|\n|:-:|\n|1|\n\nx\\\ny");
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('<td style="text-align:center">1</td>');
    expect(html).toContain("x<br/>y");
  });

  it("does not let references multiply a long address", () => {
    const source = `[r]: https://example.com/${"a".repeat(1_900)}\n\n${"[r] ".repeat(10_000)}`;
    expect(render(source).length).toBeLessThan(1_000_000);
  });

  // Each repeats one shape up to the length limit. Parsers have needed seconds
  // to minutes on several of them; CPU time, so that a busy machine can't fail it.
  const filled = (unit: string, start = "") =>
    start +
    unit.repeat(
      Math.floor((MARKDOWN_LIMITS.length - start.length) / unit.length),
    );
  const paired = (open: string, close: string) => {
    const count = Math.floor(
      MARKDOWN_LIMITS.length / (open.length + close.length),
    );
    return open.repeat(count) + close.repeat(count);
  };
  it.each([
    ["lazy quote lines", filled("b\n", "> a\n")],
    ["lazy list lines", filled("b\n", "- a\n")],
    ["lazy lines in nested quotes", filled("b\n", `${"> ".repeat(16)}a\n`)],
    ["lazy lines in a quoted list", filled("b\n", "1. > a\n")],
    ["nested images", paired("![", "](x)")],
    ["nested links", paired("[", "](x)")],
    ["nested emphasis", paired("*a **a ", " a** a*")],
    ["open brackets", filled("[")],
    ["open emphasis", filled("[*_")],
    ["open link destinations", filled("[a](")],
    ["backticks", filled("`a``")],
    ["angle brackets", filled("<a ")],
    ["entities", filled("&#")],
    ["list items", filled("- a\n")],
    ["loose list items", filled("- a\n\n")],
    ["paragraphs", filled("a *b* [c](https://d.e)\n\n")],
    ["headings", filled("# a\n")],
    ["table rows", filled("|a|\n", "|a|\n|-|\n")],
    [
      "a wide table header",
      `${filled("|a").slice(0, 24_000)}|\n${"|-".repeat(12_000)}|`,
    ],
    ["references", filled("[a] ", "[a]: https://b.c\n\n")],
    ["definitions", filled("[a]: /u\n")],
    ["autolinks", filled("<http://a.b>")],
  ])("renders %s in bounded time", { timeout: 60_000 }, (_, source) => {
    expect(source.length).toBeLessThanOrEqual(MARKDOWN_LIMITS.length);
    const before = process.cpuUsage();
    render(source);
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1_000).toBeLessThan(3_000);
  });
});
