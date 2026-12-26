import { describe, expect, it } from "vitest";
import {
  changedBoundaries,
  nativeSessionRule,
  type PreviousTurn,
  type SessionScope,
} from "../src/runs.js";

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

describe("native session rule", () => {
  const previous: PreviousTurn = {
    providerId: "fixture",
    providerSessionId: "thr_1",
    nativeTurnEnded: true,
    scope,
  };
  const next = { providerId: "fixture", scope };
  const same = () => Promise.resolve(false);
  const changed = () => Promise.resolve(true);

  it("continues the session only when nothing changed", async () => {
    expect(await nativeSessionRule(previous, next, same)).toEqual({
      status: "resumed",
      providerSessionId: "thr_1",
    });
  });

  it("starts a new session in a new chat or with another provider", async () => {
    expect(await nativeSessionRule(undefined, next, same)).toEqual({
      status: "new",
    });
    expect(
      await nativeSessionRule(
        previous,
        { ...next, providerId: "codex-app-server" },
        same,
      ),
    ).toEqual({ status: "new" });
  });

  it("names a change of model and of context", async () => {
    expect(
      await nativeSessionRule(
        previous,
        { ...next, scope: { ...scope, modelId: "other" } },
        changed,
      ),
    ).toEqual({ status: "new_after_change", changed: ["modelId", "context"] });
  });

  it("starts a new session when the provider did not end the last turn", async () => {
    // A stop, a lost worker, or a failure before the provider was called.
    expect(
      await nativeSessionRule(
        { ...previous, nativeTurnEnded: false },
        next,
        same,
      ),
    ).toEqual({ status: "new_after_unconfirmed_stop" });
  });

  it("starts a new session when the last turn has no session", async () => {
    expect(
      await nativeSessionRule(
        { ...previous, providerSessionId: null, nativeTurnEnded: false },
        next,
        same,
      ),
    ).toEqual({ status: "new" });
  });
});
