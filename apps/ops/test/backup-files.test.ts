import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  assertOutsideInstallations,
  assertSpace,
  backupRoot,
  isEncryptedVolume,
  looksSynced,
} from "../src/backup-files.js";
import { interruptible } from "../src/backup-commands.js";
import { backupStatus } from "../src/backup.js";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(await realpath(tmpdir()), "founderos-backup-"));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

it("needs a private backup folder that is set and exists", async () => {
  await expect(backupRoot(undefined)).rejects.toThrow(/There is no default/);
  await expect(backupRoot("backups")).rejects.toThrow(/absolute path/);
  await expect(backupRoot(join(folder, "none"))).rejects.toThrow(
    /does not exist/,
  );
  await chmod(folder, 0o750);
  await expect(backupRoot(folder)).rejects.toThrow(/closed to others/);
});

it("applies every rule to the configured folder", async () => {
  const inside = async (...path: string[]) => {
    const inner = join(folder, ...path);
    await mkdir(inner, { recursive: true, mode: 0o700 });
    return inner;
  };
  await expect(backupRoot(await inside("Dropbox", "x"))).rejects.toThrow(
    /cloud service/,
  );
  // Without the tool that knows, as on Linux, nothing counts as encrypted.
  const checked = backupRoot(await inside("plain"), "darwin");
  if (process.platform === "darwin") expect(await checked).toContain("plain");
  else await expect(checked).rejects.toThrow(/known to be encrypted/);
  const marked = await inside("checkout", "backups");
  await writeFile(join(folder, "checkout", "docker-compose.runtime.yml"), "");
  await expect(backupRoot(marked)).rejects.toThrow(/inside a FounderOS/);
});

it("needs free space of twice the installation's size", async () => {
  await assertSpace(folder, 1);
  await expect(assertSpace(folder, 2 ** 60)).rejects.toThrow(/free space/);
});

it("stops at a signal and removes its listeners", async () => {
  const before = process.listenerCount("SIGTERM");
  await expect(
    interruptible(async (signal) => {
      process.emit("SIGTERM");
      signal.throwIfAborted();
      return Promise.resolve();
    }),
  ).rejects.toThrow(/Interrupted/);
  expect(process.listenerCount("SIGTERM")).toBe(before);
});

it.each([
  ".founderos/workspace.json",
  "docker-compose.runtime.yml",
  "founderos-result.json",
])("refuses a folder below one that has %s", async (marker) => {
  const inner = join(folder, "a", "b");
  await mkdir(inner, { recursive: true });
  await assertOutsideInstallations(inner);
  await mkdir(join(folder, ".founderos"));
  await writeFile(join(folder, marker), "");
  await expect(assertOutsideInstallations(inner)).rejects.toThrow(/inside/);
});

it("recognizes the usual cloud folders", () => {
  const synced = (path: string, platform: NodeJS.Platform = "darwin") =>
    looksSynced(`/private/me/${path}`, "/private/me", platform);
  for (const path of [
    "Library/Mobile Documents/com~apple~CloudDocs/x",
    "Library/CloudStorage/Anything/x",
    "Dropbox/x",
    "Dropbox (Personal)",
    "OneDrive - Company/x",
    "Google Drive/x",
    "Documents/x",
    "desktop",
  ])
    expect(synced(path), path).toBe(true);
  expect(synced("Documents/x", "linux")).toBe(false);
  for (const path of ["Backups", "work/Documents/x", "boxes", "syncopated"])
    expect(synced(path), path).toBe(false);
});

it("accepts only APFS with FileVault as encrypted", () => {
  const plist = (type: string, vault: boolean) =>
    `<key>Encryption</key>\n<true/>\n<key>FileVault</key>\n<${vault}/>\n<key>FilesystemType</key>\n<string>${type}</string>`;
  expect(isEncryptedVolume(plist("apfs", true))).toBe(true);
  expect(isEncryptedVolume(plist("apfs", false))).toBe(false);
  expect(isEncryptedVolume(plist("hfs", true))).toBe(false);
  expect(isEncryptedVolume("")).toBe(false);
});

it("says that there is no backup, or that it cannot tell", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  expect((await backupStatus(undefined, id)).detail).toMatch(/^None/);
  expect((await backupStatus(join(folder, "none"), id)).detail).toMatch(
    /^Unknown/,
  );
  // Another workspace's backup does not count.
  await mkdir(join(folder, `${id.replace(/1$/, "2")}-20260101T000000Z`));
  expect((await backupStatus(folder, id)).detail).toMatch(/^None/);
});
