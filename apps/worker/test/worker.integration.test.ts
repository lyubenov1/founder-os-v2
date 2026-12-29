import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectStore } from "@founderos/agents";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  createDatabase,
  createPool,
  runMigrations,
  type Database,
  type DatabaseConfig,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workerHealth } from "../src/health.js";
import { createQueueClient } from "../src/queue.js";
import { startRunSupervisor, type RunSupervisor } from "../src/runs.js";

let config: DatabaseConfig;
let db: Database;
let producer: PgBoss;
let workspaceDir: string;
let initialHealth: Awaited<ReturnType<typeof workerHealth>>;
let teardown: (() => Promise<void>) | undefined;

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  description: string,
) {
  const timeout = Date.now() + 16_000;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(100);
  } while (Date.now() < timeout);
  throw new Error(`Timed out waiting for ${description}`);
}

function launch(relativePath: string, ...args: string[]) {
  return launchWith({}, relativePath, ...args);
}

/** With `runtimeId`, also holds the IPC channel a launcher would. */
function launchWith(
  { runtimeId, env }: { runtimeId?: string; env?: NodeJS.ProcessEnv },
  relativePath: string,
  ...args: string[]
) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL(relativePath, import.meta.url)), ...args],
    {
      stdio: ["ignore", "pipe", "pipe", ...(runtimeId ? ["ipc" as const] : [])],
      env: {
        ...process.env,
        ...(runtimeId && { FOUNDEROS_RUNTIME_WEB_ID: runtimeId }),
        FOUNDEROS_DB_HOST: config.host,
        FOUNDEROS_DB_PORT: String(config.port),
        FOUNDEROS_DB_NAME: config.database,
        FOUNDEROS_DB_USER: config.user,
        FOUNDEROS_DB_PASSWORD: config.password,
        FOUNDEROS_WORKSPACE_DIR: workspaceDir,
        ...env,
      },
    },
  );
  let stdout = "";
  let stderr = "";
  let exited = false;
  child.stdout!.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  return {
    result,
    async outputContaining(wanted: string) {
      return waitFor(() => {
        if (exited && !stdout.includes(wanted))
          throw new Error("Worker exited before expected output.");
        return Promise.resolve(stdout.includes(wanted) ? stdout : undefined);
      }, wanted);
    },
    output: () => stdout + stderr,
    /** "close" may never follow our own disconnect, so this awaits "exit". */
    async disconnect() {
      const left = once(child, "exit");
      child.disconnect();
      const [code] = (await left) as [number | null];
      return code;
    },
    async stop(signal: NodeJS.Signals = "SIGKILL") {
      if (!exited && child.exitCode === null) child.kill(signal);
      else if (child.exitCode !== null) return;
      return result;
    },
  };
}

beforeAll(async () => {
  const fixture = await createTestDatabase();
  config = fixture.config;
  const pool = createPool(config, { applicationName: "founderos-worker-test" });
  db = createDatabase(pool);
  producer = createQueueClient(config, "producer");
  teardown = async () => {
    try {
      await producer.stop();
    } finally {
      try {
        await pool.end();
      } finally {
        await fixture.drop();
      }
    }
  };
  await runMigrations(pool);
  workspaceDir = await mkdtemp(join(tmpdir(), "founderos-worker-"));
  const workspaceId = randomUUID();
  await mkdir(join(workspaceDir, ".founderos"));
  await writeFile(
    join(workspaceDir, ".founderos/workspace.json"),
    JSON.stringify({
      formatVersion: 1,
      workspaceId,
      createdAt: new Date().toISOString(),
    }),
  );
  await createProjectStore(db).registerWorkspace(workspaceId);
  initialHealth = await workerHealth(db);
  await producer.start({ attempts: 1 });
});
afterAll(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
  await teardown?.();
});

describe("durable worker against PostgreSQL", () => {
  it("reports a worker that never started as missing", async () => {
    expect(initialHealth.status).toBe("missing");
    expect(initialHealth.action).toContain("pnpm worker:start");
    // Also once the queue exists.
    expect(await workerHealth(db)).toMatchObject({ status: "missing" });
  });

  it("reports a live registry entry without a consumer as starting", async () => {
    const starting = createQueueClient(config, "worker", {
      instanceHeartbeatSeconds: 1,
    });
    let supervisor: RunSupervisor | undefined;
    try {
      await starting.start({ attempts: 1 });
      const health = await workerHealth(db);
      expect(health.status).toBe("starting");
      expect(health.action).toContain("Wait");
      expect(
        Math.abs(Date.now() - (health.heartbeatAt?.getTime() ?? NaN)),
      ).toBeLessThan(60_000);
      // Only the consumer that runs chats makes a worker healthy.
      await starting.createQueue("other");
      await starting.work("other", () => Promise.resolve());
      await waitFor(async () => {
        const [instance] = await starting.getInstances({});
        return instance?.workers.some((w) => w.queue === "other")
          ? true
          : undefined;
      }, "the other consumer's heartbeat");
      expect((await workerHealth(db)).status).toBe("starting");
      supervisor = await startRunSupervisor({
        workspaceId: randomUUID(),
        db,
        boss: starting,
        providers: new Map(),
        prepareSandbox: () => Promise.resolve(),
        log: () => {},
      });
      const ready = await waitFor(async () => {
        const ready = await workerHealth(db);
        return ready.status === "healthy" ? ready : undefined;
      }, "the run consumer heartbeat");
      expect(
        Math.abs(Date.now() - (ready.heartbeatAt?.getTime() ?? NaN)),
      ).toBeLessThan(60_000);
    } finally {
      await supervisor?.stop();
      await starting.stop();
    }
  });

  it.each([
    [
      "an unregistered workspace",
      () => ({ FOUNDEROS_WORKSPACE_DIR: join(workspaceDir, "missing") }),
      "worker_workspace_unregistered",
    ],
    [
      "an unreadable manifest",
      () => ({ FOUNDEROS_WORKSPACE_DIR: join(workspaceDir, "damaged") }),
      "worker_workspace_invalid: .founderos/workspace.json is not a valid",
    ],
    [
      "a missing Codex folder",
      () => ({
        FOUNDEROS_CODEX_BIN: "/synthetic/codex",
        FOUNDEROS_CODEX_HOME: "/synthetic/codex-home",
        FOUNDEROS_CODEX_ISOLATED_HOME: "/synthetic/home",
        FOUNDEROS_CODEX_BILLING_MODE: "plan",
      }),
      "worker_codex_config_invalid",
    ],
  ])(
    "names the cause when it cannot start: %s",
    async (_name, env, expected) => {
      const damaged = join(workspaceDir, "damaged/.founderos");
      await mkdir(damaged, { recursive: true });
      await writeFile(join(damaged, "workspace.json"), "{");
      const worker = launchWith({ env: env() }, "../dist/cli.js", "start");
      try {
        expect(await worker.result).toMatchObject({ code: 1 });
        expect(worker.output()).toContain(expected);
        expect(worker.output()).not.toContain("founderos_worker_started");
        expect(worker.output()).not.toContain("/synthetic");
      } finally {
        await worker.stop();
      }
    },
  );

  it("stops cleanly when Ctrl-C reaches it twice", async () => {
    const worker = launch("../dist/cli.js", "start");
    try {
      await worker.outputContaining("founderos_worker_started");
      void worker.stop("SIGINT");
      // Two signals sent at once can arrive as one.
      await delay(10);
      expect(await worker.stop("SIGINT")).toEqual({ code: 0, signal: null });
      expect(await workerHealth(db)).toMatchObject({ status: "stopped" });
    } finally {
      await worker.stop();
    }
  });

  it("reports a stopped worker, one that runs again and one that was killed", async () => {
    const healthOf = (status: string) =>
      waitFor(async () => {
        const health = await workerHealth(db);
        return health.status === status ? health : undefined;
      }, `a ${status} worker`);
    const first = launch("../dist/cli.js", "start");
    try {
      await first.outputContaining("founderos_worker_started");
      await healthOf("healthy");
      expect(await first.stop("SIGTERM")).toMatchObject({ code: 0 });
    } finally {
      await first.stop();
    }
    expect(await workerHealth(db)).toMatchObject({ status: "stopped" });

    const next = launch("./fixtures/run-worker.ts");
    try {
      await next.outputContaining("ready");
      await healthOf("healthy");
    } finally {
      await next.stop("SIGKILL");
    }
    await healthOf("stale");
  }, 60_000);

  it("allows one worker per runtime and ends it when its launcher disconnects", async () => {
    const runtimeId = randomUUID();
    const start = () => launchWith({ runtimeId }, "../dist/cli.js", "start");
    const first = start();
    const workers = [first];
    try {
      await first.outputContaining("founderos_worker_started");
      const second = start();
      workers.push(second);
      expect(await second.result).toMatchObject({ code: 1 });
      expect(second.output()).toContain("worker lock is occupied");
      expect(second.output()).not.toContain("founderos_worker_started");
      expect(await first.disconnect()).toBe(0);
      const next = start();
      workers.push(next);
      await next.outputContaining("founderos_worker_started");
    } finally {
      await Promise.all(workers.map((worker) => worker.stop()));
    }
  }, 60_000);

  // Last: the killed worker leaves its registry entry behind.
  it("ends by itself when the database never answers during its shutdown", async () => {
    // Passes everything on to the database until it falls silent.
    const sockets: Socket[] = [];
    const relay = createServer((client) => {
      const upstream = connect(config.port, config.host);
      sockets.push(client, upstream);
      for (const socket of [client, upstream]) socket.on("error", () => {});
      client.pipe(upstream).pipe(client);
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    // The worker's limit of 30 seconds, made short.
    const shorten = `const set = globalThis.setTimeout;
      globalThis.setTimeout = (run, ms, ...rest) =>
        set(run, ms === 30_000 ? 1_000 : ms, ...rest);`;
    const worker = launchWith(
      {
        env: {
          FOUNDEROS_DB_PORT: String((relay.address() as AddressInfo).port),
          NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(shorten)}`,
        },
      },
      "../dist/cli.js",
      "start",
    );
    try {
      await worker.outputContaining("founderos_worker_started");
      for (const socket of sockets) socket.unpipe().pause();
      const at = Date.now();
      expect(await worker.stop("SIGTERM")).toEqual({ code: 1, signal: null });
      expect(worker.output()).toContain("founderos_worker_shutdown_timed_out");
      // The run queue alone would take 10 seconds.
      expect(Date.now() - at).toBeLessThan(9_000);
    } finally {
      await worker.stop();
      for (const socket of sockets) socket.destroy();
      relay.close();
    }
  }, 60_000);
});
