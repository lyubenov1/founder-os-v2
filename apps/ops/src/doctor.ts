import { readWorkspaceManifest } from "@founderos/core/workspace-location";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  createDocumentStore,
  createProjectStore,
  heldDocument,
} from "@founderos/agents";
import { PROJECT_FOLDERS } from "@founderos/knowledge";
import {
  createDatabase,
  type Database,
  createPool,
  DatabaseConfigError,
  describeDatabase,
  loadDatabaseConfig,
  readMigrationStatus,
  schema,
  type DatabaseConfig,
} from "@founderos/database";
import { codexChatRefusal, providerDeclarations } from "@founderos/providers";
import {
  assertLocalWorkspace,
  RuntimeError,
} from "@founderos/database/runtime";
import {
  localWebConfig,
  probeRuntimeWeb,
  type LocalWebConfig,
} from "@founderos/security";
import { workerHealth } from "@founderos/worker/health";
import { count, gt } from "drizzle-orm";
import { backupStatus } from "./backup.js";
import { expandHome } from "./backup-files.js";
import { checkPrerequisites } from "./prerequisites.js";
import type { Check } from "./report.js";
import {
  inspectWorkspace,
  resolveWorkspaceDir,
  WorkspaceError,
} from "./workspace.js";

export type DoctorOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceEnv?: NodeJS.ProcessEnv;
  /** Whether a `.env` file was loaded. */
  readonly envFile: boolean;
  /** Treat a stopped web or worker as a failure, for smoke checks. */
  readonly expectRunning?: boolean;
  /** For advice about the database's logs. */
  readonly container?: DatabaseContainer;
  /** The configured folder for backups. */
  readonly backupDir?: string;
  readonly fetch?: typeof fetch;
  /** The tool checks, which start real programs. */
  readonly prerequisites?: typeof checkPrerequisites;
};

/** The verified database container and the Docker endpoint that has it. */
export type DatabaseContainer = { readonly id: string; readonly host: string };

/** The launcher drops these settings from .env and the shell. */
const suppliedByLauncher =
  "Editing .env has no effect: these settings come from this checkout's runtime receipt. Use the pnpm commands in the checkout's root folder, which supply them.";

const shellWord = (value: string) =>
  /^[\w./:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Describes a database failure without the driver's message, which can echo
 * connection details. Only the error class or SQLSTATE is reported.
 */
export function describeDatabaseError(
  error: unknown,
  container?: DatabaseContainer,
) {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "";
  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EHOSTUNREACH"
  )
    return {
      detail: "is not reachable.",
      action: "Start it with pnpm db:up, then rerun.",
    };
  if (code === "ETIMEDOUT" || /timeout/i.test(message))
    return {
      detail: "did not answer in time.",
      action: "Check Docker and the database container with pnpm db:up.",
    };
  if (code === "28P01" || code === "28000")
    return {
      detail: "rejected the configured user or password.",
      action:
        "Check that the owned database volume matches the local runtime receipt.",
    };
  if (code === "3D000")
    return {
      detail: "has no database with the configured name.",
      action:
        "Starting it again does not create one. Restore your own backup, or use a separate checkout with its own database.",
    };
  return {
    detail:
      typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
        ? `failed with SQLSTATE ${code}.`
        : "could not be checked.",
    action: container
      ? `Check the database container's logs with docker --host ${shellWord(container.host)} logs ${container.id}`
      : "Run pnpm db:up to verify this checkout's database, then rerun.",
  };
}

function checkConfiguration(
  env: NodeJS.ProcessEnv | undefined,
  envFile: boolean,
) {
  const group = "Configuration";
  const checks: Check[] = [];
  checks.push(
    envFile
      ? { group, name: ".env", status: "ok", detail: "Loaded." }
      : {
          group,
          name: ".env",
          status: "warn",
          detail: "Not found; no workspace override is configured.",
          action: "Run pnpm local:setup to initialize the workspace.",
        },
  );

  if (!env) return { checks, database: undefined, web: undefined };

  let database: DatabaseConfig | undefined;
  try {
    database = loadDatabaseConfig(env);
  } catch (error) {
    checks.push({
      group,
      name: "Database settings",
      status: "fail",
      // DatabaseConfigError names invalid settings without their values.
      detail:
        error instanceof DatabaseConfigError
          ? error.message
          : "Could not be read.",
      action: suppliedByLauncher,
    });
  }

  let web: LocalWebConfig | undefined;
  try {
    web = localWebConfig(env);
  } catch (error) {
    checks.push({
      group,
      name: "Web settings",
      status: "fail",
      detail: error instanceof Error ? error.message : "Could not be read.",
      action: suppliedByLauncher,
    });
  }

  return { checks, database, web };
}

async function checkDatabase(
  config: DatabaseConfig,
  expectRunning: boolean,
  container: DatabaseContainer | undefined,
  workspaceEnv: NodeJS.ProcessEnv | undefined,
): Promise<Check[]> {
  const group = "Database";
  const target = describeDatabase(config);
  const pool = createPool(config, {
    applicationName: "founderos-doctor",
    max: 2,
    onIdleError: () => undefined,
  });
  const checks: Check[] = [];
  const skipped = (name: string, reason: string): Check => ({
    group: name,
    name,
    status: "info",
    detail: `Not checked: ${reason}`,
  });
  try {
    let version: string;
    try {
      const { rows } = await pool.query<{ version: string }>(
        "SELECT current_setting('server_version') AS version",
      );
      version = rows[0]?.version ?? "unknown";
    } catch (error) {
      const { detail, action } = describeDatabaseError(error, container);
      return [
        {
          group,
          name: "Connection",
          status: "fail",
          detail: `${target} ${detail}`,
          action,
        },
        skipped("Worker", "the database is unavailable."),
      ];
    }
    checks.push({
      group,
      name: "Connection",
      status: "ok",
      detail: `PostgreSQL ${version} at ${target}`,
    });

    const { rows: vector } = await pool.query<{ extversion: string }>(
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
    );
    const migrations = await readMigrationStatus(pool);
    checks.push(
      migrations.status === "current"
        ? {
            group,
            name: "Schema",
            status: "ok",
            detail: `Up to date; ${migrations.applied} migrations applied.`,
          }
        : migrations.status === "pending"
          ? {
              group,
              name: "Schema",
              status: "fail",
              detail: `${migrations.pending.length} pending: ${migrations.pending.join(", ")}.`,
              action: "Run pnpm db:migrate.",
            }
          : {
              group,
              name: "Schema",
              status: "fail",
              detail: migrations.reason,
              action:
                "Use a branch that matches this database, or a separate checkout with its own database.",
            },
    );
    checks.push(
      vector[0]
        ? {
            group,
            name: "pgvector",
            status: "ok",
            detail: `Extension ${vector[0].extversion} enabled.`,
          }
        : {
            group,
            name: "pgvector",
            status: "fail",
            detail: "Extension not enabled.",
            action: "Run pnpm db:migrate.",
          },
    );
    if (migrations.status !== "current") {
      checks.push(
        skipped("Owner sign-in", "the schema is not up to date."),
        skipped("Worker", "the schema is not up to date."),
      );
      return checks;
    }

    const db = createDatabase(pool);
    const [owners] = await db.select({ total: count() }).from(schema.owners);
    const [sessions] = await db
      .select({ total: count() })
      .from(schema.ownerSessions)
      .where(gt(schema.ownerSessions.expiresAt, new Date()));
    const active = sessions?.total ?? 0;
    checks.push(
      owners?.total
        ? {
            group: "Owner sign-in",
            name: "Owner",
            status: "ok",
            detail: `Set up; ${active} unexpired ${active === 1 ? "session" : "sessions"}.`,
          }
        : {
            group: "Owner sign-in",
            name: "Owner",
            status: "info",
            detail: "Not set up yet.",
            action:
              "Open the web app and sign in with a code from pnpm auth:code.",
          },
    );

    if (workspaceEnv) checks.push(...(await checkScope(db, workspaceEnv)));

    try {
      const health = await workerHealth(db);
      const heartbeat = health.heartbeatAt
        ? ` Last heartbeat ${health.heartbeatAt.toISOString()}.`
        : "";
      const labels = {
        healthy: "Running.",
        starting: "Starting; the queue is not registered yet.",
        stopped: "Stopped.",
        stale: "Heartbeat stale; the worker may have exited abruptly.",
        missing: "No heartbeat yet.",
      };
      checks.push({
        group: "Worker",
        name: "Heartbeat",
        status:
          health.status === "healthy"
            ? "ok"
            : health.status !== "starting" && expectRunning
              ? "fail"
              : "warn",
        detail: labels[health.status] + heartbeat,
        ...(health.action ? { action: health.action } : {}),
      });
    } catch {
      checks.push({
        group: "Worker",
        name: "Heartbeat",
        status: "fail",
        detail: "The worker registry could not be read.",
        action: "Check the worker terminal, then rerun.",
      });
    }
    return checks;
  } catch (error) {
    const { detail, action } = describeDatabaseError(error, container);
    checks.push({
      group,
      name: "Query",
      status: "fail",
      detail: `${target} ${detail}`,
      action,
    });
    return checks;
  } finally {
    await pool.end();
  }
}

/** Whether this workspace is registered, and the state of its documents. */
async function checkScope(
  db: Database,
  env: NodeJS.ProcessEnv,
): Promise<Check[]> {
  const base = { group: "Workspace", name: "Registration" } as const;
  const action = "Stop web and worker, then run pnpm local:setup.";
  let workspaceId: string;
  try {
    const path = await assertLocalWorkspace(resolveWorkspaceDir(env));
    ({ workspaceId } = await readWorkspaceManifest(path));
  } catch {
    // The folder check reports why.
    return [
      { ...base, status: "info", detail: "Not checked: no readable manifest." },
    ];
  }
  const projects = createProjectStore(db);
  const registered = await projects.getInitialProject(workspaceId);
  return [
    registered
      ? { ...base, status: "ok", detail: "This workspace is registered." }
      : {
          ...base,
          status: "warn",
          detail: "This workspace is not registered; chat is unavailable.",
          action,
        },
    ...(await checkDocuments(db, resolveWorkspaceDir(env), workspaceId)),
  ];
}

/** Project folders that are missing and document problems. Reads only. */
async function checkDocuments(
  db: Database,
  dir: string,
  workspaceId: string,
): Promise<Check[]> {
  const missing: string[] = [];
  for (const project of await createProjectStore(db).listProjects(
    workspaceId,
  )) {
    for (const folder of PROJECT_FOLDERS) {
      const path = `projects/${project.id}/${folder}`;
      const found = await lstat(join(dir, path)).catch(() => undefined);
      if (!found?.isDirectory()) missing.push(path);
    }
  }
  const problems = (
    await createDocumentStore(db).listProblems(workspaceId)
  ).filter((problem) => !heldDocument(problem)).length;
  return [
    missing.length > 0
      ? {
          group: "Workspace",
          name: "Project folders",
          status: "warn",
          detail: `Missing ${missing.join(", ")}.`,
          action: "Run pnpm local:setup.",
        }
      : {
          group: "Workspace",
          name: "Project folders",
          status: "ok",
          detail: "Present.",
        },
    {
      group: "Workspace",
      name: "Documents",
      status: problems > 0 ? "warn" : "ok",
      detail: `${problems} open ${problems === 1 ? "problem" : "problems"} from the last scan.`,
      ...(problems > 0 ? { action: "Review them on the Documents page." } : {}),
    },
  ];
}

/** Confirms that the assigned port serves this checkout, not another instance. */
export async function checkWeb(
  web: LocalWebConfig,
  expectRunning: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<Check> {
  const base = { group: "Web", name: "Server" } as const;
  switch (await probeRuntimeWeb(web, fetchImpl)) {
    case "owned":
      return {
        ...base,
        status: "ok",
        detail: `This checkout is responding at ${web.origin}.`,
      };
    case "unavailable":
      return {
        ...base,
        status: expectRunning ? "fail" : "warn",
        detail: "This checkout's web app is not responding.",
        action: "Start it with pnpm local:dev or pnpm web:dev.",
      };
    case "other":
      return {
        ...base,
        status: "fail",
        detail:
          "The assigned web port answered but did not identify this checkout.",
        action:
          "Check the web terminal and the process using the assigned port.",
      };
  }
}

async function checkWorkspace(env: NodeJS.ProcessEnv): Promise<Check> {
  const base = { group: "Workspace", name: "Folder" } as const;
  try {
    const path = await assertLocalWorkspace(resolveWorkspaceDir(env));
    return { ...base, ...(await inspectWorkspace(path)) };
  } catch (error) {
    return {
      ...base,
      status: "fail",
      detail:
        error instanceof WorkspaceError || error instanceof RuntimeError
          ? error.message
          : "The workspace could not be inspected.",
      action:
        "To choose the folder, set FOUNDEROS_WORKSPACE_DIR in .env, then run pnpm local:setup.",
    };
  }
}

async function checkBackups(
  root: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<Check> {
  const manifest = await Promise.resolve()
    .then(() => readWorkspaceManifest(resolveWorkspaceDir(env)))
    .catch(() => undefined);
  return backupStatus(root && expandHome(root), manifest?.workspaceId);
}

/** Facts that need no runtime check. */
export function staticChecks(): Check[] {
  return [
    {
      group: "Embeddings",
      name: "Local model",
      status: "info",
      detail: "Optional and not checked here. The Search page shows its state.",
    },
    ...providerDeclarations.map((declaration): Check => ({
      group: "Providers",
      name: declaration.displayName,
      status: "info",
      detail:
        "reason" in declaration.availability
          ? declaration.availability.reason
          : ["Optional. Its settings are not checked here.", codexChatRefusal()]
              .filter(Boolean)
              .join(" "),
    })),
    {
      group: "Providers",
      name: "Credentials",
      status: "info",
      detail: "Not read here. FounderOS runs without a provider.",
    },
  ];
}

/** Read-only health report. Nothing is created, migrated or started. */
export async function runDoctor(options: DoctorOptions): Promise<Check[]> {
  const env = options.env;
  const expectRunning = options.expectRunning ?? false;
  const runtime = await (options.prerequisites ?? checkPrerequisites)();
  const configuration = checkConfiguration(env, options.envFile);
  const workspaceEnv = options.workspaceEnv ?? env;
  const [database, web, workspace, backups] = await Promise.all([
    configuration.database
      ? checkDatabase(
          configuration.database,
          expectRunning,
          options.container,
          workspaceEnv,
        )
      : Promise.resolve<Check[]>([]),
    configuration.web
      ? checkWeb(configuration.web, expectRunning, options.fetch)
      : Promise.resolve(undefined),
    workspaceEnv ? checkWorkspace(workspaceEnv) : Promise.resolve(undefined),
    workspaceEnv
      ? checkBackups(options.backupDir, workspaceEnv)
      : Promise.resolve(undefined),
  ]);
  return [
    ...runtime,
    ...configuration.checks,
    ...database,
    ...(web ? [web] : []),
    ...(workspace ? [workspace] : []),
    ...(backups ? [backups] : []),
    ...staticChecks(),
  ];
}
