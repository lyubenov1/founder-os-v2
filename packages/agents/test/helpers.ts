import type { Database } from "@founderos/database/connection";
import { createProjectStore } from "../src/projects.js";
import { createRunStore } from "../src/runs.js";
import {
  createConversationStore,
  type RunSpec,
  type EnqueueRun,
} from "../src/conversations.js";

export const TEST_WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";

/** Registers the test workspace and returns its initial project's ID. */
export async function testProjectId(db: Database) {
  const outcome =
    await createProjectStore(db).registerWorkspace(TEST_WORKSPACE_ID);
  if (outcome.status !== "registered") throw new Error(outcome.reason);
  return outcome.initialProject.id;
}

/** A fixture-provider run spec. Nothing is ever sent to a real provider. */
export function fixtureRunSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    providerId: "fixture",
    billingMode: "local",
    agentVersionId: "agent-v1",
    skillVersionIds: [],
    policyVersionId: "policy-v1",
    contextManifestId: "manifest-v1",
    execution: {
      workspaceId: TEST_WORKSPACE_ID,
      sandboxDir: "/tmp/founderos-test-sandbox",
      tools: [],
      limits: {
        maxDurationMs: 60_000,
        maxOutputBytes: 1_000_000,
        maxToolCalls: 0,
      },
    },
    ...overrides,
  };
}

export const noEnqueue: EnqueueRun = () => Promise.resolve();

/**
 * Creates `count` running runs, each on its own conversation's root branch,
 * as a worker would hold them. Approvals are requested and used only while a
 * run runs.
 */
export async function createRunningRuns(db: Database, count: number) {
  const conversations = createConversationStore(db);
  const runs = createRunStore(db);
  const projectId = await testProjectId(db);
  const runIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const created = await conversations.createConversation({
      title: "Test runs",
      projectId,
    });
    if (created.status !== "created") throw new Error(created.reason);
    const turn = await conversations.startTurn(
      {
        branchId: created.branch.id,
        content: `turn ${index}`,
        run: fixtureRunSpec(),
      },
      noEnqueue,
    );
    if (turn.status !== "started") throw new Error(turn.reason);
    const claim = await runs.claim(
      turn.runId,
      "worker:test",
      3_600_000,
      TEST_WORKSPACE_ID,
    );
    if (claim.status !== "claimed") throw new Error(claim.status);
    runIds.push(turn.runId);
  }
  return runIds;
}
