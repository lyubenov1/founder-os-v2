import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createDatabase,
  createPool,
  loadDatabaseConfig,
} from "@founderos/database/connection";
import { requireRuntime, spawnLocked } from "@founderos/database/runtime";
import { createOwnerStore, localWebConfig } from "@founderos/security";
import { registerWorkspace } from "../../apps/ops/dist/commands.js";
import { initializeWorkspace } from "../../apps/ops/dist/workspace.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const web = join(root, "apps/web");
const next = createRequire(join(web, "package.json"));

type Running = {
  child: ChildProcess;
  exit: Promise<void>;
  ready: boolean;
  ended: boolean;
};

async function stop(process: Running | undefined, signal: NodeJS.Signals) {
  if (!process || process.ended) return;
  process.child.kill(signal);
  const timeout = new AbortController();
  try {
    await Promise.race([
      process.exit,
      delay(12_000, undefined, { signal: timeout.signal }).then(async () => {
        process.child.kill("SIGKILL");
        await process.exit;
        throw new Error("Fixture process did not stop in time.");
      }),
    ]);
  } finally {
    timeout.abort();
  }
}

export async function createSlot(
  directory: string,
  log: (event: string) => void,
  options: {
    fixtureProvider?: boolean;
    planDir?: boolean;
    embeddingsUrl?: string | null;
  } = {},
) {
  const runtime = await requireRuntime({ fixture: directory, create: true });
  const workspace = join(directory, "workspace");
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    TMPDIR: directory,
    NEXT_TELEMETRY_DISABLED: "1",
    FOUNDEROS_WEB_PORT: String(runtime.webPort),
    FOUNDEROS_WORKSPACE_DIR: workspace,
    ...(options.fixtureProvider && { FOUNDEROS_FIXTURE_PROVIDER: "1" }),
    ...(options.planDir && {
      FOUNDEROS_CHATGPT_PLAN_DIR: join(directory, "plan"),
    }),
    ...(options.embeddingsUrl && {
      FOUNDEROS_EMBEDDINGS_URL: options.embeddingsUrl,
      FOUNDEROS_EMBEDDINGS_MODEL: "fake",
      FOUNDEROS_EMBEDDINGS_DIMENSION: "4",
    }),
  };
  let databaseEnv: NodeJS.ProcessEnv | undefined;
  const { port, origin } = localWebConfig(env);
  let webProcess: Running | undefined;
  let worker: Running | undefined;
  let attemptedDatabase = false;

  async function verifiedEnv() {
    const current = await runtime.environment("test");
    if (
      databaseEnv &&
      current.FOUNDEROS_DB_PORT !== databaseEnv.FOUNDEROS_DB_PORT
    ) {
      throw new Error("Fixture database binding changed.");
    }
    databaseEnv = current;
    return { ...current, ...env };
  }

  function launch(
    name: "web" | "worker",
    cwd: string,
    args: string[],
    readyLine: RegExp,
    verified: NodeJS.ProcessEnv,
  ) {
    log(`${name}: starting`);
    const child = spawn(process.execPath, args, {
      cwd,
      env: verified,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const running: Running = {
      child,
      ready: false,
      ended: false,
      exit: new Promise((resolve) => {
        child.on("error", () => log(`${name}: launch error`));
        child.once("close", (code, signal) => {
          running.ended = true;
          log(`${name}: exited (${signal ?? code})`);
          resolve();
        });
      }),
    };
    for (const [stream, channel] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const) {
      createInterface({ input: stream }).on("line", (line) => {
        if (readyLine.test(line)) {
          running.ready = true;
          log(`${name}: ready`);
        } else if (line.trim()) {
          // Child output can include URLs, settings or user data. Log only the stream.
          log(`${name}: ${channel} message`);
        }
      });
    }
    return running;
  }

  async function startWeb() {
    webProcess = launch(
      "web",
      directory,
      [
        next.resolve("next/dist/bin/next"),
        "start",
        web,
        "--hostname",
        "127.0.0.1",
        "--port",
        port,
      ],
      /Ready in /,
      await verifiedEnv(),
    );
    for (let attempt = 0; attempt < 100; attempt++) {
      if (webProcess.ended)
        throw new Error("Fixture web process exited during startup.");
      if (webProcess.ready) return;
      await delay(100);
    }
    throw new Error("Fixture web process did not become ready.");
  }

  return {
    origin,
    async prepare() {
      // Next itself loads per-app env files. The root .env is not used by these entry points.
      const files = await readdir(web);
      if (
        files.some((file) =>
          /^\.env(?:\.local|\.production(?:\.local)?)?$/.test(file),
        )
      )
        throw new Error(
          "Run the suite in a checkout without Next.js production env files under apps/web.",
        );
      await initializeWorkspace(workspace);
      log("workspace: initialized");
      attemptedDatabase = true;
      await runtime.exclusive("test", () => runtime.start("test"));
      log("database: ready");
      try {
        await runtime.exclusive("test", async (lock) => {
          const child = spawnLocked(
            lock,
            process.execPath,
            ["packages/database/dist/cli/migrate.js"],
            {
              cwd: root,
              env: await verifiedEnv(),
              stdio: ["ignore", "ignore", "ignore"],
              timeout: 30_000,
            },
          );
          const code = await new Promise((resolve) => {
            child.once("error", resolve);
            child.once("exit", resolve);
          });
          if (code !== 0) throw new Error("Migration did not succeed.");
        });
        log("database: migrations applied");
        await registerWorkspace(
          loadDatabaseConfig(await verifiedEnv()),
          workspace,
        );
      } catch {
        throw new Error("Fixture database migration failed.");
      }
      await startWeb();
    },
    workspaceLocation: () => realpath(workspace),
    async issueOwnerCode() {
      const pool = createPool(loadDatabaseConfig(await verifiedEnv()), {
        applicationName: "founderos-e2e",
      });
      try {
        return await createOwnerStore(createDatabase(pool)).issueCode();
      } finally {
        await pool.end();
      }
    },
    /** Runs one statement on the fixture database, for tests that break it on purpose. */
    async execute(statement: string) {
      const pool = createPool(loadDatabaseConfig(await verifiedEnv()), {
        applicationName: "founderos-e2e",
      });
      try {
        await pool.query(statement);
      } finally {
        await pool.end();
      }
    },
    async startWorker() {
      worker = launch(
        "worker",
        root,
        ["apps/worker/dist/cli.js", "start"],
        /^founderos_worker_started$/,
        await verifiedEnv(),
      );
    },
    stopWorker(signal: "SIGTERM" | "SIGKILL") {
      return stop(worker, signal);
    },
    async restartWeb() {
      await stop(webProcess, "SIGTERM");
      await startWeb();
    },
    async dispose() {
      try {
        const results = await Promise.allSettled([
          stop(webProcess, "SIGTERM"),
          stop(worker, "SIGTERM"),
        ]);
        if (results.some((result) => result.status === "rejected"))
          throw new Error("Could not stop a fixture process cleanly.");
      } finally {
        if (attemptedDatabase) await runtime.stop("test");
      }
    },
  };
}

export async function makeFixtureDirectory() {
  return mkdtemp(join(tmpdir(), "founderos-e2e-"));
}

export async function removeFixtureDirectory(directory: string) {
  await rm(directory, { recursive: true, force: true });
}
