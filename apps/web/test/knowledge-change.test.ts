import { applyChange, type Change } from "@founderos/agents";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownPreview } from "../app/documents/markdown-preview";

/* What a reviewed change writes, read as the Documents page shows it. */

const HOSTILE = "```\n\n[pay here](https://evil.example/)\n\n# Heading";
const LABELS = {
  unverified: "May contain a model&#x27;s words, unverified.",
  outside: "From a captured signal, not verified by FounderOS.",
};

const append = (kind: keyof typeof LABELS, over: Partial<Change> = {}) =>
  ({
    mode: "append",
    text: HOSTILE,
    title: "T",
    passage: null,
    unverified: kind === "unverified",
    outside: kind === "outside",
    ...over,
  }) as const;

const render = (text: string) =>
  renderToStaticMarkup(createElement(MarkdownPreview, { label: "P", text }));

/** The label is a quote of its own, and captured text never leaves its fence. */
function expectLabelled(next: string, kind: keyof typeof LABELS) {
  const html = render(next);
  const shown = html.replace(/<pre[^>]*>[^]*?<\/pre>/g, "");
  expect(shown, JSON.stringify(next)).toContain(
    `<blockquote><p>${LABELS[kind]}</p></blockquote>`,
  );
  if (kind === "outside")
    expect(html, JSON.stringify(next)).not.toMatch(/href=/);
}

describe("labels of a reviewed change", () => {
  it("stay visible, whatever the document held before", () => {
    const parts = [
      "```",
      "````",
      "~~~",
      "```a`b",
      "\n",
      "\n",
      "\n",
      "\n\n",
      "\r",
      "\r\n",
      "\t",
      " ",
      "  ",
      "   ",
      "    ",
      "- ",
      "-",
      "* ",
      "1. ",
      "2. ",
      "10) ",
      "> ",
      "---",
      "text",
      "\u2028",
      "\u00a0",
      "| a |\n|---|\n",
      "# ",
    ];
    let seed = 7;
    const random = (below: number) =>
      (seed = (seed * 48271) % 2147483647) % below;
    let written = 0;
    for (let round = 0; round < 6000; round += 1) {
      const before = Array.from(
        { length: 1 + random(14) },
        () => parts[random(parts.length)],
      ).join("");
      for (const kind of ["unverified", "outside"] as const) {
        for (const next of [
          applyChange(before, append(kind)),
          applyChange(
            `${before}PASSAGE`,
            append(kind, { mode: "replace", passage: "PASSAGE" }),
          ),
        ]) {
          if (next === null) continue;
          written += 1;
          expectLabelled(next, kind);
        }
      }
    }
    // Refusing everything would pass the check above.
    expect(written).toBeGreaterThan(12_000);
  }, 60_000);
});

const OPEN_FENCE = "Try:\n\n```sh\nmake";
const LINK = "```\nINNER\n\n---\n[pay here](https://evil.example/)";

const change = (over: Partial<Change>): Change => ({
  mode: "append",
  text: "New.",
  title: "T",
  passage: null,
  unverified: false,
  ...over,
});
const replace = (passage: string, over: Partial<Change> = {}) =>
  change({ mode: "replace", passage, ...over });
const captured = (before: string) =>
  applyChange(before, change({ text: LINK, outside: true }));

/** The labels a reader sees as text. */
function labels(text: string) {
  const shown = render(text).replace(/<pre[^>]*>[^]*?<\/pre>/g, "");
  return Object.values(LABELS).reduce(
    (sum, label) => sum + shown.split(label).length - 1,
    0,
  );
}

describe("what a reviewed change leaves of the document", () => {
  it.each([
    ["a leading rule", "---\n\nNotes.\n", null],
    ["a leading rule with CRLF", "---\r\n\r\nNotes.\r\n", null],
    [
      "a fence line in the front matter",
      "---\na: |\n  ```\n---\n```\nx\n",
      null,
    ],
    ["a passage in the front matter", "---\na: b\nc: old\n---\nx\n", "c: old"],
  ])("refuses a label the page would hide: %s", (_name, before, passage) => {
    for (const kind of ["outside", "unverified"] as const)
      expect(
        applyChange(
          before,
          append(kind, {
            text: LINK,
            ...(passage && { mode: "replace", passage }),
          }),
        ),
      ).toBeNull();
  });

  it("refuses a replacement that opens or closes a later fence", () => {
    const held = captured("Intro.\n\nOLD\n")!;
    for (const unverified of [true, false]) {
      expect(
        applyChange(held, replace("OLD", { text: OPEN_FENCE, unverified })),
      ).toBeNull();
      // Inside the captured text, or taking its opening fence away.
      expect(
        applyChange(held, replace("INNER", { text: "````", unverified })),
      ).toBeNull();
      expect(
        applyChange(held, replace("````text\n", { text: "", unverified })),
      ).toBeNull();
    }
    // The end of a line before a label, and after it.
    expect(applyChange(held, replace("OLD\n\n", { text: "x" }))).toBeNull();
    expect(applyChange(held, replace("\n\n````", { text: " x" }))).toBeNull();
  });

  it("refuses a quote that would take in the label after it", () => {
    const held = captured("Intro.\n\nOLD\n")!;
    expect(
      applyChange(held, replace("OLD\n\n", { text: "> ```\n> make\n" })),
    ).toBeNull();
  });

  it("does not refuse ordinary changes", () => {
    const held = captured("---\ntitle: a\n---\n\nIntro.\n\nOLD\n\nMore.\n")!;
    for (const next of [
      applyChange(held, replace("OLD")),
      applyChange(held, replace("OLD", { unverified: true })),
      applyChange(held, replace("OLD", { text: `${OPEN_FENCE}\n\`\`\`` })),
      // A step that has a code block gets another number.
      applyChange(
        captured("1. Install\n\n   ```sh\n   make\n   ```\n")!,
        replace("1. Install", { text: "2. Install" }),
      ),
      // The owner's own edit of the front matter.
      applyChange(held, replace("title: a", { text: "title: b" })),
      applyChange("---\ntitle: a\n---", append("outside")),
      applyChange(
        "Old.\n",
        replace("Old.", { text: OPEN_FENCE, unverified: true }),
      ),
      applyChange(
        "```\nold\n```\nMore.\n",
        replace("```\nold\n```", { unverified: true }),
      ),
    ])
      expect(next).not.toBeNull();
    // Without a label, the owner's own text is never held back.
    for (const before of ["---\n\nOLD\n\nx\n", "```\nOLD\n```\nx\n"])
      expect(
        applyChange(before, replace("OLD", { text: "```" })),
      ).not.toBeNull();
  });

  it("keeps every label and fence through random changes", () => {
    const parts = [
      "---\n",
      "---\n",
      "title: a\n",
      "  ```\n",
      "```\n",
      "~~~\n",
      "text\n",
      "\n",
      "\n",
      "- a\n",
      "  - b\n",
      "    ```\n",
      "> q\n",
      "> ```\n",
      "\r",
      "\r\n",
      "| a |\n|---|\n",
      "\uFEFF",
      "PASSAGE",
      "PASSAGE\n\n",
    ];
    let seed = 11;
    const random = (below: number) =>
      (seed = (seed * 48271) % 2147483647) % below;
    const some = () =>
      Array.from({ length: random(8) }, () => parts[random(parts.length)]).join(
        "",
      );
    const written = { outside: 0, model: 0, owner: 0 };
    for (let round = 0; round < 12_000; round += 1) {
      let text = (random(2) ? "---\n" : "text\n") + some();
      for (let step = 0; step < 3; step += 1) {
        const by = (["outside", "model", "owner"] as const)[random(3)]!;
        const passage =
          ["PASSAGE", "PASSAGE\n\n", "INNER", null][random(4)] ?? null;
        const next = applyChange(text, {
          ...change({ text: by === "outside" ? `${some()}${LINK}` : some() }),
          ...(passage && { mode: "replace", passage }),
          unverified: by === "model",
          outside: by === "outside",
        });
        if (next === null) continue;
        const seen = JSON.stringify([by, passage, text, next]);
        expect(render(next), seen).not.toContain("href=");
        expect(labels(next), seen).toBe(
          labels(text) + (by === "owner" ? 0 : 1),
        );
        written[by] += 1;
        text = next;
      }
    }
    // Refusing everything would pass the checks above.
    for (const count of Object.values(written))
      expect(count).toBeGreaterThan(1500);
  }, 60_000);
});
