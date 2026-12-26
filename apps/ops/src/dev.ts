import { join } from "node:path";
import {
  localProcessEnv,
  reportAbandoned,
  requireRuntime,
} from "@founderos/database/runtime";
import { CommandError, migrate, registerWorkspace } from "./commands.js";
import { runServices, type Service } from "./dev-services.js";
import { repoRoot } from "./env-file.js";
import { inspectWorkspace, resolveWorkspaceDir } from "./workspace.js";

const services: Service[] = [
  {
    name: "web",
    cwd: join(repoRoot, "apps/web"),
    args: ["src/serve.ts", "dev"],
  },
  {
    name: "worker",
    cwd: join(repoRoot, "apps/worker"),
    args: ["dist/cli.js", "start"],
  },
];

/**
 * Starts the checkout's database, migrates it only if it is empty (an upgrade
 * is left to `pnpm local:setup`), then runs the web app
 * and worker together with prefixed output. Ctrl-C stops both gracefully; a
 * second Ctrl-C stops them at once. Run `pnpm web:dev` and `pnpm worker:start`
 * in separate terminals to restart either one on its own.
 */
export async function dev() {
  const runtime = await requireRuntime({ create: true });
  const workspaceDir = resolveWorkspaceDir({
    FOUNDEROS_WORKSPACE_DIR: await runtime.workspace(),
  });
  const workspace = await inspectWorkspace(workspaceDir);
  if (workspace.status === "fail") {
    throw new CommandError(`${workspace.detail} ${workspace.action ?? ""}`);
  }

  console.log("[dev] Starting the database");
  const migrations = await runtime.exclusive("dev", async () => {
    reportAbandoned(await runtime.start("dev"));
    const applied = await migrate(await runtime.connection("dev"), {
      upgrade: false,
    });
    await registerWorkspace(await runtime.connection("dev"), workspaceDir);
    return applied;
  });
  if (migrations.applied.length > 0) {
    console.log(`[dev] Applied ${migrations.applied.join(", ")}`);
  }

  const env = {
    ...(await localProcessEnv()),
    ...(await runtime.environment("dev")),
  };
  if (!(await runServices(services, repoRoot, env))) process.exitCode = 1;
}
