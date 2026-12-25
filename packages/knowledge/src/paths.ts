import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  type FileHandle,
  lstat,
  open,
  opendir,
  realpath,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { isWithin } from "@founderos/core/workspace-location";
import { errorCode, KnowledgeError } from "./errors.js";
import { withWriteLock } from "./lock.js";
import {
  classifyPath,
  foldName,
  parsePath,
  sameScope,
  type Scope,
} from "./scope.js";

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_FOLDER_ENTRIES = 10_000;
export const TEMP_PREFIX = ".founderos-tmp-";
const TEMP_NAME =
  /^\.founderos-tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function revisionOf(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function listFolder(path: string, limit = MAX_FOLDER_ENTRIES) {
  const names: string[] = [];
  for await (const entry of await opendir(path)) {
    if (names.length >= limit) return { names, limitReached: true };
    names.push(entry.name);
  }
  return { names, limitReached: false };
}

/** A folder's names by their folded form. */
async function foldedNames(path: string) {
  const listing = await listFolder(path);
  if (listing.limitReached) {
    throw new KnowledgeError("limit_reached", "A folder is too large.");
  }
  const names = new Map<string, string[]>();
  for (const name of listing.names) {
    const key = foldName(name);
    names.set(key, [...(names.get(key) ?? []), name]);
  }
  return names;
}

type FolderNames = typeof foldedNames;

/** Lists each folder once. Only for one scan: a write needs a fresh listing. */
export function namesForOneScan(): FolderNames {
  const known = new Map<string, ReturnType<FolderNames>>();
  return (path) => {
    let names = known.get(path);
    if (!names) known.set(path, (names = foldedNames(path)));
    return names;
  };
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export interface Resolved {
  /** Workspace-relative path with the spelling found on disk. */
  path: string;
  parent: string;
  full: string;
  exists: boolean;
}

/**
 * The one resolver for every read, write and rename. Each component is matched
 * against the folder listing, so a case or normalization variant resolves to
 * the existing name. Folders that decide the scope must be spelled exactly.
 */
export async function resolvePath(
  root: string,
  /** `null` for a file that no scope owns. */
  scope: Scope | null,
  requested: string,
  names: FolderNames = foldedNames,
): Promise<Resolved> {
  const parts = parsePath(requested);
  const owner = classifyPath(requested);
  const inScope = (found: Scope | "unassigned") =>
    scope
      ? found !== "unassigned" && sameScope(found, scope)
      : found === "unassigned";
  if (!inScope(owner)) {
    throw new KnowledgeError("invalid_path", "The path is outside the scope.");
  }
  const fixed = !scope ? 0 : scope.kind === "owner" ? parts.length : 3;
  const actual: string[] = [];
  let current = root;
  let exists = true;
  for (const [index, part] of parts.entries()) {
    const last = index === parts.length - 1;
    let name = part;
    if (exists) {
      const matches = (await names(current)).get(foldName(part)) ?? [];
      if (
        matches.length > 1 ||
        (index < fixed && matches[0] !== undefined && matches[0] !== part)
      ) {
        throw new KnowledgeError(
          "unsafe_file",
          "Names differ only by case or Unicode normalization.",
        );
      }
      name = matches[0] ?? part;
    }
    const next = join(current, name);
    const stats = exists ? await statIfPresent(next) : undefined;
    if (stats && !(last ? stats.isFile() : stats.isDirectory())) {
      throw new KnowledgeError(
        "unsafe_file",
        "Links and special files are not allowed.",
      );
    }
    if (!stats) {
      if (!last) {
        throw new KnowledgeError("not_found", "The folder does not exist.");
      }
      exists = false;
    }
    actual.push(name);
    if (!last) current = next;
  }
  await assertRealFolder(root, current, actual.slice(0, -1));
  const path = actual.join("/");
  parsePath(path);
  // Another spelling of a scoped file must not pass as unassigned.
  if (!inScope(classifyPath(path))) {
    throw new KnowledgeError("invalid_path", "The path is outside the scope.");
  }
  return { path, parent: current, full: join(root, path), exists };
}

async function assertRealFolder(root: string, folder: string, parts: string[]) {
  const real = await realpath(folder);
  const expected = join(root, ...parts);
  if (!isWithin(root, real) || foldName(real) !== foldName(expected)) {
    throw new KnowledgeError("unsafe_file", "A folder leads elsewhere.");
  }
}

/**
 * A creation interrupted between `link` and `unlink` leaves the file with a
 * second, temporary name. Under the write lock no creation is in progress, so
 * such a name in the same folder is a leftover and is removed. Any other second
 * name is refused.
 */
async function assertSingleName(
  root: string,
  parent: string,
  handle: FileHandle,
) {
  if ((await handle.stat()).nlink === 1) return;
  await withWriteLock(root, async () => {
    const stats = await handle.stat();
    for (const name of (await listFolder(parent)).names) {
      if (!TEMP_NAME.test(name)) continue;
      const other = await statIfPresent(join(parent, name));
      if (other?.ino === stats.ino && other.dev === stats.dev) {
        await unlink(join(parent, name));
      }
    }
  });
  if ((await handle.stat()).nlink > 1) {
    throw new KnowledgeError("unsafe_file", "Hard links are not allowed.");
  }
}

/**
 * The bytes of a resolved file.
 *
 * Race limit: Node has no `openat`, so a process that can write to the
 * workspace can still swap a parent folder between these path-based checks, or
 * change a file between the last revision comparison and the rename that
 * replaces it. The checks narrow those windows; they do not close them.
 */
export async function readResolved(root: string, file: Resolved) {
  let handle;
  try {
    handle = await open(
      file.full,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new KnowledgeError("not_found", "The file does not exist.");
    }
    if (errorCode(error) === "ELOOP" || errorCode(error) === "ENXIO") {
      throw new KnowledgeError("unsafe_file", "Not a regular file.");
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new KnowledgeError("unsafe_file", "Not a regular file.");
    }
    await assertSingleName(root, file.parent, handle);
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(
        buffer,
        size,
        buffer.length - size,
        size,
      );
      size += bytesRead;
      if (bytesRead === 0 || size === buffer.length) break;
    }
    if (size > MAX_FILE_BYTES) {
      throw new KnowledgeError("too_large", "The file is larger than 1 MiB.");
    }
    await assertRealFolder(
      root,
      file.parent,
      file.path.split("/").slice(0, -1),
    );
    const after = await statIfPresent(file.full);
    if (after?.ino !== stats.ino || after.dev !== stats.dev) {
      throw new KnowledgeError("unsafe_file", "The file changed while open.");
    }
    return Buffer.from(buffer.subarray(0, size));
  } finally {
    await handle.close();
  }
}

export function tempName(id: string) {
  return `${TEMP_PREFIX}${id}`;
}
