import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  createSources,
  linkSources,
  sourceList,
} from "../../worker/src/research/text";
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
const shown = (text: string) =>
  [
    ...renderToStaticMarkup(createElement(Markdown, { text })).matchAll(
      /(?:href|src)="([^"]*)"/g,
    ),
  ].map((match) => match[1]!);
const links = (text: string) => shown(linkSources(text, sources));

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

it("keeps an address that holds an entity as the service returned it", () => {
  const url = "https://seen.example/a_b&sol;c?x=1&copy=2&y=*z*_w_";
  const own = createSources();
  own.addAction({ type: "search", queries: [], sources: [url] });
  own.number({
    text: "x",
    citations: [{ url, title: "A &sol; B", start: 0, end: 1 }],
  });
  for (const text of [
    linkSources("Fact [1].", own),
    linkSources("Fact \\[1].", own),
    linkSources("Fact \\\\![1].", own),
    linkSources(`Fact \\${url} now.`, own),
    linkSources(`See ${url} now.`, own),
    linkSources(`[here](${url})`, own),
    linkSources("https://other.example/\\[1]", own),
    linkSources(`[here\\](${url})`, own),
    linkSources(`[*a* \`b\\](${url})`, own),
    linkSources(`\\[here\\](<${url}>)`, own),
    sourceList(own),
  ])
    expect(shown(text).map((one) => one.replaceAll("&amp;", "&"))).toEqual([
      url,
    ]);
});

it("links only to returned addresses, whatever surrounds them", () => {
  const good = "https://seen.example/a_b&sol;c";
  const own = createSources();
  own.number({
    text: "x",
    citations: [{ url: good, title: "t", start: 0, end: 1 }],
  });
  const bits = '[ ] ( ) < > ! \\ ` * _ ~ | : 1 x " [1] [x] ]( ]:'
    .split(" ")
    .concat(
      " ",
      "\n",
      "&#91;",
      "&lt;",
      good,
      "https://evil.example/",
      "mailto:a@evil.example",
      "a@evil.example",
    );
  // A fixed sequence, so a failure can be repeated.
  let seed = 7;
  const next = (below: number) =>
    (seed = (seed * 48_271) % 2_147_483_647) % below;
  for (let i = 0; i < 20_000; i++) {
    const text = Array.from(
      { length: 2 + next(9) },
      () => bits[next(bits.length)],
    ).join("");
    for (const link of shown(linkSources(text, own)))
      expect({ text, link }).toEqual({
        text,
        link: good.replaceAll("&", "&amp;"),
      });
  }
});
