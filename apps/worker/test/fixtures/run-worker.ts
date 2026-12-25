import {
  createDatabase,
  createPool,
  loadDatabaseConfig,
} from "@founderos/database/connection";
import { UNKNOWN_USAGE } from "@founderos/providers";
import { createFixtureProvider } from "@founderos/providers/fixture";
import { createQueueClient } from "../../dist/queue.js";
import { startRunSupervisor } from "../../dist/runs.js";

// A worker process with the fixture provider and short timings, for kill tests.
// The test parent kills it with SIGKILL, so nothing here runs a clean shutdown.
const ids = { providerSessionId: "thr_kill", providerTurnId: "turn_kill" };
const provider = createFixtureProvider({
  scripts: {
    "tool then hang": {
      steps: [
        {
          kind: "emit",
          event: {
            ...ids,
            type: "session.started",
            payload: { providerId: "fixture", resumed: false, modelId: null },
          },
        },
        {
          kind: "emit",
          event: {
            ...ids,
            type: "message.delta",
            payload: { messageId: "m", text: "Working on it" },
          },
        },
        {
          kind: "emit",
          event: {
            ...ids,
            type: "tool.requested",
            payload: {
              toolCallId: "t",
              toolName: "shell",
              kind: "command",
              summary: "Write a file",
            },
          },
        },
        {
          kind: "emit",
          event: { ...ids, type: "tool.started", payload: { toolCallId: "t" } },
        },
        { kind: "hang" },
      ],
    },
    reply: {
      steps: [
        {
          kind: "emit",
          event: {
            type: "message.completed",
            payload: { messageId: "m", text: "Done" },
          },
        },
        {
          kind: "emit",
          event: { type: "run.completed", payload: { usage: UNKNOWN_USAGE } },
        },
      ],
    },
  },
  onExecute: (identity) => console.log(`executed ${identity.runId}`),
});

const config = loadDatabaseConfig();
const pool = createPool(config, {
  applicationName: "founderos-test-run-worker",
  max: 4,
});
const boss = createQueueClient(config, "worker", {
  superviseIntervalSeconds: 1,
  instanceHeartbeatSeconds: 1,
});
await boss.start({ attempts: 1 });
await startRunSupervisor({
  workspaceId: "00000000-0000-4000-8000-000000000001",
  db: createDatabase(pool),
  // These runs name placeholder paths; sandbox.test.ts covers the folder.
  prepareSandbox: () => Promise.resolve(),
  boss,
  providers: new Map([["fixture", provider]]),
  leaseMs: 2_000,
  renewMs: 300,
  reconcileMs: 500,
  log: (entry) => console.log(JSON.stringify(entry)),
});
console.log("ready");
