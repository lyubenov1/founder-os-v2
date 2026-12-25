import { chmod, lstat, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  assertWorkspaceLocation,
  branchSandboxDir,
  isWithin,
  readWorkspaceManifest,
  resolveWorkspaceDir,
} from "@founderos/core/workspace-location";

/** Creates a run's sandbox folder, or throws. Runs before its provider. */
export type PrepareSandbox = (run: {
  branchId: string | null;
  workspaceId: string;
  sandboxDir: string;
}) => Promise<void>;

/** A folder that is ours: created owner-only, or already there and left as is. */
async function ownFolder(path: string) {
  try {
    await mkdir(path, { mode: 0o700 });
    // The process umask may have removed owner bits.
    await chmod(path, 0o700);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // lstat does not follow a link, so a link here is not a directory.
  const entry = await lstat(path);
  if (!entry.isDirectory() || entry.uid !== process.getuid?.()) {
    throw new Error("sandbox_not_own_folder");
  }
}

/** Whether both paths open one folder, whatever their spelling. */
async function sameFolder(existing: string, path: string) {
  try {
    const [a, b] = await Promise.all([stat(existing), stat(path)]);
    return a.dev === b.dev && a.ino === b.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The stored sandbox path is used only if it is exactly the branch's place
 * beside the workspace, as resolved now, and outside the workspace and the
 * checkout. No other folder is ever used instead. Another process of the same
 * user can still swap a folder after this check.
 */
export function sandboxPreparer(options: {
  env: NodeJS.ProcessEnv;
  checkout: string;
}): PrepareSandbox {
  return async ({ branchId, workspaceId, sandboxDir }) => {
    const { workspace, checkout } = await assertWorkspaceLocation(
      resolveWorkspaceDir(options.env, options),
      options,
    );
    const manifest = await readWorkspaceManifest(workspace);
    if (
      branchId === null ||
      manifest.workspaceId !== workspaceId ||
      sandboxDir !== branchSandboxDir(workspace, branchId) ||
      isWithin(checkout, sandboxDir) ||
      isWithin(sandboxDir, checkout)
    ) {
      throw new Error("sandbox_path_refused");
    }
    const branches = dirname(sandboxDir);
    const named = dirname(branches);
    // A workspace named like that folder, in any case the disk treats as
    // equal, would hold its own sandboxes.
    if (await sameFolder(workspace, dirname(named))) {
      throw new Error("sandbox_path_refused");
    }
    // Each level below the workspace's parent, outermost first.
    for (const path of [dirname(named), named, branches, sandboxDir]) {
      await ownFolder(path);
    }
  };
}
