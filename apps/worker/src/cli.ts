import {
  causeCode,
  createDocumentService,
  createDocumentStore,
  createKnowledgeService,
  createProjectStore,
} from "@founderos/agents";
import {
  readWorkspaceManifest,
  WorkspaceError,
} from "@founderos/core/workspace-location";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { createServer, type Server } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRedactor, ensurePlanAccessToken } from "@founderos/providers";
import { loadCodexProcessConfig } from "./codex/process.js";
import { createWorkerCodexProvider } from "./codex/worker-provider.js";
import {
  createDatabase,
  createPool,
  DatabaseConfigError,
  loadDatabaseConfig,
  type Database,
} from "@founderos/database/connection";
import { workerProviders } from "./fixture-provider.js";
import { createFixtureResearch } from "./fixture-research.js";
import { workerHealth } from "./health.js";
import { createQueueClient } from "./queue.js";
import { createResearchProvider } from "./research/provider.js";
import { startRunSupervisor } from "./runs.js";
import { sandboxPreparer } from "./sandbox.js";

class LocalWorkerBusy extends Error {}
class WorkspaceUnregistered extends Error {}
class CodexConfigInvalid extends Error {}

/**
 * A worker takes run jobs only for a registered workspace. Taking them earlier
 * would use up the jobs of queued runs that registration later verifies.
 */
async function requireRegisteredWorkspace(db: Database) {
  const directory = process.env.FOUNDEROS_WORKSPACE_DIR;
  const manifest = directory
    ? await readWorkspaceManifest(directory).catch((error: unknown) => {
        // A folder without a manifest was never set up.
        if (causeCode(error) === "ENOENT") return null;
        throw error;
      })
    : null;
  const registered =
    manifest &&
    (await createProjectStore(db).getInitialProject(manifest.workspaceId));
  if (!registered) throw new WorkspaceUnregistered();
  return registered.workspaceId;
}

function codexConfig() {
  try {
    return loadCodexProcessConfig(process.env);
  } catch {
    throw new CodexConfigInvalid();
  }
}

/** What writes research documents, by the same rules as the web app. */
function knowledgeFor(db: Database, workspaceId: string, workspaceDir: string) {
  const store = createDocumentStore(db);
  const projects = createProjectStore(db);
  return createKnowledgeService({
    db,
    workspaceId,
    workspaceDir,
    store,
    documents: createDocumentService({
      workspace: { id: workspaceId, dir: workspaceDir },
      store,
      projects: () => projects.listProjects(workspaceId),
    }),
    redact: createRedactor([homedir()]),
  });
}

async function reserveWorker(runtimeId: string, signal: AbortSignal) {
  const key = createHash("sha256")
    .update(`founderos:worker:${runtimeId}`)
    .digest();
  const address =
    process.platform === "linux"
      ? { path: `\0founderos-worker-${key.toString("hex")}` }
      : { host: "127.0.0.1", port: 32_768 + (key.readUInt16BE() % 16_384) };
  const deadline = Date.now() + 12_000;
  while (!signal.aborted) {
    const lease = createServer((connection) => connection.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        lease.once("error", reject);
        lease.listen({ ...address, exclusive: true }, resolve);
      });
      return lease;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      if (Date.now() >= deadline) throw new LocalWorkerBusy();
      await delay(50);
    }
  }
}

async function main() {
  const [command, extra] = process.argv.slice(2);
  if (extra || (command !== "start" && command !== "health")) {
    console.error("Expected start or health.");
    process.exitCode = 2;
    return;
  }

  const config = loadDatabaseConfig();
  const pool = createPool(config, {
    applicationName: "founderos-worker-control",
    max: 2,
    onIdleError: () => console.error("founderos_queue_background_error"),
  });
  const db = createDatabase(pool);
  const shutdown = new AbortController();
  const stop = () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    // A run and the queue get 10 seconds each to stop. A database that never
    // answers must not keep the worker for longer than that.
    setTimeout(() => {
      console.error("founderos_worker_shutdown_timed_out");
      process.exit(1);
    }, 30_000).unref();
  };
  // The dev guard's IPC is a lifetime fence, including SIGKILL of the guard.
  // Listen before connecting to the queue, not only after startup completes.
  if (command === "start" && process.send) {
    process.stdout.on("error", () => {});
    process.stderr.on("error", () => {});
    process.once("disconnect", stop);
    if (!process.connected) stop();
  }
  // Ctrl-C arrives twice, from the terminal and from the launcher. A signal
  // without a listener would end the worker in the middle of its shutdown.
  if (command === "start") {
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }

  let lease: Server | undefined;
  try {
    const runtimeId = process.env.FOUNDEROS_RUNTIME_WEB_ID;
    if (command === "start" && process.send && runtimeId) {
      // A replacement may arrive before the first worker notices launcher EOF.
      // Only the worker, not its launcher, owns the lease through queue drain.
      lease = await reserveWorker(runtimeId, shutdown.signal);
    }
    if (shutdown.signal.aborted) return;
    if (command === "health") {
      const result = await workerHealth(db);
      console.log(JSON.stringify(result));
      if (result.status !== "healthy") process.exitCode = 1;
      return;
    }

    const workspaceId = await requireRegisteredWorkspace(db);
    const codex = codexConfig();
    if (shutdown.signal.aborted) return;
    const boss = createQueueClient(config, "worker");
    try {
      await boss.start({ attempts: 1 });
      if (shutdown.signal.aborted) return;
      // FOUNDEROS_FIXTURE_PROVIDER=1 adds the scripted test provider for end-to-end tests.
      const providers = workerProviders(db);
      if (providers.has("fixture"))
        console.log("founderos_fixture_provider_enabled");
      let research: ReturnType<typeof createResearchProvider> | undefined =
        providers.has("fixture") && !codex
          ? createFixtureResearch()
          : undefined;
      if (codex) {
        const provider = createWorkerCodexProvider(db, codex);
        providers.set("codex-app-server", provider);
        // Search runs on the plan sign-in only, never on an API key.
        const { planDir } = codex;
        if (planDir && codex.billingMode === "plan")
          research = createResearchProvider({
            inner: provider,
            accessToken: () => ensurePlanAccessToken(planDir),
          });
      }
      const workspaceDir = process.env.FOUNDEROS_WORKSPACE_DIR!;
      const knowledge = knowledgeFor(
        db,
        workspaceId,
        // Documents are written only where no part of the path is a link.
        await realpath(workspaceDir),
      );
      const supervisor = await startRunSupervisor({
        db,
        workspaceId,
        workspaceDir,
        saveResearch: () => knowledge.saveResearch(),
        boss,
        providers,
        ...(research ? { research } : {}),
        prepareSandbox: sandboxPreparer({
          env: process.env,
          checkout: fileURLToPath(new URL("../../..", import.meta.url)),
        }),
      });
      console.log("founderos_worker_started");
      try {
        if (!shutdown.signal.aborted) await once(shutdown.signal, "abort");
      } finally {
        await supervisor.stop();
      }
    } finally {
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
  } finally {
    process.off("disconnect", stop);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      await pool.end();
    } finally {
      // Do not keep the worker alive for the lease; keep the lease bound
      // until the worker actually exits, including any draining subprocess.
      lease?.unref();
    }
  }
}

await main().catch((error: unknown) => {
  if (error instanceof LocalWorkerBusy) {
    console.error(
      "The local worker lock is occupied; stop the other worker or retry after it exits.",
    );
  } else if (error instanceof WorkspaceUnregistered) {
    console.error(
      "worker_workspace_unregistered: This workspace is not registered. Run pnpm local:setup or pnpm local:dev, then start the worker.",
    );
  } else if (error instanceof WorkspaceError) {
    // Its message explains the problem and names only paths inside the workspace.
    console.error(`worker_workspace_invalid: ${error.message}`);
  } else if (error instanceof CodexConfigInvalid) {
    console.error(
      "worker_codex_config_invalid: Check the FOUNDEROS_CODEX_* settings and folders.",
    );
  } else if (error instanceof DatabaseConfigError) {
    console.error(
      "worker_database_config_invalid: Check the FounderOS database settings.",
    );
  } else {
    console.error(
      `worker_operation_failed (${causeCode(error)}): Check the local database, run pnpm db:migrate, and check the worker terminal.`,
    );
  }
  process.exitCode = 1;
});
