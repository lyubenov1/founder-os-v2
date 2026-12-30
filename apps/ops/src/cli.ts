import { parseArgs } from "node:util";
import { DatabaseConfigError, MigrationError } from "@founderos/database";
import {
  localProcessEnv,
  readLocalSettings,
  reportAbandoned,
  requireRuntime,
  RuntimeError,
} from "@founderos/database/runtime";
import { backup, restore, restoreCheck } from "./backup-commands.js";
import type { DatabaseContainer } from "./doctor.js";
import type { Check } from "./report.js";
import { CommandError } from "./commands.js";
import { dev } from "./dev.js";
import { runDoctor } from "./doctor.js";
import { UsageError } from "./env-file.js";
import { formatReport, summarize } from "./report.js";
import { setup } from "./setup.js";
import { WorkspaceError } from "./workspace.js";

const usage = `Usage:
  pnpm local:setup [--workspace <absolute path>]
  pnpm local:dev
  pnpm local:doctor [--json] [--expect-running]
  pnpm local:backup
  pnpm local:restore-check <backup>
  pnpm local:restore <backup> --workspace <new absolute path>`;

async function doctor(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      json: { type: "boolean", default: false },
      "expect-running": { type: "boolean", default: false },
    },
    strict: true,
  });
  let env: NodeJS.ProcessEnv | undefined;
  let envFile = false;
  let workspaceEnv: NodeJS.ProcessEnv | undefined;
  let container: DatabaseContainer | undefined;
  let backupDir: string | undefined;
  let ownership: Check;
  try {
    const settings = await readLocalSettings();
    envFile = settings !== undefined;
    backupDir = (await localProcessEnv()).FOUNDEROS_BACKUP_DIR;
    if (settings?.FOUNDEROS_WORKSPACE_DIR)
      workspaceEnv = {
        FOUNDEROS_WORKSPACE_DIR: settings.FOUNDEROS_WORKSPACE_DIR,
      };
    const runtime = await requireRuntime();
    workspaceEnv = { FOUNDEROS_WORKSPACE_DIR: await runtime.workspacePath() };
    env = await runtime.environment("dev");
    container = await runtime.container("dev");
    reportAbandoned(await runtime.abandoned("dev"));
    ownership = {
      group: "Configuration",
      name: "Runtime ownership",
      status: "ok",
      detail: "Verified this checkout's database on the local daemon.",
    };
  } catch (error) {
    ownership = {
      group: "Configuration",
      name: "Runtime ownership",
      status: "fail",
      detail:
        error instanceof RuntimeError
          ? error.message
          : "Unable to verify local runtime settings.",
    };
  }
  const checks = [
    ownership,
    ...(await runDoctor({
      env,
      container,
      envFile,
      workspaceEnv,
      backupDir,
      expectRunning: values["expect-running"],
    })),
  ];
  const summary = summarize(checks);
  console.log(
    values.json
      ? JSON.stringify({ checkedAt: new Date().toISOString(), summary, checks })
      : `FounderOS doctor\n${formatReport(checks)}`,
  );
  if (summary.fail > 0) process.exitCode = 1;
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (command === "setup") return setup(argv);
  if (command === "doctor") return doctor(argv);
  if (command === "dev") {
    if (argv.length > 0) throw new UsageError(usage);
    return dev();
  }
  if (command === "backup" && argv.length === 0) return backup();
  if (command === "restore-check" && argv.length === 1)
    return restoreCheck(argv[0]!);
  if (command === "restore") {
    const { values, positionals } = parseArgs({
      args: argv,
      options: { workspace: { type: "string" } },
      allowPositionals: true,
      strict: true,
    });
    if (positionals.length === 1 && values.workspace)
      return restore(positionals[0]!, values.workspace);
  }
  throw new UsageError(usage);
}

await main().catch((error: unknown) => {
  // These errors carry messages written for the operator, without secret values.
  const code = (error as { code?: unknown } | null)?.code;
  if (
    error instanceof UsageError ||
    (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS"))
  ) {
    console.error(error instanceof Error ? error.message : usage);
    process.exitCode = 2;
    return;
  }
  if (
    error instanceof RuntimeError ||
    error instanceof CommandError ||
    error instanceof WorkspaceError ||
    error instanceof DatabaseConfigError ||
    error instanceof MigrationError
  ) {
    console.error(`\n${error.message}`);
  } else {
    console.error(
      "\nThe command failed unexpectedly. Run pnpm local:doctor for details.",
    );
  }
  process.exitCode = 1;
});
