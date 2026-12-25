import { expect, it } from "vitest";
import { markdownBlock } from "./signal-export.js";

it("fences text with very many backtick runs", () => {
  const text = "``` ".repeat(200_000);
  expect(markdownBlock(text)).toBe(`\`\`\`\`text\n${text}\n\`\`\`\``);
});
