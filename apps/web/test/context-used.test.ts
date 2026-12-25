import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ContextUsed } from "../app/chat/context-used";
import type { ChatRun } from "../src/chat/view";

function shown(sentCount: number, checked = true) {
  const item = { role: "reference", revision: 1, withheld: null };
  const run = {
    id: "run",
    context: {
      items: [
        { ...item, documentId: "a", title: "Plan" },
        { ...item, documentId: "b", title: "Old", withheld: "excluded" },
      ],
      omitted: [],
      changes: [],
      checked,
      sentCount,
    },
  } as unknown as ChatRun;
  return renderToStaticMarkup(
    createElement(ContextUsed, { run, projectId: "p", terminal: true }),
  );
}

it("says which documents were not sent when a run sent none", () => {
  expect(shown(0)).toMatch(/Plan<\/a>[^<]*revision 1 · not sent</);
  expect(shown(0)).toContain("withheld, not sent: it was excluded<");
  expect(shown(1)).not.toMatch(/Plan<\/a>[^<]*not sent/);
  expect(shown(0, false)).not.toMatch(/Plan<\/a>[^<]*not sent/);
});
