// Repository consistency checks. Each check runs on the working tree and on a
// planted error.
import { describe, expect, it } from "vitest";
import {
  checkCommands,
  checkLinks,
  overlay,
  repositoryTree,
} from "./consistency/checks.ts";
import { anchors, markdownFiles, slug } from "./consistency/markdown.ts";

describe("Markdown links", () => {
  const files = markdownFiles();

  it("follows GitHub's heading slug rules", () => {
    expect(slug("12.3 Full release checklist")).toBe(
      "123-full-release-checklist",
    );
    expect(slug("004 — Some words after a dash")).toBe(
      "004--some-words-after-a-dash",
    );
    expect(slug("`example.some-key` and _Other_ use")).toBe(
      "examplesome-key-and-other-use",
    );
    expect(slug("Snake_case [link](x.md) **bold**")).toBe(
      "snake_case-link-bold",
    );
    expect([...anchors("# A\n## A\n```\n# Not a heading\n```\n### A")]).toEqual(
      ["a", "a-1", "a-2"],
    );
  });

  it("resolves every relative link and heading anchor", () => {
    expect(files.length).toBeGreaterThan(3);
    expect(checkLinks(files, repositoryTree)).toEqual([]);
  });

  it("fails on a planted broken anchor and a missing file", () => {
    const planted = overlay(repositoryTree, {
      "docs/target.md": "# 7 — A heading\n",
      "docs/planted.md":
        "[ok](target.md#7--a-heading)\n" +
        "[bad](target.md#7-a-heading)\n" +
        "[gone](evidence/missing.md)\n[web](https://example.com/x)\n" +
        "`[code](not-checked.md)`\n```\n[fenced](not-checked.md)\n```\n[self](#nowhere)\n" +
        "[^1]: See the notes.\n[pct](#100%)\n[titled](missing.md 'A title')",
    });
    expect(checkLinks(["docs/planted.md"], planted)).toEqual([
      'docs/planted.md:2: link "target.md#7-a-heading" names the anchor #7-a-heading, but docs/target.md has no heading with that GitHub slug.',
      'docs/planted.md:3: link "evidence/missing.md" names docs/evidence/missing.md, which does not exist.',
      'docs/planted.md:9: link "#nowhere" names the anchor #nowhere, but docs/planted.md has no heading with that GitHub slug.',
      'docs/planted.md:11: link "#100%" has the anchor #100%, which is not valid URL encoding.',
      'docs/planted.md:12: link "missing.md" names docs/missing.md, which does not exist.',
    ]);
  });
});

describe("documented commands", () => {
  const files = markdownFiles().filter((path) =>
    /^(?:README\.md|AGENTS\.md|docs\/[^/]+\.md$)/.test(path),
  );

  it("name existing pnpm scripts and script paths", () => {
    expect(checkCommands(files, repositoryTree)).toEqual([]);
  });

  it("fails on a planted unknown script and missing path", () => {
    const planted = overlay(repositoryTree, {
      "docs/planted.md":
        "`pnpm test` and `pnpm no:such`\n```sh\nnode scripts/missing.ts\n```\n",
    });
    expect(checkCommands(["docs/planted.md"], planted)).toEqual([
      "docs/planted.md: `pnpm no:such` is not a package.json script.",
      "docs/planted.md: scripts/missing.ts does not exist.",
    ]);
  });
});
