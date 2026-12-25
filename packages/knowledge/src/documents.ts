import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { errorCode, KnowledgeError } from "./errors.js";
import { parseFrontMatter } from "./front-matter.js";
import { withWriteLock } from "./lock.js";
import {
  MAX_FILE_BYTES,
  readResolved,
  type Resolved,
  resolvePath,
  revisionOf,
  tempName,
} from "./paths.js";
import { classifyPath, foldName, type Scope } from "./scope.js";

export { MAX_FILE_BYTES, revisionOf };

export function decodeUtf8(bytes: Uint8Array) {
  try {
    // Keeping a byte order mark makes writing the text back byte-exact.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new KnowledgeError("invalid_utf8", "The file is not valid UTF-8.");
  }
}

export async function readDocument(root: string, scope: Scope, path: string) {
  const file = await resolvePath(root, scope, path);
  const bytes = await readResolved(root, file);
  const content = decodeUtf8(bytes);
  return {
    path: file.path,
    bytes,
    content,
    revision: revisionOf(bytes),
    frontMatter: parseFrontMatter(content),
  };
}

export type Conflict = {
  ok: false;
  reason: "stale" | "exists";
  /** `null` when there is no file. */
  currentRevision: string | null;
};
export type WriteResult =
  { ok: true; path: string; revision: string } | Conflict;

async function currentRevision(root: string, file: Resolved) {
  return file.exists ? revisionOf(await readResolved(root, file)) : null;
}

function conflict(
  expected: string | null,
  current: string | null,
): Conflict | undefined {
  if (expected === current) return undefined;
  return {
    ok: false,
    reason: expected === null ? "exists" : "stale",
    currentRevision: current,
  };
}

async function syncFolder(path: string) {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Points where tests act as an editor that does not take the lock. */
export interface WriteHooks {
  beforeRecheck?: () => Promise<void>;
  beforeReplace?: () => Promise<void>;
}

export async function writeDocument(
  {
    root,
    scope,
    path,
    content,
    expectedRevision,
  }: {
    root: string;
    scope: Scope;
    path: string;
    content: string;
    expectedRevision: string | null;
  },
  hooks: WriteHooks = {},
): Promise<WriteResult> {
  if (/\p{Cs}/u.test(content)) {
    throw new KnowledgeError("invalid_utf8", "The text has a lone surrogate.");
  }
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_FILE_BYTES) {
    throw new KnowledgeError("too_large", "The file is larger than 1 MiB.");
  }
  return withWriteLock(root, async () => {
    const check = async () => {
      const file = await resolvePath(root, scope, path);
      const found = await currentRevision(root, file);
      return { file, stale: conflict(expectedRevision, found) };
    };
    const before = await check();
    if (before.stale) return before.stale;
    const temporary = `${before.file.parent}/${tempName(randomUUID())}`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await hooks.beforeRecheck?.();
      const { file, stale } = await check();
      if (stale) return stale;
      if (file.exists) {
        // An edit keeps the permissions the file had.
        await chmod(temporary, (await lstat(file.full)).mode & 0o777);
      }
      await hooks.beforeReplace?.();
      if (expectedRevision === null) {
        try {
          // Unlike rename, link never replaces a file that appeared meanwhile.
          await link(temporary, file.full);
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
          const now = await resolvePath(root, scope, path);
          return conflict(null, await currentRevision(root, now))!;
        }
      } else {
        await rename(temporary, file.full);
      }
      await unlink(temporary).catch(ignoreMissing);
      await syncFolder(file.parent);
      return { ok: true, path: file.path, revision: revisionOf(bytes) };
    } finally {
      await unlink(temporary).catch(ignoreMissing);
    }
  });
}

function ignoreMissing(error: unknown) {
  if (errorCode(error) !== "ENOENT") throw error;
}

/** A file and the scope it must be in; `null` for unassigned. */
interface Location {
  scope: Scope | null;
  path: string;
}

/**
 * An interrupted move leaves one file under both names. Asking for the same
 * move again removes the old one.
 */
async function finishMove(
  root: string,
  from: Location,
  to: Location,
  expected: string | undefined,
) {
  // Validate both before touching the disk by their literal spelling.
  for (const { scope, path } of [from, to]) {
    try {
      const file = await resolvePath(root, scope, path);
      if (file.path !== path || !file.exists) return undefined;
    } catch (error) {
      if (error instanceof KnowledgeError && error.code === "not_found") {
        return undefined;
      }
      throw error;
    }
  }
  const old = `${root}/${from.path}`;
  const [source, target] = await Promise.all([
    lstat(old),
    lstat(`${root}/${to.path}`),
  ]);
  if (
    source.ino !== target.ino ||
    source.dev !== target.dev ||
    source.nlink !== 2 ||
    source.size > MAX_FILE_BYTES
  ) {
    return undefined;
  }
  // Both names are accounted for, so the single-name rule is met after this.
  const handle = await open(
    old,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let revision: string;
  try {
    revision = revisionOf(await handle.readFile());
  } finally {
    await handle.close();
  }
  if (expected !== undefined && revision !== expected) return undefined;
  await unlink(old);
  await syncFolder(dirname(old));
  return { ok: true as const, path: to.path, revision };
}

/** The scope a path is in, `null` for unassigned. */
function locate(path: string): Location {
  const scope = classifyPath(path);
  return { scope: scope === "unassigned" ? null : scope, path };
}

/** Which of these paths are two names of one file, as an interrupted move leaves. */
export async function interruptedMoves(
  root: string,
  paths: readonly string[],
): Promise<[string, string][]> {
  const files = new Map<string, string[]>();
  for (const path of paths) {
    const stats = await lstat(`${root}/${path}`).catch(() => undefined);
    if (!stats?.isFile() || stats.nlink !== 2) continue;
    const key = `${stats.dev}:${stats.ino}`;
    files.set(key, [...(files.get(key) ?? []), path]);
  }
  return [...files.values()].filter(
    (names): names is [string, string] => names.length === 2,
  );
}

/** Finishes an interrupted move, keeping the name `to`. */
export function finishInterruptedMove(
  root: string,
  from: string,
  to: string,
): Promise<boolean> {
  return withWriteLock(
    root,
    async () =>
      (await finishMove(root, locate(from), locate(to), undefined)) !==
      undefined,
  );
}

/** Moves a file without replacing one. Call while holding the write lock. */
async function moveFile(
  root: string,
  from: Location,
  to: Location,
  expected: string | undefined,
): Promise<WriteResult> {
  if (foldName(from.path) !== foldName(to.path)) {
    const finished = await finishMove(root, from, to, expected);
    if (finished) return finished;
  }
  const source = await resolvePath(root, from.scope, from.path);
  const found = await currentRevision(root, source);
  if (found === null) {
    return { ok: false, reason: "stale", currentRevision: null };
  }
  const stale = conflict(expected ?? found, found);
  if (stale) return stale;
  const target = await resolvePath(root, to.scope, to.path);
  const toName = to.path.slice(to.path.lastIndexOf("/") + 1);
  const full = `${target.parent}/${toName}`;
  const path = `${target.path.slice(0, target.path.lastIndexOf("/") + 1)}${toName}`;
  const taken = async (file: Resolved) => ({
    ok: false as const,
    reason: "exists" as const,
    currentRevision: await currentRevision(root, file),
  });
  if (target.exists && target.path !== source.path) return taken(target);
  if (target.exists) {
    // Only the spelling changes, so there is nothing to replace.
    await rename(source.full, full);
  } else {
    try {
      await link(source.full, full);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      return taken(await resolvePath(root, to.scope, to.path));
    }
    await unlink(source.full);
  }
  await syncFolder(target.parent);
  if (source.parent !== target.parent) await syncFolder(source.parent);
  return { ok: true, path, revision: found };
}

export function renameDocument({
  root,
  scope,
  from,
  to,
  expectedRevision,
}: {
  root: string;
  scope: Scope;
  from: string;
  to: string;
  expectedRevision: string;
}): Promise<WriteResult> {
  return withWriteLock(root, () =>
    moveFile(
      root,
      { scope, path: from },
      { scope, path: to },
      expectedRevision,
    ),
  );
}

/** Moves a file that no scope owns into a scope, under the same rules. */
export function assignDocument({
  root,
  from,
  scope,
  to,
}: {
  root: string;
  from: string;
  scope: Scope;
  to: string;
}): Promise<WriteResult> {
  return withWriteLock(root, () =>
    moveFile(root, { scope: null, path: from }, { scope, path: to }, undefined),
  );
}
