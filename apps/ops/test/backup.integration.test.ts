import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "@founderos/database";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createRunningRuns } from "../../../packages/agents/test/helpers.js";
import { tableList } from "../src/backup-database.js";
import { listFiles, resultFile } from "../src/backup-files.js";
import { backupStatus, checkBackup, createBackup } from "../src/backup.js";
import {
  edit,
  openApproval,
  syntheticInstallation,
  testInstance,
} from "./backup-helpers.js";

let installation: Awaited<ReturnType<typeof syntheticInstallation>>;
let backups: string;

beforeAll(async () => {
  installation = await syntheticInstallation(async (db) => {
    const [run] = await createRunningRuns(db, 2);
    await openApproval(db, run!);
  });
});
afterAll(() => installation?.remove());
afterEach(() => vi.unstubAllEnvs());

/** A new backup folder and a backup in it. */
async function backedUp(name: string) {
  backups = join(installation.folder, name);
  await mkdir(backups, { mode: 0o700 });
  return createBackup(installation.source, backups);
}

const check = (folder: string, signal?: AbortSignal) =>
  checkBackup(async (work) => work(await testInstance()), folder, signal);

const status = (now?: number) =>
  backupStatus(backups, installation.workspaceId, now);

async function query(sql: string) {
  const pool = createPool(installation.source.config, {
    applicationName: "test",
  });
  try {
    return (await pool.query<Record<string, unknown>>(sql)).rows;
  } finally {
    await pool.end();
  }
}

/** What the original holds, to show that nothing wrote to it. */
const original = async () => ({
  tables: await tableList(installation.source.config),
  files: await listFiles(installation.source.workspace),
});

const checkDatabases = async () =>
  (
    await query(
      "SELECT datname FROM pg_database WHERE datname LIKE 'founderos_check_%'",
    )
  ).length;

/** Runs `script` when the real tool has finished, before its caller goes on. */
async function afterTool(tool: string, script: string) {
  const bin = join(installation.folder, `bin-${tool}`);
  await rm(bin, { recursive: true, force: true });
  await mkdir(bin);
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh
PATH=$REAL_PATH; export PATH
docker "$@" || exit
case " $* " in *" ${tool} "*) ${script};; esac
`,
    { mode: 0o700 },
  );
  // Only PATH reaches the tool, so the original one is written into the script.
  const path = join(bin, "docker");
  const text = await readFile(path, "utf8");
  await writeFile(
    path,
    text.replace("$REAL_PATH", `'${process.env.PATH ?? ""}'`),
  );
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

it("copies a stopped installation, proves it and leaves the original alone", async () => {
  const before = await original();
  const { folder } = await backedUp("complete");
  expect(await status()).toMatchObject({
    status: "warn",
    detail: expect.stringContaining("copied, not proven") as string,
  });
  // Every table, with those of the job queue and its partitions.
  const [{ total } = { total: 0 }] = await query(
    "SELECT count(*)::int AS total FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')",
  );
  expect(before.tables).toHaveLength(total as number);
  expect(before.tables.some(([name]) => name.startsWith("pgboss."))).toBe(true);
  for (const name of ["runs", "approval_requests", "document_revisions"])
    expect(
      parseInt(before.tables.find(([table]) => table === `public.${name}`)![1]),
    ).toBeGreaterThan(0);
  expect((await listFiles(join(folder, "workspace"))).files).toEqual(
    before.files.files,
  );
  expect((await stat(folder)).mode & 0o077).toBe(0);
  expect((await readdir(folder)).sort()).toEqual([
    "database.dump",
    "founderos-backup.json",
    resultFile,
    "workspace",
  ]);
  expect(
    await readFile(join(folder, "founderos-backup.json"), "utf8"),
  ).not.toContain(installation.source.config.password);

  expect(await check(folder)).toMatchObject({
    notes: [],
  });
  expect(await status()).toMatchObject({ status: "ok" });
  const later = await status(Date.now() + 8 * 24 * 60 * 60 * 1000);
  expect(later.status).toBe("warn");
  expect(later.detail).toContain("Old:");
  expect(await original()).toEqual(before);
  expect(await checkDatabases()).toBe(0);
});

it("refuses while something uses the installation", async () => {
  backups = join(installation.folder, "refused");
  await mkdir(backups);
  const attempt = () => createBackup(installation.source, backups);
  const web = createServer();
  await new Promise<void>((done) =>
    web.listen(installation.source.webPort, "127.0.0.1", done),
  );
  await expect(attempt()).rejects.toThrow(/web app/);
  await new Promise((done) => web.close(done));

  const client = createPool(installation.source.config, {
    applicationName: "founderos-worker",
  });
  await client.query("SELECT 1");
  await expect(attempt()).rejects.toThrow(/still uses the database/);
  await client.end();
  expect(await readdir(backups)).toEqual([]);
  expect(await status()).toMatchObject({
    status: "warn",
    detail: "None for this workspace.",
  });
});

it("marks a backup as failed if the installation changed during the copy", async () => {
  const { config, container } = installation.source;
  await afterTool("pg_dump", `echo edited >> '${installation.note}'`);
  await expect(backedUp("edited")).rejects.toThrow(
    /NO BACKUP: The workspace changed/,
  );
  expect((await status()).detail).toContain("failed. No backup is proven.");
  const [failed] = await readdir(backups);
  await expect(check(join(backups, failed!))).rejects.toThrow(
    /failed and is not usable/,
  );

  vi.unstubAllEnvs();
  await afterTool(
    "pg_dump",
    `docker --host '${container.host}' exec ${container.id} psql -U ${config.user} -d ${config.database} -qc "UPDATE conversations SET title = title || 'x'"`,
  );
  await expect(backedUp("written")).rejects.toThrow(
    /NO BACKUP: The database changed/,
  );
});

it("stops when it is interrupted, and calls nothing proven", async () => {
  const until = async (done: () => Promise<boolean>) => {
    while (!(await done())) await delay(50);
  };
  backups = join(installation.folder, "interrupted");
  await mkdir(backups, { mode: 0o700 });
  await afterTool("pg_dump", "exec sleep 20");
  const copying = new AbortController();
  const copy = createBackup(installation.source, backups, copying.signal);
  void until(async () => (await readdir(backups)).length > 0).then(() =>
    copying.abort(),
  );
  await expect(copy).rejects.toThrow(/NO BACKUP: It was interrupted/);
  expect((await status()).detail).toContain("failed");

  vi.unstubAllEnvs();
  const { folder } = await backedUp("interrupted-check");
  await check(folder);
  await afterTool("pg_restore", "exec sleep 20");
  const checking = new AbortController();
  const checked = check(folder, checking.signal);
  // What a check that is killed here leaves behind, too.
  const during = until(async () => (await checkDatabases()) > 0)
    .then(() => status())
    .finally(() => checking.abort());
  await expect(checked).rejects.toThrow(
    /NOT PROVEN: the check stopped while loading .* It was interrupted\./,
  );
  for (const { detail } of [await during, await status()])
    expect(detail).toContain(
      "not proven, its last check did not finish. No backup is proven.",
    );
  expect(await checkDatabases()).toBe(0);
});

it("reads a killed or unreadable backup as unknown", async () => {
  const { folder } = await backedUp("unknown");
  await rm(join(folder, resultFile));
  expect((await status()).detail).toContain("unknown");
  await expect(check(folder)).rejects.toThrow(/result is unknown/);
  await writeFile(join(folder, resultFile), '{"state":"unfinished"}');
  expect((await status()).detail).toContain("did not finish");
});

it("reports a missing file, a damaged dump and a changed row", async () => {
  const missing = await backedUp("missing");
  await rm(join(missing.folder, "workspace", ".founderos", "workspace.json"));
  await expect(check(missing.folder)).rejects.toThrow(
    /NOT PROVEN: Files missing, added or changed in the workspace copy: 1\./,
  );
  expect((await status()).detail).toContain("failed");

  // Once the cause is gone, the same copy can still be proven.
  const extra = await backedUp("extra");
  const added = join(extra.folder, "workspace", ".DS_Store");
  await writeFile(added, "");
  await expect(check(extra.folder)).rejects.toThrow(/added/);
  expect((await status()).detail).toContain("failed");
  await rm(added);
  await check(extra.folder);
  expect((await status()).status).toBe("ok");

  const damaged = await backedUp("damaged");
  await edit(join(damaged.folder, "database.dump"));
  await expect(check(damaged.folder)).rejects.toThrow(
    /NOT PROVEN: The database dump is missing or damaged/,
  );

  // Also after an earlier check had proven it.
  const listless = await backedUp("listless");
  await check(listless.folder);
  await writeFile(join(listless.folder, "founderos-backup.json"), '{"form');
  await expect(check(listless.folder)).rejects.toThrow(
    /list of content is missing or damaged/,
  );
  expect((await status()).detail).toContain("failed");

  const changed = await backedUp("changed");
  const list = join(changed.folder, "founderos-backup.json");
  const content = JSON.parse(await readFile(list, "utf8")) as {
    tables: [string, string][];
  };
  content.tables.find(([name]) => name === "public.runs")![1] = "0";
  await writeFile(list, JSON.stringify(content));
  await expect(check(changed.folder)).rejects.toThrow(
    /NOT PROVEN: Tables that differ: public\.runs\./,
  );
  expect(await checkDatabases()).toBe(0);
});

it("leaves nothing proven when a check cannot be made", async () => {
  const { folder } = await backedUp("unchecked");
  const stopped = async (message: RegExp) => {
    await expect(check(folder)).rejects.toThrow(message);
    expect(await status()).toMatchObject({
      status: "warn",
      detail: expect.stringContaining(
        "its last check did not finish. No backup is proven.",
      ) as string,
    });
  };
  await check(folder);
  await afterTool("pg_restore", "exit 1");
  await stopped(/while loading and comparing the database\. pg_restore failed/);
  expect(await checkDatabases()).toBe(0);

  // Once it can be made, the same copy is proven again.
  vi.unstubAllEnvs();
  await check(folder);
  const dump = join(folder, "database.dump");
  await rename(dump, `${dump}.kept`);
  await mkdir(dump);
  await stopped(/while reading the database dump .*EISDIR/);
  await rm(dump, { recursive: true });
  await rename(`${dump}.kept`, dump);
  await check(folder);
  const list = join(folder, "founderos-backup.json");
  await rm(list);
  await mkdir(list);
  await stopped(/while reading the list of content\. .*EISDIR/);
});

it("reports what healthy installations can have as notes", async () => {
  const history = join(
    installation.source.workspace,
    ".founderos/history.git/objects",
  );
  const [{ id } = { id: "" }] = await query(
    "SELECT git_object_id AS id FROM document_revisions LIMIT 1",
  );
  const object = join(
    history,
    (id as string).slice(0, 2),
    (id as string).slice(2),
  );
  await chmod(object, 0o600);
  await rm(object);
  const { folder } = await backedUp("notes");
  expect((await check(folder)).notes).toEqual([
    "Document revisions not found in the history: 1.",
  ]);
});
