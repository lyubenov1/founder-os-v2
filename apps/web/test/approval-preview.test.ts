import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ActionPreview } from "../app/chat/run-block";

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
