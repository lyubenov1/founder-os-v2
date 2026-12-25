import type { Database } from "@founderos/database/connection";
import { sql } from "drizzle-orm";
import { PgBoss, fromDrizzle } from "pg-boss";
import { runQueue, workerName } from "./queue.js";

export type WorkerHealth = {
  status: "healthy" | "starting" | "stopped" | "stale" | "missing";
  heartbeatAt?: Date;
  action?: string;
};

export async function workerHealth(db: Database): Promise<WorkerHealth> {
  // A read-only adapter avoids starting another worker or creating a registry row.
  const reader = new PgBoss({ db: fromDrizzle(db, sql), schema: "pgboss" });
  if (!(await reader.isInstalled())) {
    return {
      status: "missing",
      action: "Start the worker with pnpm worker:start.",
    };
  }

  let after: string | undefined;
  let startingAt: Date | undefined;
  let latest: { heartbeatAt: Date; stopped: boolean } | undefined;
  const pageSize = 100;
  while (true) {
    const page = await reader.getInstances({ after, limit: pageSize });
    for (const instance of page) {
      if (instance.name !== workerName) continue;
      // The Drizzle adapter can return PostgreSQL timestamp text despite pg-boss's Date type.
      const heartbeatAt = new Date(instance.heartbeatOn);
      if (Number.isNaN(heartbeatAt.getTime())) {
        throw new Error("Invalid worker heartbeat timestamp.");
      }
      if (instance.live) {
        if (instance.workers.some((worker) => worker.queue === runQueue)) {
          return { status: "healthy", heartbeatAt };
        }
        if (!startingAt || heartbeatAt > startingAt) {
          startingAt = heartbeatAt;
        }
      }
      if (!latest || heartbeatAt > latest.heartbeatAt) {
        latest = {
          heartbeatAt,
          stopped: !!instance.stoppedOn,
        };
      }
    }
    const last = page.at(-1);
    if (!last || page.length < pageSize) break;
    after = last.id;
  }

  if (startingAt) {
    return {
      status: "starting",
      heartbeatAt: startingAt,
      action: "Wait for the worker to register its queue and check again.",
    };
  }
  if (!latest)
    return {
      status: "missing",
      action: "Start the worker with pnpm worker:start.",
    };
  return {
    status: latest.stopped ? "stopped" : "stale",
    heartbeatAt: latest.heartbeatAt,
    action: "Check the worker terminal and restart with pnpm worker:start.",
  };
}
