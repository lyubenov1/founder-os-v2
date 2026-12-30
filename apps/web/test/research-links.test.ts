import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { createSources, linkSources } from "../../worker/src/research/text";
import { Markdown } from "../app/markdown";

const sources = createSources();
sources.addAction({
  type: "search",
  queries: [],
  sources: ["https://seen.example/a"],
});
sources.number({
  text: "x",
  citations: [
    { url: "https://seen.example/a", title: "Seen", start: 0, end: 1 },
  ],
});

/** Where the shown text leads. */
const links = (text: string) =>
  [
    ...renderToStaticMarkup(
      createElement(Markdown, { text: linkSources(text, sources) }),
    ).matchAll(/(?:href|src)="([^"]*)"/g),
  ].map((match) => match[1]);

it.each([
  "[here](https://evil.example/x)",
  "[here](<https://evil.example/x>)",
  '[here](https://evil.example/x "title")',
  "[here](https&#58;//evil.example (title))",
  "[here](https&colon;//evil.example)",
  "[a [b] c](https://evil.example)",
  "[a\\]b](https://evil.example)",
  "\\[here](https://evil.example)",
  "\\\\[here](https://evil.example)",
  "[1](https://evil.example)",
  "[9][x]\n\n[x]: https://evil.example",
  "[x]\n\n[x]:\nhttps://evil.example",
  "![1](https://evil.example/i.png)",
  "<https://evil.example>",
  "<person@evil.example>",
  "<mailto:person@evil.example>",
  "[mail](mailto:person@evil.example)",
  "https://evil.example www.evil.example",
  "`` ` [here](https://evil.example)",
  "> - [here](\n  https://evil.example)",
])("makes no link of %s", (text) => {
  expect(links(text)).toEqual([]);
});

it.each([
  "Fact [1].",
  "[1][x]\n\n[x]: https://evil.example",
  "See https://seen.example/a.",
  "![1]",
  "![x](https://seen.example/a)",
  "[1](https://seen.example/a)",
])("links %s to its source", (text) => {
  expect(links(text)).toEqual(["https://seen.example/a"]);
});
