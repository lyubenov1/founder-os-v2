import { join, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import {
  assertLocalWorkspace,
  localProcessEnv,
  readLocalSettings,
  reportAbandoned,
  requireRuntime,
} from "@founderos/database/runtime";
import {
  absent,
  assertNoSignIns,
  backupRoot,
  expandHome,
} from "./backup-files.js";
import {
  checkBackup,
  checkoutCommit,
  createBackup,
  fileProblems,
  readContent,
  reasonOf,
} from "./backup.js";
import { CommandError } from "./commands.js";
import { ensureEnvFile, quoteEnvValue, repoRoot } from "./env-file.js";
import { assertNewWorkspace, restoreInto } from "./restore.js";
import { displayPath, resolveWorkspaceDir } from "./workspace.js";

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
  const workspace = await runtime.workspace();
  // Each by itself: the shell's value hides the one that the app may use.
  await assertNoSignIns(workspace, await readLocalSettings(), process.env);
  const { folder, tables, files } = await interruptible((signal) =>
    runtime.exclusive("dev", async (lock) =>
      createBackup(
        {
          config: await runtime.connection("dev"),
          container: await runtime.container("dev"),
          lock,
          workspace,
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

Left out: the database password, the runtime receipts, this checkout's .env, and sandboxes/ beside the workspace (files that providers worked on). The provider folders set for FounderOS in .env or this shell are outside the workspace (checked).
The whole workspace is copied as it is. It is not searched for passwords, keys or old sign-in folders.
The database copy holds hashes of your sessions and of an open sign-in code, and some settings that the app recorded, such as the workspace path.
Your chats and documents are in it in clear. Other software, such as Time Machine or a sync tool, may copy the folder; not every synced folder can be recognized.${process.platform === "darwin" ? "" : "\nWhether the disk is encrypted was not checked on this system."}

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

export async function restore(argument: string, workspaceArgument: string) {
  const folder = await backupFolder(argument);
  const workspace = resolveWorkspaceDir({
    FOUNDEROS_WORKSPACE_DIR: workspaceArgument,
  });
  // Refuses, before anything is made, a path that .env cannot hold.
  quoteEnvValue(workspace);
  await assertLocalWorkspace(workspace);
  await assertNewWorkspace(workspace);
  const used = "This is not a new checkout. Restore into a new one.";
  if (!(await absent(join(repoRoot, ".env")))) throw new CommandError(used);
  const content = await readContent(folder);
  const { commit, modified } = await checkoutCommit();
  if (commit !== content.commit || modified)
    throw new CommandError(
      `Check out commit ${content.commit}, which the backup was made on, without changes. Update after the restore.`,
    );
  console.log("Checking the backup's files");
  await interruptible(async (signal) => {
    const problems = await fileProblems(folder, content, signal);
    if (problems.length > 0) throw new CommandError(problems.join(" "));
    const runtime = await requireRuntime({ create: true });
    await runtime.exclusive("dev", async (lock) => {
      if (await runtime.recorded("dev")) throw new CommandError(used);
      await runtime.markRestoring();
      try {
        console.log("Starting a new database");
        reportAbandoned(await runtime.start("dev"));
        console.log("Loading and comparing the copy");
        const target = {
          config: await runtime.connection("dev"),
          container: await runtime.container("dev"),
          lock,
        };
        await restoreInto(target, folder, content, workspace, signal);
        if (!(await ensureEnvFile(workspace)))
          throw new CommandError("A .env file appeared meanwhile.");
        await runtime.unmarkRestoring();
      } catch (error) {
        const begun = await runtime.recorded("dev").catch(() => true);
        if (!begun) await runtime.unmarkRestoring();
        throw new CommandError(
          `NOT RESTORED: ${reasonOf(error)} ${begun ? "Do not use this checkout. The backup is unchanged: restore it into another new checkout and a new workspace folder." : "Nothing was made yet; run the command again."}`,
        );
      }
    });
  });
  const { settings } = content;
  console.log(`Restored: every table and file matched the backup.
Runs that had not ended were cancelled or marked as interrupted, open approvals were revoked, and you are signed out. The next turn of each chat starts a new provider session.
${settings.length > 0 ? `Settings that were in use: ${settings.join(", ")}. Set them again in .env if you need them. Give every folder a new path, except the one for backups.\n` : ""}Sign in to providers again. Then run pnpm local:setup, and pnpm local:dev to start.`);
}
