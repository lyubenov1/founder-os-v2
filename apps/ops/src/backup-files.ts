import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  statfs,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  canonicalPath,
  workspaceManifestPath,
} from "@founderos/core/workspace-location";
import { CommandError } from "./commands.js";
import { displayPath } from "./workspace.js";

/** In each backup's folder: what became of it. */
export const resultFile = "founderos-result.json";

/**
 * What a backup is compared by. For a path: `dir`, `link:<target>` or the
 * file's SHA-256. For a table: its row count and checksum.
 */
export type Entries = [name: string, entry: string][];

export async function sha256(path: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** Everything below a folder, never following a link, and its size in bytes. */
export async function listFiles(root: string, signal?: AbortSignal) {
  const files: Entries = [];
  let bytes = 0;
  async function walk(folder: string) {
    for (const name of (await readdir(join(root, folder))).sort()) {
      signal?.throwIfAborted();
      const path = join(folder, name);
      const info = await lstat(join(root, path));
      if (name.includes("\uFFFD"))
        throw new CommandError("A file name in the workspace is not valid.");
      if (info.isDirectory()) {
        files.push([path, "dir"]);
        await walk(path);
      } else if (info.isSymbolicLink()) {
        files.push([path, `link:${await readlink(join(root, path))}`]);
      } else if (info.isFile()) {
        files.push([path, await sha256(join(root, path))]);
        bytes += info.size;
      } else {
        throw new CommandError(
          "The workspace holds something that is not a file, folder or link.",
        );
      }
    }
  }
  await walk(".");
  return { files, bytes };
}

/** The names that two lists do not agree on. */
export function differences(expected: Entries, found: Entries) {
  const left = new Map(expected);
  const names: string[] = [];
  for (const [name, entry] of found) {
    if (left.get(name) !== entry) names.push(name);
    left.delete(name);
  }
  return [...names, ...left.keys()];
}

/**
 * Copies listed entries into an existing, empty folder. File by file, because
 * an archive tool can change names that differ only in Unicode form.
 */
export async function copyFiles(
  from: string,
  to: string,
  files: Entries,
  signal?: AbortSignal,
) {
  for (const [path, entry] of files) {
    signal?.throwIfAborted();
    const target = join(to, path);
    if (entry === "dir") await mkdir(target, { mode: 0o700 });
    else if (entry.startsWith("link:")) await symlink(entry.slice(5), target);
    else
      await copyFile(
        join(from, path),
        target,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );
  }
}

export const missingFile = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

export const absent = (path: string) =>
  lstat(path).then(
    () => false,
    (error: unknown) => {
      if (!missingFile(error)) throw error;
      return true;
    },
  );

export async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

/** Replaces the file at once, so that a reader never sees a part of it. */
export async function writeJson(path: string, value: unknown) {
  await writeFile(`${path}.tmp`, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

export const expandHome = (path: string) =>
  path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

/** Refuses a folder at or below a checkout, a workspace or a backup. */
export async function assertOutsideInstallations(folder: string) {
  for (let current = await realpath(folder); ; current = dirname(current)) {
    for (const marker of [
      workspaceManifestPath,
      "docker-compose.runtime.yml",
      resultFile,
    ])
      if (
        await access(join(current, marker)).then(
          () => true,
          () => false,
        )
      )
        throw new CommandError(
          "The folder is inside a FounderOS checkout, workspace or backup. Choose one outside them.",
        );
    if (current === dirname(current)) return;
  }
}

/** Whether a path is the folder or below it, now or once it is created. */
async function isBelow(folder: string, path: string) {
  const { dev, ino } = await stat(folder);
  // The app reads a ".." after a link in both ways: like the system, which
  // follows the link first, and as text.
  const asText = await canonicalPath(path);
  const asGiven = await realpath(path).catch((error: unknown) => {
    if (!missingFile(error)) throw error;
    return asText;
  });
  // Compared as folders: macOS has a second path to each that stays as it is.
  for (const start of [asText, asGiven])
    for (let current = start; ; current = dirname(current)) {
      const info = await stat(current).catch((error: unknown) => {
        if (!missingFile(error)) throw error;
      });
      if (info?.dev === dev && info.ino === ino) return true;
      if (current === dirname(current)) break;
    }
  return false;
}

/**
 * Refuses a workspace that holds a provider folder named in the settings,
 * because a backup copies all of it. It does not look for any other sign-in. A
 * folder around the workspace is fine: only what is inside is copied. What
 * cannot be determined counts as inside.
 */
export async function assertNoSignIns(
  workspace: string,
  ...settings: (NodeJS.ProcessEnv | undefined)[]
) {
  for (const name of [
    "FOUNDEROS_CODEX_HOME",
    "FOUNDEROS_CODEX_ISOLATED_HOME",
    "FOUNDEROS_CHATGPT_PLAN_DIR",
  ])
    for (const env of settings)
      if (
        env?.[name] &&
        (await isBelow(workspace, expandHome(env[name])).catch(() => true))
      )
        throw new CommandError(
          `${name} names a folder in the workspace, or one that cannot be checked. The backup could hold its sign-in. Move that folder out of the workspace and change the setting first.`,
        );
}

const cloudFolder =
  /^(?:mobile documents|cloudstorage|i?cloud ?drive|dropbox|onedrive|google ?drive|my drive|box|box sync|mega|nextcloud|owncloud|pcloud ?drive|proton ?drive|sync)(?:$|[ -])/i;

/** Whether a sync service is known to use the folder. Not all can be known. */
export function looksSynced(
  path: string,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
) {
  const own = relative(home, path).split(sep);
  return (
    path.split(sep).some((part) => cloudFolder.test(part)) ||
    // iCloud can keep these two folders, and nothing reliable shows it.
    (platform === "darwin" && /^(?:desktop|documents)$/i.test(own[0]!))
  );
}

const run = promisify(execFile);

/** Only an APFS volume with FileVault turned on counts. */
export const isEncryptedVolume = (plist: string) =>
  /<key>FileVault<\/key>\s*<true\/>/.test(plist) &&
  /<key>FilesystemType<\/key>\s*<string>apfs<\/string>/.test(plist);

async function assertEncrypted(folder: string) {
  let encrypted = false;
  try {
    const { stdout } = await run("/bin/df", ["-P", folder]);
    const device = /^(\/dev\/\S+)\s/m.exec(stdout)?.[1];
    if (device)
      encrypted = isEncryptedVolume(
        (await run("/usr/sbin/diskutil", ["info", "-plist", device])).stdout,
      );
  } catch {
    // Unknown is not encrypted.
  }
  if (!encrypted)
    throw new CommandError(
      "The backup folder is not on an APFS volume that is known to be encrypted. Turn on FileVault, or choose a folder on an encrypted APFS volume.",
    );
}

export async function assertSpace(folder: string, installationBytes: number) {
  const space = await statfs(folder);
  if (space.bavail * space.bsize < 2 * installationBytes)
    throw new CommandError(
      "The backup folder has less free space than twice the installation's size.",
    );
}

/** The configured folder that holds the backups, after every check on it. */
export async function backupRoot(
  configured: string | undefined,
  platform = process.platform,
) {
  if (!configured)
    throw new CommandError(
      "Set FOUNDEROS_BACKUP_DIR in .env to a folder for backups. There is no default.",
    );
  const path = expandHome(configured);
  if (!isAbsolute(path))
    throw new CommandError(
      "FOUNDEROS_BACKUP_DIR must be an absolute path or start with ~/.",
    );
  const root = await realpath(path).catch(() => undefined);
  const info = root && (await lstat(root));
  if (!root || !info || !info.isDirectory())
    throw new CommandError(
      `The backup folder ${displayPath(path)} does not exist. Create it with mkdir -m 700.`,
    );
  if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    throw new CommandError(
      "The backup folder must be yours and closed to others. Restrict it with chmod 700.",
    );
  await assertOutsideInstallations(root);
  if (looksSynced(root))
    throw new CommandError(
      "The backup folder is in a folder that a cloud service may copy. Choose another.",
    );
  if (platform === "darwin") await assertEncrypted(root);
  return root;
}
