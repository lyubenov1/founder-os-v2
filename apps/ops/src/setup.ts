import { parseArgs } from "node:util";
import {
  assertLocalWorkspace,
  localProcessEnv,
  reportAbandoned,
  requireRuntime,
} from "@founderos/database/runtime";
import { CommandError, migrate, registerWorkspace } from "./commands.js";
import { runDoctor } from "./doctor.js";
import { ensureEnvFile, UsageError } from "./env-file.js";
import { checkPrerequisites } from "./prerequisites.js";
import { formatReport, summarize } from "./report.js";
import {
  displayPath,
  initializeWorkspace,
  resolveWorkspaceDir,
} from "./workspace.js";

const step = (text: string) => console.log(`\n→ ${text}`);

/**
 * Prepares a checkout: checks tools, starts and migrates its database,
 * initializes the workspace and reports health.
 * Every step is safe to rerun. Nothing is deleted or overwritten.
 */
export async function setup(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      workspace: { type: "string" },
    },
    strict: true,
  });

  if (values.workspace === "") {
    throw new UsageError(
      "--workspace needs a folder: an absolute path or one starting with ~/. Leave the option out to use this checkout's default folder.",
    );
  }

  step("Checking tools");
  const tools = await checkPrerequisites();
  console.log(formatReport(tools).trimStart());
  if (summarize(tools).fail > 0) {
    throw new CommandError(
      "Install or start the tools marked FAIL, then rerun.",
    );
  }

  step("Preparing .env");
  if (values.workspace !== undefined) {
    // Refuse an unsafe location before writing it to .env.
    await assertLocalWorkspace(
      resolveWorkspaceDir({ FOUNDEROS_WORKSPACE_DIR: values.workspace }),
    );
  }
  const envCreated = await ensureEnvFile(values.workspace);
  console.log(
    envCreated
      ? "Created .env for local workspace settings."
      : "Kept the existing .env.",
  );
  if (!envCreated && values.workspace !== undefined) {
    console.log(
      "--workspace applies only when .env is created. Edit .env to change it.",
    );
  }
  const runtime = await requireRuntime({ create: true });
  const workspaceDir = resolveWorkspaceDir({
    FOUNDEROS_WORKSPACE_DIR: await runtime.workspace(),
  });

  const env = await runtime.exclusive("dev", async () => {
    step("Starting the database");
    reportAbandoned(await runtime.start("dev"));
    step("Applying migrations");
    const migrations = await migrate(await runtime.connection("dev"));
    console.log(
      migrations.applied.length > 0
        ? `Applied ${migrations.applied.join(", ")}.`
        : `Up to date; ${migrations.previouslyApplied} migrations were already applied.`,
    );

    step("Initializing the workspace");
    const workspace = await initializeWorkspace(workspaceDir);
    console.log(
      `${displayPath(workspace.root)}: ${
        workspace.created.length > 0
          ? `created ${workspace.created.length} entries.`
          : "already initialized."
      }`,
    );

    step("Registering the workspace");
    await registerWorkspace(await runtime.connection("dev"), workspace.root);
    console.log("Registered with its initial project.");
    return runtime.environment("dev");
  });

  step("Checking health");
  const checks = await runDoctor({
    env,
    envFile: true,
    backupDir: (await localProcessEnv()).FOUNDEROS_BACKUP_DIR,
  });
  console.log(formatReport(checks).trimStart());
  if (summarize(checks).fail > 0) {
    throw new CommandError("Setup finished with failures. Fix them and rerun.");
  }

  console.log(`
FounderOS is set up. No provider is needed to start.

  pnpm local:dev     start the web app and worker
  pnpm auth:code     print a sign-in code, in a second terminal
  pnpm local:doctor  check health at any time`);
}
