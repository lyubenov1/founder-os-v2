import { describe, expect, it } from "vitest";
import { changedBoundaries, type SessionScope } from "../src/runs.js";

const scope: SessionScope = {
  billingMode: "local",
  modelId: null,
  agentVersionId: "agent-v1",
  policyVersionId: "policy-v1",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000002",
  sandboxDir: "/tmp/sandbox",
  tools: [],
};

// Stores cannot produce these changes within one branch, so compare directly.
describe("native session boundaries", () => {
  it.each(["workspaceId", "projectId"] as const)(
    "treats a different %s as a changed boundary",
    (key) => {
      expect(changedBoundaries(scope, { ...scope })).toEqual([]);
      expect(
        changedBoundaries(scope, {
          ...scope,
          [key]: "00000000-0000-4000-8000-000000000003",
        }),
      ).toEqual([key]);
    },
  );
});
