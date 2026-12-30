import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { readWorkspaceManifest } from "@founderos/core/workspace-location";
import type { DatabaseConfig } from "@founderos/database";
import { RuntimeError } from "@founderos/database/runtime";
import {
  absent,
  assertSpace,
  copyFiles,
  differences,
  listFiles,
  missingFile,
  readJson,
  resultFile,
  sha256,
  writeJson,
  type Entries,
} from "./backup-files.js";
import {
  dump,
  inspectSource,
  knowsWorkspace,
  load,
  tableList,
  withPool,
  type DatabaseTarget,
} from "./backup-database.js";
import { CommandError } from "./commands.js";
import { repoRoot } from "./env-file.js";
import type { Check } from "./report.js";
import { displayPath } from "./workspace.js";

const run = promisify(execFile);
const contentFile = "founderos-backup.json";
const dumpFile = "database.dump";
const workspaceFolder = "workspace";

/** What a backup holds. */
export type Content = {
  format: 1;
  commit: string;
  workspaceId: string;
  /** Names of the settings in use, never their values. */
  settings: string[];
  dump: string;
  tables: Entries;
  files: Entries;
};

/** `unfinished` and `checking` are written first, so that no end is missed. */
const states = [
  "unfinished",
  "failed",
  "copied",
  "checking",
  "proven",
] as const;
type State = (typeof states)[number];
type Result = { state: State; reason?: string };

const record = (folder: string, state: State, reason?: string) =>
  writeJson(join(folder, resultFile), {
    state,
    ...(reason && { reason }),
  } satisfies Result);

/** The recorded state, or undefined for anything that is not one. */
async function readState(folder: string) {
  const result = (await readJson(join(folder, resultFile)).catch(
    () => undefined,
  )) as Partial<Result> | null | undefined;
  return states.find((state) => state === result?.state);
}

/** A message that is safe to show: other errors can name files or quote rows. */
export function reasonOf(error: unknown) {
  if (error instanceof CommandError || error instanceof RuntimeError)
    return error.message;
  if (error instanceof Error && error.name === "AbortError")
    return "It was interrupted.";
  const code = (error as { code?: unknown } | null)?.code;
  return `An unexpected error${typeof code === "string" ? ` (${code})` : ""}.`;
}

/** The commit checked out, and whether tracked files differ from it. */
export async function checkoutCommit() {
  const git = async (...args: string[]) =>
    (await run("git", args, { cwd: repoRoot })).stdout.trim();
  try {
    return {
      commit: await git("rev-parse", "HEAD"),
      modified:
        (await git("status", "--porcelain", "--untracked-files=no")) !== "",
    };
  } catch {
    throw new CommandError("Git could not name the commit of this checkout.");
  }
}

/** Holds the web app's port, so that it is not running and cannot start. */
async function holdWebPort(port: number) {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", () =>
      reject(
        new CommandError(
          "The web app, or something else on its port, is running. Stop it first.",
        ),
      ),
    );
    server.listen({ host: "127.0.0.1", port, exclusive: true }, resolve);
  });
  return promisify(server.close.bind(server));
}

/**
 * Copies a stopped installation into a new folder below `root`, which the
 * caller has checked. Only reads the installation. Whatever fails after the
 * folder is made leaves it marked as failed.
 */
export async function createBackup(
  source: DatabaseTarget & {
    readonly workspace: string;
    readonly webPort: number;
    readonly settings: string[];
    readonly commit: string;
  },
  root: string,
  signal?: AbortSignal,
) {
  const { config } = source;
  const release = await holdWebPort(source.webPort);
  try {
    const workspace = await realpath(source.workspace);
    const { workspaceId } = await readWorkspaceManifest(workspace);
    const { bytes: databaseBytes } = await inspectSource(config);
    if (!(await knowsWorkspace(config, workspaceId)))
      throw new CommandError(
        "The database does not know this workspace. Run pnpm local:setup first.",
      );
    const { files, bytes } = await listFiles(workspace, signal);
    await assertSpace(root, databaseBytes + bytes);

    const at = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
    const folder = join(root, `${workspaceId}-${at}`);
    await mkdir(folder, { mode: 0o700 });
    try {
      await record(folder, "unfinished");
      const tables = await tableList(config);
      await dump(source, join(folder, dumpFile), signal);
      if (differences(tables, await tableList(config)).length > 0)
        throw new CommandError("The database changed during the copy.");

      const copy = join(folder, workspaceFolder);
      await mkdir(copy, { mode: 0o700 });
      await copyFiles(workspace, copy, files, signal);
      if (
        differences(files, (await listFiles(workspace, signal)).files).length >
        0
      )
        throw new CommandError("The workspace changed during the copy.");
      if (differences(files, (await listFiles(copy, signal)).files).length > 0)
        throw new CommandError("The copied files differ from the workspace.");
      await inspectSource(config);
      const sum = await sha256(join(folder, dumpFile));
      signal?.throwIfAborted();
      // Last, so that only a complete copy has it.
      await writeJson(join(folder, contentFile), {
        format: 1,
        commit: source.commit,
        workspaceId,
        settings: source.settings,
        dump: sum,
        tables,
        files,
      } satisfies Content);
      await record(folder, "copied");
      return { folder, tables: tables.length, files };
    } catch (error) {
      const reason = reasonOf(error);
      // Still "unfinished" if this cannot be written.
      await record(folder, "failed", reason).catch(() => undefined);
      throw new CommandError(
        `NO BACKUP: ${reason} ${displayPath(folder)} is not usable; delete it yourself.`,
      );
    }
  } finally {
    await release();
  }
}

/** Refuses a folder without a complete copy. */
async function assertComplete(folder: string, failedCheckToo: boolean) {
  const state = await readState(folder);
  if (state === "failed") {
    // Written last, so a copy that has it is complete and failed only a check.
    if (failedCheckToo && !(await absent(join(folder, contentFile)))) return;
    throw new CommandError("This backup failed and is not usable.");
  }
  if (!state || state === "unfinished")
    throw new CommandError(
      "This is not a finished backup; its result is unknown.",
    );
}

const noContent = "This backup's list of content is missing or damaged.";

/** The list of content, or undefined if it is missing or damaged. */
async function findContent(folder: string) {
  const content = (await readJson(join(folder, contentFile)).catch(
    (error: unknown) =>
      error instanceof SyntaxError ? undefined : ifMissing(error),
  )) as Partial<Content> | null | undefined;
  return content?.format === 1 &&
    typeof content.commit === "string" &&
    typeof content.workspaceId === "string" &&
    typeof content.dump === "string" &&
    [content.settings, content.tables, content.files].every(Array.isArray)
    ? (content as Content)
    : undefined;
}

/** The content of a backup to restore. A restore compares everything itself. */
export async function readContent(folder: string) {
  await assertComplete(folder, false);
  const content = await findContent(folder);
  if (!content) throw new CommandError(noContent);
  return content;
}

/** Any other read error says nothing about the backup. */
function ifMissing(error: unknown) {
  if (!missingFile(error)) throw error;
  return undefined;
}

/** What is wrong with the files of a backup, before anything is loaded. */
export async function fileProblems(
  folder: string,
  content: Content,
  signal?: AbortSignal,
) {
  const problems: string[] = [];
  const sum = await sha256(join(folder, dumpFile)).catch(ifMissing);
  if (sum !== content.dump)
    problems.push("The database dump is missing or damaged.");
  const copy = join(folder, workspaceFolder);
  const found = await listFiles(copy, signal).catch(ifMissing);
  const different = found && differences(content.files, found.files).length;
  if (different !== 0)
    problems.push(
      different === undefined
        ? "The workspace copy is missing."
        : `Files missing, added or changed in the workspace copy: ${different}.`,
    );
  else if (
    (await readWorkspaceManifest(copy).catch(() => undefined))?.workspaceId !==
    content.workspaceId
  )
    problems.push("The workspace copy belongs to another workspace.");
  return problems;
}

/** Loads the dump into an empty database and compares every table. */
export async function loadProblems(
  target: DatabaseTarget,
  folder: string,
  content: Content,
  signal?: AbortSignal,
) {
  await load(target, join(folder, dumpFile), signal);
  const different = differences(content.tables, await tableList(target.config));
  if (different.length > 0)
    return [`Tables that differ: ${different.join(", ")}.`];
  return (await knowsWorkspace(target.config, content.workspaceId))
    ? []
    : ["The database belongs to another workspace."];
}

/** What a healthy installation can have too, so it does not fail a backup. */
function healthNotes(config: DatabaseConfig, files: Entries) {
  return withPool(config, async (pool) => {
    const notes: string[] = [];
    const { rows } = await pool.query<{ total: number }>(
      `SELECT ((SELECT count(*) FROM conversations WHERE project_id IS NULL)
             + (SELECT count(*) FROM runs WHERE project_id IS NULL))::int AS total`,
    );
    if (rows[0]!.total > 0)
      notes.push(
        `Conversations and runs without a project: ${rows[0]!.total}.`,
      );
    // The app never packs its history, so each revision is a file of its own.
    const paths = new Set(files.map(([path]) => path));
    const { rows: revisions } = await pool.query<{ id: string }>(
      "SELECT DISTINCT git_object_id AS id FROM document_revisions",
    );
    const missing = revisions.filter(
      ({ id }) =>
        !paths.has(
          join(".founderos/history.git/objects", id.slice(0, 2), id.slice(2)),
        ),
    ).length;
    if (missing > 0)
      notes.push(`Document revisions not found in the history: ${missing}.`);
    return notes;
  });
}

const checkDatabase = /^founderos_check_[0-9a-f]{16}$/;

/** Loads the backup into a database of its own, which it drops again. */
async function compareLoaded(
  instance: DatabaseTarget,
  folder: string,
  content: Content,
  signal?: AbortSignal,
) {
  const admin = (sql: string) =>
    withPool(instance.config, (pool) => pool.query<{ name: string }>(sql));
  // A killed check can have left its copy.
  for (const { name } of (
    await admin("SELECT datname AS name FROM pg_database")
  ).rows)
    if (checkDatabase.test(name))
      await admin(`DROP DATABASE "${name}" WITH (FORCE)`);
  const database = `founderos_check_${randomBytes(8).toString("hex")}`;
  await admin(`CREATE DATABASE "${database}"`);
  try {
    const target = { ...instance, config: { ...instance.config, database } };
    const problems = await loadProblems(target, folder, content, signal);
    const notes =
      problems.length === 0
        ? await healthNotes(target.config, content.files)
        : [];
    return { problems, notes };
  } finally {
    await admin(`DROP DATABASE "${database}" WITH (FORCE)`).catch(() => {
      throw new CommandError(
        `The copy ${database} could not be removed from the test database; pnpm db:test:down removes it.`,
      );
    });
  }
}

/**
 * Compares a backup with its list of content, its database on the test
 * instance that `withInstance` provides. Whatever ends a check early leaves
 * `checking` behind, never an earlier `proven`.
 */
export async function checkBackup(
  withInstance: <T>(
    work: (instance: DatabaseTarget) => Promise<T>,
  ) => Promise<T>,
  folder: string,
  signal?: AbortSignal,
) {
  await assertComplete(folder, true);
  let step = "recording its start; an earlier result still stands";
  let problems = [noContent];
  let notes: string[] = [];
  let tables = 0;
  try {
    await record(folder, "checking");
    step = "reading the list of content";
    const content = await findContent(folder);
    if (content) {
      tables = content.tables.length;
      step = "reading the database dump and the workspace copy";
      problems = await fileProblems(folder, content, signal);
      step = "loading and comparing the database";
      if (problems.length === 0)
        ({ problems, notes } = await withInstance((instance) =>
          compareLoaded(instance, folder, content, signal),
        ));
    }
    signal?.throwIfAborted();
    step = "recording the result";
    if (problems.length > 0) await record(folder, "failed", problems.join(" "));
    else await record(folder, "proven");
  } catch (error) {
    throw new CommandError(
      `NOT PROVEN: the check stopped while ${step}. ${reasonOf(error)}`,
    );
  }
  if (problems.length > 0)
    throw new CommandError(`NOT PROVEN: ${problems.join(" ")}`);
  return { tables, notes };
}

const dayMs = 24 * 60 * 60 * 1000;
const maxAgeDays = 7;

const stateText: Record<State, string> = {
  unfinished: "unknown, it did not finish",
  failed: "failed",
  copied: "copied, not proven",
  checking: "not proven, its last check did not finish",
  proven: "proven",
};

/** The doctor's line about this workspace's backups. Reads only. */
export async function backupStatus(
  root: string | undefined,
  workspaceId: string | undefined,
  now = Date.now(),
): Promise<Check> {
  const line = (status: Check["status"], detail: string, action?: string) => ({
    ...{ group: "Backup", name: "Last backup", status, detail },
    ...(action && { action }),
  });
  const makeOne = "Stop web and worker, then run pnpm local:backup.";
  if (!root)
    return line(
      "warn",
      "None: no backup folder is set.",
      "Set FOUNDEROS_BACKUP_DIR in .env, then run pnpm local:backup.",
    );
  if (!workspaceId)
    return line("info", "Not checked: the workspace has no readable manifest.");
  const names = await readdir(root).catch(() => undefined);
  if (!names)
    return line(
      "warn",
      "Unknown: the backup folder cannot be read.",
      "Check FOUNDEROS_BACKUP_DIR and that its disk is connected.",
    );
  const backups: { at: number; state?: State }[] = [];
  for (const name of names.sort().reverse()) {
    if (!name.startsWith(`${workspaceId}-`)) continue;
    const time = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/;
    const at = name.slice(workspaceId.length + 1);
    if (time.test(at))
      backups.push({
        at: Date.parse(at.replace(time, "$1-$2-$3T$4:$5:$6Z")),
        state: await readState(join(root, name)),
      });
  }
  const [last] = backups;
  if (!last) return line("warn", "None for this workspace.", makeOne);

  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const proven = backups.find(({ state }) => state === "proven");
  const old = proven && now - proven.at > maxAgeDays * dayMs;
  let detail = `${day(last.at)}: ${last.state ? stateText[last.state] : "unknown, it has no result"}.`;
  if (!proven) detail += " No backup is proven.";
  else if (proven !== last)
    detail += ` The newest proven one is from ${day(proven.at)}.`;
  if (old) detail += ` Old: no proven backup in the last ${maxAgeDays} days.`;
  if (proven === last && !old) return line("ok", detail);
  return line(
    "warn",
    detail,
    last.state === "copied" || last.state === "checking"
      ? "Prove it with pnpm local:restore-check <backup>."
      : makeOne,
  );
}
