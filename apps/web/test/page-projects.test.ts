import { expect, it } from "vitest";
import "../src/page-projects";

it("does not bring a second copy of the chat API's shutdown hook to pages", () => {
  expect(globalThis).not.toHaveProperty("founderosChatShutdown");
});
