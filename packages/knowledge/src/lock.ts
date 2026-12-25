import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { errorCode, KnowledgeError } from "./errors.js";
import { ensureFolder } from "./scope.js";

const WAIT_MS = 10_000;
const queues = new Map<string, Promise<unknown>>();
const held = new AsyncLocalStorage<string>();

/**
 * Runs one writer at a time per workspace: a queue within the process, and an
 * exclusive SQLite transaction across processes. The operating system releases
 * that file lock when a process dies, so a crash cannot leave it held.
 * Editors outside this package do not take it.
 */
export function withWriteLock<T>(root: string, work: () => Promise<T>) {
  // Already held by the caller, for example a read made while writing.
  if (held.getStore() === root) return work();
  const result = (queues.get(root) ?? Promise.resolve()).then(() =>
    locked(root, () => held.run(root, work)),
  );
  queues.set(
    root,
    result.catch(() => undefined),
  );
  return result;
}

async function locked<T>(root: string, work: () => Promise<T>) {
  const folder = await ensureFolder(root, ".founderos");
  // Keeps a repository around the workspace from listing internal files.
  await writeFile(
    join(folder, ".gitignore"),
    ".gitignore\nwrite.lock*\nhistory-index-*\nhistory.git/\n",
    { flag: "wx" },
  ).catch((error: unknown) => {
    if (errorCode(error) !== "EEXIST") throw error;
  });
  const path = join(folder, "write.lock");
  const stats = await lstat(path).catch((error: unknown) => {
    if (errorCode(error) !== "ENOENT") throw error;
  });
  if (stats && (!stats.isFile() || stats.nlink > 1)) {
    throw new KnowledgeError("unsafe_file", "The lock is not a regular file.");
  }
  const database = new DatabaseSync(path, { timeout: 0 });
  try {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      try {
        database.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        // 5 is SQLITE_BUSY.
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        if (Date.now() > deadline) {
          throw new KnowledgeError("busy", "Another writer holds the lock.");
        }
        await sleep(20);
      }
    }
    return await work();
  } finally {
    database.close();
  }
}
