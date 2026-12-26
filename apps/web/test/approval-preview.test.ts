import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ActionPreview, ApprovalPrompt } from "../app/chat/run-block";
import type { ApprovalActivity } from "../src/chat/view";

const move = (path: string, movePath: string) =>
  renderToStaticMarkup(
    createElement(ActionPreview, {
      preview: {
        kind: "file_change",
        truncated: false,
        files: [
          {
            path,
            movePath,
            change: "move",
            addedLines: 0,
            removedLines: 0,
            excerpt: null,
          },
        ],
      },
    }),
  );

it("shows where a moved file comes from and goes to apart", () => {
  const first = move("a → b", "c");
  const second = move("a", "b → c");
  const text = (html: string) => html.replace(/<[^>]*>/g, "");
  expect(text(first)).not.toBe(text(second));
  expect(first).toMatch(/From<\/dt><dd[^>]*>a → b<\/dd>/);
  expect(first).toMatch(/To<\/dt><dd[^>]*>c<\/dd>/);
});

const prompt = (preview: ApprovalActivity["preview"]) =>
  renderToStaticMarkup(
    createElement(ApprovalPrompt, {
      runId: "run",
      announce: () => undefined,
      approval: {
        approvalId: "a",
        kind: "file_change",
        summary: "A change",
        actionHash: "f".repeat(64),
        preview,
        expiresAt: null,
        outcome: null,
      },
    }),
  );
const approveButton = (html: string) =>
  html.match(/<button[^>]*>Approve once<\/button>/)?.[0] ?? "";
const stored = {
  path: "a",
  change: "add",
  movePath: null,
  addedLines: 1,
  removedLines: 0,
  excerpt: "a",
} as const;

it.each([
  [{ ...stored, incomplete: "binary" as const }, "a binary file"],
  // Stored before completeness was recorded.
  [stored, "recorded before complete previews were checked"],
])(
  "offers only Deny, with the reason, for an incomplete change",
  (file, why) => {
    const html = prompt({
      kind: "file_change",
      truncated: false,
      files: [file],
    });
    expect(approveButton(html)).toContain("disabled");
    expect(html).toContain(`Approve is unavailable: `);
    expect(html).toContain(why);
    // The excerpt is still shown.
    expect(html).toContain("<pre>a</pre>");
  },
);

it("offers Approve for a complete change", () => {
  const html = prompt({
    kind: "file_change",
    truncated: false,
    files: [{ ...stored, incomplete: null }],
  });
  expect(approveButton(html)).not.toContain("disabled");
});
