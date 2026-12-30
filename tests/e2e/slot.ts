import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createDatabase,
  createPool,
  type DatabaseConfig,
} from "@founderos/database/connection";
import { runMigrations } from "@founderos/database";
import { freeLoopbackPort } from "@founderos/database/runtime";
import {
  createTestDatabase,
  type TestDatabase,
} from "@founderos/database/testing";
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
  /** The system error code it printed last, such as EADDRINUSE. */
  errorCode?: string;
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
  const workspace = join(directory, "workspace");
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    TMPDIR: directory,
    NEXT_TELEMETRY_DISABLED: "1",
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
  async function chooseAddress() {
    const FOUNDEROS_WEB_PORT = String(await freeLoopbackPort());
    return localWebConfig({ FOUNDEROS_WEB_PORT });
  }
  let address = await chooseAddress();
  let webProcess: Running | undefined;
  let worker: Running | undefined;
  let database: TestDatabase | undefined;

  function databaseConfig(): DatabaseConfig {
    if (!database) throw new Error("The fixture database is not ready.");
    return database.config;
  }

  function launch(
    name: "web" | "worker",
    cwd: string,
    args: string[],
    readyLine: RegExp,
  ) {
    const config = databaseConfig();
    log(`${name}: starting`);
    const child = spawn(process.execPath, args, {
      cwd,
      env: {
        ...env,
        FOUNDEROS_WEB_PORT: address.port,
        FOUNDEROS_DB_HOST: config.host,
        FOUNDEROS_DB_PORT: String(config.port),
        FOUNDEROS_DB_NAME: config.database,
        FOUNDEROS_DB_USER: config.user,
        FOUNDEROS_DB_PASSWORD: config.password,
      },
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
          // Child output can include URLs, settings or user data. Log only the
          // stream, and the code of a system error.
          const code = line
            .match(/\bE[A-Z0-9]+\b/g)
            ?.find((word) => word in constants.errno);
          if (code) running.errorCode = code;
          log(`${name}: ${channel} message${code ? ` (${code})` : ""}`);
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
        // As the launcher does; it matters for the callback of a plan sign-in.
        ...(options.planDir
          ? [
              `--import=${pathToFileURL(join(web, "src/next-request-guard.ts")).href}`,
            ]
          : []),
        next.resolve("next/dist/bin/next"),
        "start",
        web,
        "--hostname",
        "127.0.0.1",
        "--port",
        address.port,
      ],
      /Ready in /,
    );
    for (let attempt = 0; attempt < 100; attempt++) {
      if (webProcess.ended)
        throw new Error(
          `Fixture web process exited during startup (${webProcess.errorCode ?? "no error code"}).`,
        );
      if (webProcess.ready) return;
      await delay(100);
    }
    throw new Error("Fixture web process did not become ready.");
  }

  return {
    get origin() {
      return address.origin;
    },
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
      database = await createTestDatabase(process.env.FOUNDEROS_E2E_RUNTIME);
      log("database: ready");
      try {
        const pool = createPool(database.config, {
          applicationName: "founderos-e2e",
          max: 1,
        });
        try {
          await runMigrations(pool);
        } finally {
          await pool.end();
        }
        log("database: migrations applied");
        await registerWorkspace(database.config, workspace);
      } catch {
        throw new Error("Fixture database migration failed.");
      }
      try {
        await startWeb();
      } catch (error) {
        // Another process can take the port before the web server has it. No
        // page is open yet, so another port is as good.
        if (!webProcess?.ended || webProcess.errorCode !== "EADDRINUSE")
          throw error;
        address = await chooseAddress();
        await startWeb();
      }
    },
    workspaceLocation: () => realpath(workspace),
    async issueOwnerCode() {
      const pool = createPool(databaseConfig(), {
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
      const pool = createPool(databaseConfig(), {
        applicationName: "founderos-e2e",
      });
      try {
        await pool.query(statement);
      } finally {
        await pool.end();
      }
    },
    startWorker() {
      worker = launch(
        "worker",
        root,
        ["apps/worker/dist/cli.js", "start"],
        /^founderos_worker_started$/,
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
        await database?.drop();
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
