import { spawn } from "node:child_process";
import { join } from "node:path";
import type { Server } from "node:net";
import {
  checkoutRoot,
  cleanLocalEnv,
  localProcessEnv,
  openRuntime,
  reportAbandoned,
  requireRuntime,
  RuntimeError,
  spawnLocked,
} from "../packages/database/src/runtime.ts";

const [command, ...args] = process.argv.slice(2);

async function run(
  executable: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
  directory = ".",
  lock?: Server,
) {
  const childArgs = [...argv, ...args];
  const options = {
    cwd: join(checkoutRoot, directory),
    env: { ...cleanLocalEnv(), ...env },
  };
  // Long-running app entrypoints stop on IPC EOF even if this launcher is
  // killed. Keep database and test operation descriptors on their own path.
  const fenced =
    command === "web:dev" ||
    command === "web:start" ||
    command === "worker:start";
  const child = fenced
    ? spawn(executable, childArgs, {
        ...options,
        stdio: ["inherit", "inherit", "inherit", "ipc"],
      })
    : spawnLocked(lock, executable, childArgs, {
        ...options,
        stdio: ["inherit", "inherit", "inherit"],
      });
  const interrupt = () => child.kill("SIGINT");
  const terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        resolve(code ?? (signal === "SIGINT" ? 130 : 1)),
      );
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

/** A verified environment, with the warning every command that uses one owes. */
async function verified(
  runtime: Awaited<ReturnType<typeof requireRuntime>>,
  kind: "dev" | "test",
) {
  const env = await runtime.environment(kind);
  reportAbandoned(await runtime.abandoned(kind));
  return env;
}

const workerCommands = {
  "worker:start": "start",
  "worker:health": "health",
} as const;

async function main() {
  switch (command) {
    case "db:up":
    case "db:test:up": {
      if (args.length)
        throw new RuntimeError(
          "Database start does not accept Compose overrides.",
        );
      const kind = command === "db:up" ? "dev" : "test";
      const runtime = await requireRuntime({ create: true });
      await runtime.exclusive(kind, async () => {
        reportAbandoned(await runtime.start(kind));
        const { host, port } = await runtime.connection(kind);
        console.log(`Owned ${kind} database ready at ${host}:${port}.`);
      });
      return;
    }
    case "db:down":
    case "db:test:down": {
      if (args.length)
        throw new RuntimeError(
          "Database stop does not accept Compose overrides.",
        );
      const runtime = await openRuntime();
      reportAbandoned(
        await runtime?.stop(command === "db:down" ? "dev" : "test"),
      );
      return;
    }
    case "db:migrate": {
      if (args.length && (args.length !== 1 || args[0] !== "--test"))
        throw new RuntimeError("Usage: pnpm db:migrate [--test]");
      const kind = args[0] === "--test" ? "test" : "dev";
      const runtime = await requireRuntime();
      return runtime.exclusive(kind, async (lock) =>
        run(
          process.execPath,
          ["packages/database/dist/cli/migrate.js"],
          await verified(runtime, kind),
          ".",
          lock,
        ),
      );
    }
    case "test:integration": {
      const runtime = await requireRuntime();
      return runtime.exclusive("test", async (lock) =>
        run(
          "vitest",
          ["run", "--project", "integration"],
          await verified(runtime, "test"),
          ".",
          lock,
        ),
      );
    }
    case "web:dev":
    case "web:start":
    case "auth:code": {
      // Starting a database here would make a second, empty installation, whose
      // code the open page refuses.
      if (
        command === "auth:code" &&
        !(await (await openRuntime())?.recorded("dev"))
      )
        throw new RuntimeError(
          "This folder has no running installation. Run pnpm auth:code in the folder of the app that is open.",
        );
      const env = await verified(await requireRuntime(), "dev");
      return run(
        process.execPath,
        command === "auth:code"
          ? ["src/auth-code.ts"]
          : ["src/serve.ts", command.slice(4)],
        { ...(await localProcessEnv()), ...env },
        "apps/web",
      );
    }
    default: {
      if (!command || !Object.hasOwn(workerCommands, command))
        throw new RuntimeError("Unknown local runtime command.");
      const env = await verified(await requireRuntime(), "dev");
      return run(
        process.execPath,
        [
          "apps/worker/dist/cli.js",
          workerCommands[command as keyof typeof workerCommands],
        ],
        { ...(await localProcessEnv()), ...env },
      );
    }
  }
}

await main().catch((error: unknown) => {
  console.error(
    error instanceof RuntimeError
      ? error.message
      : "Unable to read or run the local runtime safely.",
  );
  process.exitCode = 1;
});
