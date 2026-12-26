import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { decodeUtf8 } from "./documents.js";
import { errorCode, KnowledgeError } from "./errors.js";
import { withWriteLock } from "./lock.js";
import { MAX_FILE_BYTES, resolvePath, revisionOf } from "./paths.js";
import {
  assertSpelling,
  classifyPath,
  ensureFolder,
  sameScope,
  type Scope,
} from "./scope.js";

const REF = "refs/heads/history";

export interface HistoryRecord {
  commit: string;
  recordedAt: string;
  message: string;
  path: string;
  revision: string;
  blob: string;
  /** The caller's own identity for the document. */
  documentKey?: string;
}

function gitDirOf(root: string) {
  return join(root, ".founderos", "history.git");
}

const CONFIG =
  "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n";

/** Refuses links in a folder, and with `deep` in all folders below it. */
async function refuseLinks(folder: string, deep = false) {
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new KnowledgeError(
        "unsafe_file",
        "The history must not contain links.",
      );
    }
    if (deep && entry.isDirectory()) {
      await refuseLinks(join(folder, entry.name), true);
    }
  }
}

/**
 * Git writes through linked folders and reads objects from other repositories.
 * The object files are not listed, so the cost does not grow with the history:
 * Git checks their content by name and never writes into an existing one.
 */
async function assertSelfContained(dir: string) {
  const objects = join(dir, "objects");
  await refuseLinks(dir);
  await refuseLinks(objects);
  await refuseLinks(join(objects, "info"));
  await refuseLinks(join(dir, "refs"), true);
  // Git appends to a log that exists, even with logging off.
  await refuseLinks(join(dir, "logs"), true);
  const alternates = await lstat(join(objects, "info", "alternates")).catch(
    (error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
    },
  );
  if (alternates) {
    throw new KnowledgeError(
      "unsafe_file",
      "The history must not use objects of another repository.",
    );
  }
}

/**
 * A workspace folder can come from someone else, and Git runs programs named
 * in a repository's configuration. Only this fixed configuration is ever used,
 * and only a repository that keeps everything in its own folder.
 */
async function secureRepository(root: string) {
  const dir = gitDirOf(root);
  for (const path of [join(root, ".founderos"), dir]) {
    const found = await lstat(path).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    });
    if (!found) return;
    if (!found.isDirectory()) {
      throw new KnowledgeError("unsafe_file", "The history must be a folder.");
    }
  }
  // Would make Git read its configuration from another folder.
  await rm(join(dir, "commondir"), { force: true, recursive: true });
  const config = join(dir, "config");
  const current = await lstat(config).catch(() => undefined);
  if (current?.isFile() && (await readFile(config, "utf8")) === CONFIG) {
    return assertSelfContained(dir);
  }
  if (current?.isDirectory()) await rm(config, { recursive: true });
  const next = join(dir, `config-${randomUUID()}`);
  await writeFile(next, CONFIG, { flag: "wx", mode: 0o600 });
  await rename(next, config);
  await assertSelfContained(dir);
}

/**
 * Git against the private repository only. The environment is built from
 * nothing, so inherited `GIT_*` variables and configuration have no effect.
 */
async function git(
  root: string,
  args: string[],
  {
    input,
    index,
    gitDir,
  }: { input?: Uint8Array; index?: string; gitDir?: string } = {},
) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: "/dev/null",
    XDG_CONFIG_HOME: "/dev/null",
    LC_ALL: "C",
    GIT_DIR: gitDir ?? gitDirOf(root),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_AUTHOR_NAME: "FounderOS",
    GIT_AUTHOR_EMAIL: "history@localhost",
    GIT_COMMITTER_NAME: "FounderOS",
    GIT_COMMITTER_EMAIL: "history@localhost",
    ...(index ? { GIT_INDEX_FILE: index } : {}),
  };
  const options = [
    "core.hooksPath=/dev/null",
    "core.attributesFile=/dev/null",
    "core.autocrlf=false",
    "core.ignoreCase=false",
    "core.precomposeUnicode=false",
    "core.logAllRefUpdates=false",
    "core.fsync=all",
    "commit.gpgSign=false",
  ].flatMap((option) => ["-c", option]);
  await secureRepository(root);
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      "git",
      [...options, ...args],
      { env, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else {
          reject(
            new KnowledgeError(
              "history",
              `git ${args[0]} failed: ${stderr.toString().trim()}`,
            ),
          );
        }
      },
    );
    // A child that exits early reports through the callback.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

const text = async (...args: Parameters<typeof git>) =>
  (await git(...args)).toString().trim();

async function head(root: string) {
  const found = await text(root, [
    "for-each-ref",
    "--format=%(objectname)",
    REF,
  ]);
  return found === "" ? undefined : found;
}

async function initialize(root: string, dir: string) {
  await git(
    root,
    [
      "init",
      "--quiet",
      "--bare",
      "--template=",
      "--object-format=sha1",
      "--initial-branch=history",
    ],
    { gitDir: dir },
  );
  // Keeps a repository around the workspace from picking up the history.
  await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch(
    (error: unknown) => {
      if (errorCode(error) !== "EEXIST") throw error;
    },
  );
}

/** Call only while holding the write lock: it clears leftover Git locks. */
async function prepare(root: string) {
  const folder = await ensureFolder(root, ".founderos");
  // Includes a history that was still being created when a process died.
  for (const name of await readdir(folder)) {
    if (name.startsWith("history-index-")) {
      await rm(join(folder, name), { force: true, recursive: true });
    }
  }
  const target = gitDirOf(root);
  if (!(await lstat(target).catch(() => undefined))) {
    await assertSpelling(folder, "history.git");
    // Readers take no lock: the history appears only once it is complete.
    const building = join(folder, `history-index-init-${randomUUID()}`);
    await initialize(root, building);
    await rename(building, target);
  }
  const dir = await ensureFolder(folder, "history.git");
  await secureRepository(root);
  // Every writer holds the write lock, so a lock found now was left by a crash.
  for (const name of ["config.lock", "HEAD.lock", `${REF}.lock`]) {
    await rm(join(dir, name), { force: true });
  }
  await initialize(root, dir);
}

/** Puts one path in an index, telling a refused name from any other failure. */
async function addToIndex(
  root: string,
  index: string,
  blob: string,
  path: string,
) {
  try {
    await git(
      root,
      [
        "update-index",
        "--add",
        "--replace",
        "--cacheinfo",
        `100644,${blob},${path}`,
      ],
      { index },
    );
  } catch (error) {
    if (error instanceof KnowledgeError && /Invalid path/.test(error.message)) {
      throw new KnowledgeError(
        "refused_by_history",
        "The history cannot keep a file or folder with this name.",
      );
    }
    throw error;
  }
}

/** Refuses, before anything is written, a path the history would not keep. */
export async function assertRecordable(
  root: string,
  scope: Scope,
  requested: string,
) {
  await withWriteLock(root, async () => {
    // An invalid path is refused for what it is, as a write would refuse it.
    const { path } = await resolvePath(root, scope, requested);
    await prepare(root);
    const index = join(root, ".founderos", `history-index-${randomUUID()}`);
    try {
      // The empty blob: nothing is stored or committed.
      const empty = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
      await addToIndex(root, index, empty, path);
      // A rename may give an existing file this other spelling.
      const folder = path.slice(0, path.lastIndexOf("/") + 1);
      const name = requested.slice(requested.lastIndexOf("/") + 1);
      if (path !== folder + name) {
        await addToIndex(root, index, empty, folder + name);
      }
    } finally {
      await rm(index, { force: true });
    }
  });
}

function assertInScope(scope: Scope, path: string) {
  const owner = classifyPath(path);
  if (owner === "unassigned" || !sameScope(owner, scope)) {
    throw new KnowledgeError("invalid_path", "The path is outside the scope.");
  }
}

export async function recordRevision({
  root,
  scope,
  path,
  bytes,
  message,
  documentKey,
}: {
  root: string;
  scope: Scope;
  path: string;
  bytes: Uint8Array;
  message: string;
  documentKey?: string;
}) {
  assertInScope(scope, path);
  if (bytes.length > MAX_FILE_BYTES) {
    throw new KnowledgeError("too_large", "The file is larger than 1 MiB.");
  }
  // Refuses bytes that are not UTF-8 text.
  decodeUtf8(bytes);
  const revision = revisionOf(bytes);
  return withWriteLock(root, async () => {
    await prepare(root);
    const blob = await text(
      root,
      ["hash-object", "-w", "--no-filters", "--stdin"],
      { input: bytes },
    );
    const parent = await head(root);
    if (parent) {
      const latest = await text(root, [
        "--literal-pathspecs",
        "ls-tree",
        "--format=%(objectname)",
        parent,
        "--",
        path,
      ]);
      // Already recorded, for example by the run that was interrupted. The
      // document's newest record must be this one: it may have left the path
      // and come back.
      const already = async () => {
        if (documentKey === undefined) return true;
        const records = await listHistory(root, scope);
        const atPath = records.find((r) => r.path === path);
        return (
          atPath?.documentKey === documentKey &&
          records.find((r) => r.documentKey === documentKey) === atPath
        );
      };
      if (latest === blob && (await already())) {
        return { revision, blob };
      }
    }
    const index = join(root, ".founderos", `history-index-${randomUUID()}`);
    try {
      await git(root, ["read-tree", parent ?? "--empty"], { index });
      await addToIndex(root, index, blob, path);
      const tree = await text(root, ["write-tree"], { index });
      // The last line is the record; the subject cannot add lines after it.
      const subject = message.replace(/[\p{Cc}\p{Cs}]+/gu, " ").slice(0, 200);
      const record = JSON.stringify({
        path,
        revision,
        blob,
        documentKey,
        message: subject,
      });
      const commit = await text(
        root,
        ["commit-tree", tree, ...(parent ? ["-p", parent] : [])],
        { input: Buffer.from(`${subject || "Revision"}\n\n${record}\n`) },
      );
      await git(root, ["update-ref", REF, commit, parent ?? ""]);
    } finally {
      await rm(index, { force: true });
    }
    return { revision, blob };
  });
}

/** A record as `recordRevision` writes it, or nothing for any other text. */
function parseRecord(text: string) {
  try {
    const found = JSON.parse(text) as Record<string, unknown> | null;
    const holds = (key: string, form: RegExp) => {
      const value = found?.[key];
      return typeof value === "string" && form.test(value);
    };
    return holds("path", /./) &&
      holds("message", /^/) &&
      holds("revision", /^[0-9a-f]{64}$/) &&
      holds("blob", /^[0-9a-f]{40}$/) &&
      (found?.documentKey === undefined || holds("documentKey", /./))
      ? (found as unknown as Omit<HistoryRecord, "commit" | "recordedAt">)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Newest first, limited to one scope. A commit this app did not write, as in a
 * folder that came from someone else, is left out and reported.
 */
export async function listHistory(root: string, scope: Scope) {
  // Nothing has been recorded yet.
  if (!(await lstat(gitDirOf(root)).catch(() => undefined))) return [];
  if (!(await head(root))) return [];
  const output = (
    await git(root, ["log", "-z", "--format=%H%n%ct%n%B", REF])
  ).toString();
  const result: HistoryRecord[] = [];
  let skipped = 0;
  for (const chunk of output.split("\0")) {
    if (chunk === "") continue;
    const lines = chunk.trimEnd().split("\n");
    const record = parseRecord(lines.at(-1)!);
    const recorded = new Date(Number(lines[1]) * 1000);
    if (!record || Number.isNaN(recorded.getTime())) {
      skipped += 1;
      continue;
    }
    const owner = classifyPath(record.path);
    if (owner !== "unassigned" && sameScope(owner, scope)) {
      result.push({
        ...record,
        commit: lines[0]!,
        recordedAt: recorded.toISOString(),
      });
    }
  }
  if (skipped > 0)
    console.error(`History: ${skipped} commits hold no valid record.`);
  return result;
}

/** The exact bytes of a revision recorded in this scope, by its Git blob ID. */
export async function readRevision(root: string, scope: Scope, blob: string) {
  const record = (await listHistory(root, scope)).find(
    (entry) => entry.blob === blob,
  );
  if (!record) {
    throw new KnowledgeError("not_found", "No such revision in this scope.");
  }
  const bytes = await readRecord(root, record);
  if (!bytes) {
    throw new KnowledgeError("history", "A stored revision is damaged.");
  }
  return bytes;
}

/**
 * The exact bytes of a record that `listHistory` returned for its scope, or
 * nothing if this one revision is missing, damaged or larger than a document
 * may be. A history that cannot be read at all still throws.
 */
export async function readRecord(
  root: string,
  { blob, revision }: HistoryRecord,
) {
  const bytes = await git(root, ["cat-file", "blob", blob]).catch(
    async (error: unknown) => {
      // Throws unless Git and the history work: then only this one is lost.
      await git(root, ["cat-file", "-t", REF]);
      if (error instanceof KnowledgeError) return undefined;
      throw error;
    },
  );
  if (!bytes || bytes.length > MAX_FILE_BYTES) return undefined;
  const actual = createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
  return actual === blob && revisionOf(bytes) === revision ? bytes : undefined;
}
