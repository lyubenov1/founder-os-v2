import { join, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import {
  localProcessEnv,
  reportAbandoned,
  requireRuntime,
} from "@founderos/database/runtime";
import { backupRoot, expandHome } from "./backup-files.js";
import { checkBackup, checkoutCommit, createBackup } from "./backup.js";
import { CommandError } from "./commands.js";
import { displayPath } from "./workspace.js";

/** Ctrl-C stops at the next safe point, so that the cleanup still runs. */
export async function interruptible<T>(
  work: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    return await work(controller.signal);
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof CommandError))
      throw new CommandError("Interrupted. Nothing was recorded as proven.");
    throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

/** A path, or the name of a folder in the configured backup folder. */
async function backupFolder(argument: string) {
  const given = expandHome(argument);
  const root = expandHome((await localProcessEnv()).FOUNDEROS_BACKUP_DIR ?? "");
  const path =
    given.includes("/") || !root ? resolve(given) : join(root, given);
  return realpath(path).catch(() => {
    throw new CommandError("There is no such backup folder.");
  });
}

export async function backup() {
  const env = await localProcessEnv();
  const root = await backupRoot(env.FOUNDEROS_BACKUP_DIR);
  const { commit, modified } = await checkoutCommit();
  const runtime = await requireRuntime();
  const { folder, tables, files } = await interruptible((signal) =>
    runtime.exclusive("dev", async (lock) =>
      createBackup(
        {
          config: await runtime.connection("dev"),
          container: await runtime.container("dev"),
          lock,
          workspace: await runtime.workspace(),
          webPort: runtime.webPort,
          commit,
          settings: Object.keys(env)
            .filter((name) => name.startsWith("FOUNDEROS_") && env[name])
            .sort(),
        },
        root,
        signal,
      ),
    ),
  );
  const count = files.filter(([, entry]) =>
    /^[0-9a-f]{64}$/.test(entry),
  ).length;
  console.log(`Copied, not proven: ${displayPath(folder)}
${tables} tables, ${count} files, commit ${commit}.${modified ? "\nWarning: tracked files of this checkout differ from that commit; those changes are not in the backup." : ""}

Not in it: the database password, runtime receipts, provider sign-ins, the values of settings, and sandboxes/ (files that providers worked on).
It holds your chats and documents in clear. Other software, such as Time Machine or a sync tool, may copy the folder; not every synced folder can be recognized.${process.platform === "darwin" ? "" : "\nWhether the disk is encrypted was not checked on this system."}

Prove it now: pnpm local:restore-check ${folder.slice(root.length + 1)}`);
}

export async function restoreCheck(argument: string) {
  const folder = await backupFolder(argument);
  const { tables, notes } = await interruptible((signal) =>
    checkBackup(
      async (work) => {
        const runtime = await requireRuntime({ create: true });
        return runtime.exclusive("test", async (lock) => {
          // A running test database belongs to someone's tests and stays.
          const running = await runtime.connection("test").then(
            () => true,
            () => false,
          );
          try {
            reportAbandoned(await runtime.start("test"));
            return await work({
              config: await runtime.connection("test"),
              container: await runtime.container("test"),
              lock,
            });
          } finally {
            if (!running) reportAbandoned(await runtime.stop("test", lock));
          }
        });
      },
      folder,
      signal,
    ),
  );
  console.log(
    `Proven: all ${tables} tables and every file match. ${displayPath(folder)}`,
  );
  for (const note of notes)
    console.log(`Note, also possible in a healthy installation: ${note}`);
}
