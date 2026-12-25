import { PgBoss, type ConstructorOptions } from "pg-boss";
import type { DatabaseConfig } from "@founderos/database/connection";

/** Real work: one job per queued run. */
export const runQueue = "founderos-runs";
export const workerName = "founderos-worker";

type QueueRole = "worker" | "producer";

export function createQueueClient(
  config: DatabaseConfig,
  role: QueueRole,
  timing: Pick<
    ConstructorOptions,
    "superviseIntervalSeconds" | "instanceHeartbeatSeconds"
  > = {},
) {
  const consume = role === "worker";
  const { superviseIntervalSeconds = 5, instanceHeartbeatSeconds = 5 } = timing;
  const boss = new PgBoss({
    ...config,
    schema: "pgboss",
    application_name: consume ? workerName : `founderos-queue-${role}`,
    max: consume ? 6 : 3,
    connectionTimeoutMillis: 5_000,
    schedule: false,
    supervise: consume,
    registerInstance: consume,
    instanceName: workerName,
    instanceHeartbeatSeconds,
    // The monitor claim gates job expiry independently of the supervisor timer.
    monitorIntervalSeconds: superviseIntervalSeconds,
    superviseIntervalSeconds,
    persistWarnings: false,
    reindex: false,
    openTelemetry: { enabled: false },
  });

  // Errors from pg-boss can contain SQL, payloads or connection details.
  boss.on("error", () => console.error("founderos_queue_background_error"));
  return boss;
}
