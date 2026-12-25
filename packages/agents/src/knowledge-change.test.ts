import { parseFrontMatter } from "@founderos/knowledge";
import { describe, expect, it } from "vitest";
import {
  applyChange,
  insideFence,
  OUTSIDE_LABEL,
  countPassage,
  textHash,
  UNVERIFIED_LABEL,
  type Change,
} from "./knowledge-change.js";

const change = (over: Partial<Change>): Change => ({
  mode: "replace",
  text: "new",
  title: "T",
  passage: "old",
  unverified: false,
  ...over,
});

describe("passage matching", () => {
  it("tells one place from several, also overlapping ones", () => {
    expect(countPassage("aaa", "aa")).toBe(2);
    expect(countPassage("abc", "")).toBe(0);
    expect(countPassage("abc", "b")).toBe(1);
    // Far too slow if every place were counted.
    expect(countPassage("a".repeat(1_000_000), "a".repeat(500_000))).toBe(2);
  });

  it("replaces only a passage found exactly once", () => {
    expect(applyChange("a old b", change({}))).toBe("a new b");
    expect(applyChange("a b", change({}))).toBeNull();
    expect(applyChange("old old", change({}))).toBeNull();
  });

  it("takes replacement text literally", () => {
    expect(applyChange("old", change({ text: "$& $1" }))).toBe("$& $1");
  });
});

describe("written text", () => {
  it("appends as a paragraph", () => {
    const append = change({ mode: "append", passage: null });
    expect(applyChange("# A\n", append)).toBe("# A\n\nnew\n");
    expect(applyChange("", append)).toBe("new\n");
  });

  it("marks model text in every mode", () => {
    for (const mode of ["create", "append", "replace"] as const) {
      expect(
        applyChange("x old y", change({ mode, unverified: true })),
      ).toContain(`${UNVERIFIED_LABEL}\n\nnew`);
    }
    expect(applyChange("x old y", change({ unverified: true }))).toBe(
      `x \n\n${UNVERIFIED_LABEL}\n\nnew\n\n y`,
    );
  });

  it("keeps a title with any character in the front matter", () => {
    for (const title of ['a"b: #c', "bell\u0007", "a\u2028b\u2029c"]) {
      const next = applyChange("", change({ mode: "create", title }))!;
      expect(parseFrontMatter(next)).toEqual({
        ok: true,
        frontMatter: { title },
      });
    }
  });

  it("binds a hash to the exact text", () => {
    expect(textHash("a")).not.toBe(textHash("a "));
    expect(textHash("a")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("outside text", () => {
  it("is fenced past any fence it brings, under both labels", () => {
    const written = applyChange(
      "",
      change({
        mode: "append",
        passage: null,
        unverified: true,
        outside: true,
        text: "```\n<b>x</b> [a](http://b.test)",
      }),
    );
    expect(written).toBe(
      `${UNVERIFIED_LABEL}\n\n${OUTSIDE_LABEL}\n\n\`\`\`\`text\n\`\`\`\n<b>x</b> [a](http://b.test)\n\`\`\`\`\n`,
    );
  });

  it("is not written into an open fence", () => {
    const open = "```\nold\n";
    expect(applyChange(open, change({ outside: true }))).toBeNull();
    expect(
      applyChange(open, change({ mode: "append", outside: true })),
    ).toBeNull();
    expect(applyChange(open, change({}))).toBe("```\nnew\n");
  });
});

describe("model text", () => {
  it("is not written where its label would be hidden in a fence", () => {
    const open = "```\nold\n";
    for (const mode of ["append", "replace"] as const)
      expect(applyChange(open, change({ mode, unverified: true }))).toBeNull();
  });
});

describe("open fences", () => {
  it("refuses a labelled change when a line can be read in too many ways", () => {
    const crafted = Array.from(
      { length: 300 },
      (_, index) => `${"`".repeat(index + 3)}|a\n-|-\n`,
    ).join("");
    // Following every reading would need gigabytes.
    const before = crafted + "\n".repeat(100_000);
    const append = change({ mode: "append", passage: null });
    expect(applyChange(before, { ...append, unverified: true })).toBeNull();
    expect(applyChange(before, append)).not.toBeNull();
  });

  it.each([
    ["a longer opening fence", "````\n```\n"],
    ["lone CR line ends", "preface\r```\rbody"],
    ["CRLF line ends", "~~~\r\ncode\r\n"],
    ["an info string with a backtick", "```a`b\n\n```\ncode\n"],
    ["a fence left open in a list item", "- x\n  ```\n  code\n\n```\ncode\n"],
    ["a list item after a paragraph line", "- x\nlazy\n\n  ```\n  code\n"],
    ["an empty list item", "-\n\n  ```\n  code\n"],
    ["a closing fence with text after it", "```\n``` x\n"],
    ["a closing fence indented too far", "```\n    ```\n"],
    ["a fence after a table head like one", "```| a |\n|---|\n```\ncode\n"],
    ["a line separator in the info string", "```\u2028\ncode\n"],
  ])("sees %s", (_name, text) => {
    expect(insideFence(text)).toBe(true);
  });

  it.each([
    ["a closed fence", "```js\ncode\n```\n"],
    ["a fence indented in a list", "1. Run:\n   ```sh\n   cmd\n    ```\n"],
    ["a fence that ends with its list item", "- x\n  ```\n  code\n"],
    ["a fence that ends with its quote", "> ```\n> code\n"],
    ["inline code at a line start", "```code``` is inline\n"],
    ["indented code", "text\n\n    ```\n"],
    ["a tilde fence around backticks", "~~~\n```\n~~~\n"],
  ])("does not see %s", (_name, text) => {
    expect(insideFence(text)).toBe(false);
  });
});
