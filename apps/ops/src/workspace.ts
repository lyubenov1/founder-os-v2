import {
  assertWorkspaceLocation as assertWorkspaceDirectory,
  assertOutsideCheckout,
  isWithin,
  readWorkspaceManifest,
  workspaceManifestPath as MANIFEST,
  type WorkspaceManifest,
  resolveWorkspaceDir as resolveWorkspaceLocation,
  WorkspaceError,
} from "@founderos/core/workspace-location";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { repoRoot } from "./env-file.js";

/**
 * The top-level folders the app uses: the owner profile's, and its own records.
 * Setup creates only these and the manifest, no Markdown content. Project
 * folders are created when a project is registered.
 */
export const WORKSPACE_FOLDERS = ["brain", ".founderos"] as const;

export { isWithin, WorkspaceError };

/** Shows a path with the home directory as `~`, so output and evidence stay generic. */
export function displayPath(path: string, home = homedir()) {
  return path === home || path.startsWith(home + sep)
    ? `~${path.slice(home.length)}`
    : path;
}

export function resolveWorkspaceDir(
  env: NodeJS.ProcessEnv = process.env,
  { home, checkout = repoRoot }: { home?: string; checkout?: string } = {},
) {
  return resolveWorkspaceLocation(env, { home, checkout });
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function assertWorkspaceLocation(
  dir: string,
  { home, checkout = repoRoot }: { home?: string; checkout?: string } = {},
) {
  return assertWorkspaceDirectory(dir, { home, checkout });
}

/**
 * Creates the workspace folders and manifest. Safe to rerun: existing folders
 * and files are kept, and a non-folder or symbolic link where a folder belongs
 * is refused instead of followed or replaced.
 */
export async function initializeWorkspace(
  dir: string,
  options: { home?: string; checkout?: string } = {},
) {
  const { checkout } = await assertWorkspaceLocation(dir, options);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // The owner may place the workspace behind a link; entries inside it must be real.
  const root = await realpath(dir);
  // Check again after creating it, in case a link changed in between.
  assertOutsideCheckout(root, checkout);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory()) {
    throw new WorkspaceError("The workspace location is not a folder.");
  }
  const created: string[] = [];
  for (const folder of WORKSPACE_FOLDERS) {
    const path = join(root, folder);
    const stat = await lstatOrNull(path);
    if (stat === null) {
      await mkdir(path, { mode: 0o700 });
      created.push(folder);
    } else if (!stat.isDirectory()) {
      throw new WorkspaceError(
        `${folder} in the workspace must be a folder, not a file or link. Move it aside and rerun setup.`,
      );
    }
  }

  const manifestPath = join(root, MANIFEST);
  let manifest: WorkspaceManifest;
  try {
    manifest = await readWorkspaceManifest(root);
  } catch (error) {
    // Create a missing manifest only. Never replace one that is damaged.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    manifest = {
      formatVersion: 1,
      workspaceId: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    // Write a temporary file and rename it, so a crash never leaves a partial manifest.
    const temporary = `${manifestPath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, manifestPath);
    created.push(MANIFEST);
  }
  return { root, created, manifest };
}

export type WorkspaceCheck = {
  status: "ok" | "warn" | "fail";
  detail: string;
  action?: string;
};

/** Read-only inspection for the doctor. Never creates or changes anything. */
export async function inspectWorkspace(
  dir: string,
  options: { home?: string; checkout?: string } = {},
): Promise<WorkspaceCheck> {
  const shown = displayPath(dir);
  try {
    await assertWorkspaceLocation(dir, options);
  } catch (error) {
    if (!(error instanceof WorkspaceError)) throw error;
    return {
      status: "fail",
      detail: error.message,
      action:
        "Set FOUNDEROS_WORKSPACE_DIR in .env to a dedicated folder outside the checkout.",
    };
  }
  const setup = "Run pnpm local:setup to initialize it.";
  const stat = await lstatOrNull(dir);
  if (stat === null) {
    return {
      status: "fail",
      detail: `${shown} does not exist.`,
      action: setup,
    };
  }
  const root = await realpath(dir);
  if (!(await lstat(root)).isDirectory()) {
    return {
      status: "fail",
      detail: `${shown} is not a folder.`,
      action: "Set FOUNDEROS_WORKSPACE_DIR in .env to a folder.",
    };
  }
  try {
    await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch {
    return {
      status: "fail",
      detail: `${shown} is not readable and writable by you.`,
      action: "Fix the folder's permissions or choose another location.",
    };
  }
  try {
    await readWorkspaceManifest(root);
  } catch (error) {
    // Setup refuses a damaged manifest too, so its message says what to do.
    if (error instanceof WorkspaceError)
      return { status: "fail", detail: error.message };
    return {
      status: "fail",
      detail: `${shown} has no FounderOS workspace manifest.`,
      action: setup,
    };
  }
  const missing: string[] = [];
  for (const folder of WORKSPACE_FOLDERS) {
    const entry = await lstatOrNull(join(root, folder));
    if (!entry?.isDirectory()) missing.push(folder);
  }
  if (missing.length > 0) {
    return {
      status: "warn",
      detail: `${shown} is missing ${missing.join(", ")}.`,
      action: setup,
    };
  }
  const shared = (await lstat(root)).mode & 0o077;
  if (shared !== 0) {
    return {
      status: "warn",
      detail: `${shown} is accessible to other users on this computer.`,
      action: "Restrict the folder to your account with chmod 700.",
    };
  }
  return { status: "ok", detail: `${shown} is initialized and private.` };
}
