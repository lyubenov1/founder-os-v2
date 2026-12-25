import { expect, it } from "vitest";
import { requestErrorText } from "../src/chat/client";
import { documentErrorText } from "../src/documents/client";
import { knowledgeErrorText } from "../src/knowledge/client";
import { errorText } from "../src/opportunities/client";

it("sends the owner to another tab, because a reload loses typed text", () => {
  for (const text of [
    requestErrorText({ status: 401, code: "sign_in_required" }),
    documentErrorText("sign_in_required"),
    knowledgeErrorText("sign_in_required"),
    errorText("sign_in_required"),
  ]) {
    expect(text).toBe(
      "Your session ended. Sign in again in another tab, then try again here.",
    );
  }
});
