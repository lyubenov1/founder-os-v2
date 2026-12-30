/**
 * The real commands on a disposable copy of this built checkout. Needs
 * `pnpm build`, and on macOS a temporary folder on an encrypted volume.
 */
import {
  appendFile,
  cp,
  mkdir,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  addCheckout,
  cli,
  copyBuild,
  exec,
  killDuring,
  ops,
  root,
  shim,
  sql,
  useCheckout,
} from "../../../packages/database/test/runtime-interrupted.support.js";
import { temporaryFolder } from "./backup-helpers.js";

useCheckout();

/** A commit to record. The files of the copy stay untracked. */
async function commit() {
  const git = (...args: string[]) =>
    exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root });
  await git("init", "--quiet");
  await git(
    ...["-c", "user.name=Test", "-c", "user.email=test@example.invalid"],
    ...["-c", "commit.gpgSign=false", "commit", "--allow-empty", "-qm", "Test"],
  );
}

it("backs up, proves and restores an installation", async () => {
  const folder = await temporaryFolder();
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const backups = join(folder, "backups");
  await mkdir(backups, { mode: 0o700 });
  await copyBuild();
  await commit();
  await ops("setup", "--workspace", join(folder, "workspace"));
  await expect(ops("backup")).rejects.toThrow(/Set FOUNDEROS_BACKUP_DIR/);
  await appendFile(
    join(root, ".env"),
    `FOUNDEROS_BACKUP_DIR=${backups}\nFOUNDEROS_EMBEDDINGS_MODEL=synthetic-value\n`,
  );
  const receipts = await readdir(join(root, ".founderos", "runtime"));

  const { stdout } = await ops("backup");
  expect(stdout).toMatch(/Copied, not proven/);
  expect(stdout).toMatch(/Not in it: the database password/);
  const [name] = await readdir(backups);
  await exec(
    "grep",
    ["-q", "FOUNDEROS_EMBEDDINGS_MODEL", "founderos-backup.json"],
    {
      cwd: join(backups, name!),
    },
  );
  await expect(
    exec("grep", ["-rq", "synthetic-value", backups]),
  ).rejects.toMatchObject({ code: 1 });

  expect((await ops("restore-check", name!)).stdout).toMatch(/^Proven: all/);
  // The check started the test database itself, so it is gone again.
  expect(await readdir(join(root, ".founderos", "runtime"))).toEqual(receipts);
  expect((await ops("doctor")).stdout).toMatch(/Last backup .*: proven\./);
  expect(await sql("SELECT count(*) FROM projects")).toBe("1");
  await cli("db:down");

  // Into the old checkout, then into a new one where loading is interrupted.
  const backup = join(backups, name!);
  const restore = (workspace: string) =>
    ops("restore", backup, "--workspace", join(folder, workspace));
  await expect(restore("new")).rejects.toThrow(/not a new checkout/);
  const old = root;
  const checkout = async () => {
    await addCheckout();
    await copyBuild();
    await cp(join(old, ".git"), join(root, ".git"), { recursive: true });
  };
  await checkout();
  await expect(restore("workspace")).rejects.toThrow(/already exists/);
  await expect(restore("backups/inside/new")).rejects.toThrow(/does not exist/);
  await expect(
    restore(join("backups", name!, "workspace", "new")),
  ).rejects.toThrow(/inside/);
  // Docker does not answer: nothing was made, so the same checkout still works.
  await writeFile(join(shim, "fail"), "info");
  await expect(restore("partial")).rejects.toThrow(/Docker did not answer/);
  await rm(join(shim, "fail"));
  // Ctrl-C while it loads, a kill once it has, and one before.
  const interrupted = (
    workspace: string,
    request: string,
    signal: NodeJS.Signals,
    when: "before" | "after" = "before",
  ) =>
    killDuring(
      [
        ...["apps/ops/dist/cli.js", "restore", backup],
        ...["--workspace", join(folder, workspace)],
      ],
      request,
      when,
      signal === "SIGKILL",
      signal,
    );
  const startsNothing = async (loadedProjects?: string) => {
    // As someone would who tries to get it going.
    await cli("db:up");
    const unfinished = /restore into this checkout did not finish/;
    // Together: each refuses before it takes a lock or a port.
    await Promise.all(
      [
        ...["web:start", "worker:start"].map((command) => cli(command)),
        ...["setup", "dev"].map((command) => ops(command)),
      ].map((started) => expect(started).rejects.toThrow(unfinished)),
    );
    if (loadedProjects)
      expect(await sql("SELECT count(*) FROM projects")).toBe(loadedProjects);
    else
      expect(await sql("SELECT count(*) FROM pg_stat_user_tables")).toBe("0");
    await cli("db:down");
  };
  expect(await interrupted("ctrl-c", "pg_restore", "SIGINT")).toBe(1);
  await startsNothing();
  await expect(restore("again")).rejects.toThrow(/not a new checkout/);
  await checkout();
  // Loaded, but not settled yet.
  await interrupted("killed-loaded", "pg_restore", "SIGKILL", "after");
  // Another Docker daemon knows nothing of that database, but the mark stays.
  await writeFile(join(shim, "daemon"), "another-daemon-id");
  await expect(restore("elsewhere")).rejects.toThrow(/did not finish/);
  await rm(join(shim, "daemon"));
  await rm(join(root, ".founderos", "runtime", "another-daemon-id.json"));
  await startsNothing("1");
  await checkout();
  await interrupted("killed-starting", "start", "SIGKILL");
  await startsNothing();

  await checkout();
  expect((await restore("restored")).stdout).toMatch(
    /Settings that were in use: FOUNDEROS_BACKUP_DIR, FOUNDEROS_EMBEDDINGS_MODEL\./,
  );
  expect(await sql("SELECT count(*) FROM projects")).toBe("1");
  await ops("setup");
  await cli("db:down");
}, 600_000);
