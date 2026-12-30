/**
 * The real commands on a disposable copy of this built checkout. Needs
 * `pnpm build`, and on macOS a temporary folder on an encrypted volume.
 */
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  cli,
  copyBuild,
  exec,
  ops,
  root,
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

it("backs up and proves an installation", async () => {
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
  ).rejects.toThrow();

  expect((await ops("restore-check", name!)).stdout).toMatch(/^Proven: all/);
  // The check started the test database itself, so it is gone again.
  expect(await readdir(join(root, ".founderos", "runtime"))).toEqual(receipts);
  expect((await ops("doctor")).stdout).toMatch(/Last backup .*: proven\./);
  expect(await sql("SELECT count(*) FROM projects")).toBe("1");
  await cli("db:down");
}, 300_000);
