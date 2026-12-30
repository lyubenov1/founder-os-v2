import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRunStore } from "@founderos/agents";
import {
  createDatabase,
  schema,
  type DatabaseConfig,
} from "@founderos/database";
import {
  absent,
  assertOutsideInstallations,
  copyFiles,
  differences,
  listFiles,
} from "./backup-files.js";
import { tableList, withPool, type DatabaseTarget } from "./backup-database.js";
import { loadProblems, type Content } from "./backup.js";
import { CommandError, migrate } from "./commands.js";

/** A folder that does not exist yet, outside every installation and backup. */
export async function assertNewWorkspace(workspace: string) {
  if (!(await absent(workspace)))
    throw new CommandError(
      "The workspace folder already exists. Name one that does not.",
    );
  const parent = dirname(workspace);
  if (await absent(parent))
    throw new CommandError("The folder above the workspace does not exist.");
  await assertOutsideInstallations(parent);
}

/**
 * Settles what the original left open. Nothing of it may go on in the copy, and
 * nobody stays signed in.
 */
function settle(config: DatabaseConfig) {
  return withPool(config, async (pool) => {
    const db = createDatabase(pool);
    await createRunStore(db).settleRestored();
    await db.delete(schema.ownerSessions);
    await db.delete(schema.ownerSignInGrants);
  });
}

/**
 * Loads a verified backup into an empty database and a new workspace folder,
 * compares and settles it. The caller keeps the app from starting meanwhile.
 */
export async function restoreInto(
  target: DatabaseTarget,
  folder: string,
  content: Content,
  workspace: string,
  signal?: AbortSignal,
) {
  if ((await tableList(target.config)).length > 0)
    throw new CommandError("The new database is not empty.");
  await mkdir(workspace, { mode: 0o700 });
  await copyFiles(join(folder, "workspace"), workspace, content.files, signal);
  const { files } = await listFiles(workspace, signal);
  if (differences(content.files, files).length > 0)
    throw new CommandError("The restored files differ from the backup.");
  const problems = await loadProblems(target, folder, content, signal);
  if (problems.length > 0) throw new CommandError(problems.join(" "));
  await migrate(target.config);
  await settle(target.config);
  signal?.throwIfAborted();
}
