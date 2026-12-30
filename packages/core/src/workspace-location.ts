import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { z } from "zod";

export class WorkspaceError extends Error {
  override readonly name: string = "WorkspaceError";
}

/** True when `child` is `parent` or below it. `..` counts only as a whole path component. */
export function isWithin(parent: string, child: string) {
  const path = relative(parent, child);
  const escapes = path === ".." || path.startsWith(`..${sep}`);
  return !escapes && !isAbsolute(path);
}

/**
 * The workspace location from `FOUNDEROS_WORKSPACE_DIR`. It must be absolute
 * and outside the source checkout. There is no default here: the launcher
 * supplies the checkout's own folder, and guessing another could open the wrong
 * files.
 */
export function resolveWorkspaceDir(
  env: NodeJS.ProcessEnv,
  { home = homedir(), checkout }: { home?: string; checkout: string },
) {
  const configured = env.FOUNDEROS_WORKSPACE_DIR;
  if (!configured) {
    throw new WorkspaceError(
      "FOUNDEROS_WORKSPACE_DIR is not set. Start FounderOS with the pnpm commands in the checkout's root folder, which set it.",
    );
  }
  const expanded =
    configured === "~" || configured.startsWith("~/")
      ? join(home, configured.slice(1))
      : configured;
  if (!isAbsolute(expanded)) {
    throw new WorkspaceError(
      "FOUNDEROS_WORKSPACE_DIR must be an absolute path or start with ~/.",
    );
  }
  const dir = resolve(expanded);
  if (isWithin(checkout, dir) || isWithin(dir, checkout)) {
    throw new WorkspaceError(
      "The workspace must be outside the source checkout. Set FOUNDEROS_WORKSPACE_DIR in .env to another folder.",
    );
  }
  if (dir === resolve(home) || dir === resolve("/")) {
    throw new WorkspaceError(
      "The workspace cannot be your home folder or the file system root. Choose a dedicated folder.",
    );
  }
  return dir;
}

export const workspaceManifestPath = ".founderos/workspace.json";

const manifestSchema = z.strictObject({
  formatVersion: z.literal(1),
  workspaceId: z.uuid(),
  createdAt: z.iso.datetime(),
});

export type WorkspaceManifest = z.infer<typeof manifestSchema>;

function parseManifest(text: string) {
  try {
    return manifestSchema.safeParse(JSON.parse(text)).data;
  } catch {
    // An empty or truncated file is not JSON.
    return undefined;
  }
}

/** Only a missing manifest keeps its `ENOENT`; other problems explain themselves. */
export async function readWorkspaceManifest(root: string) {
  const path = join(root, workspaceManifestPath);
  let text: string | undefined;
  try {
    if (
      (await lstat(dirname(path))).isDirectory() &&
      (await lstat(path)).isFile()
    )
      text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    throw new WorkspaceError(
      `${workspaceManifestPath} could not be read. Give your account read access to it and its folder, then try again.`,
    );
  }
  if (text === undefined) {
    throw new WorkspaceError(
      `${workspaceManifestPath} must be a regular file. Move it aside and rerun setup.`,
    );
  }
  const manifest = parseManifest(text);
  if (!manifest) {
    throw new WorkspaceError(
      `${workspaceManifestPath} is not a valid FounderOS workspace manifest. Restore it from a backup, or move the workspace folder aside and run pnpm local:setup to start a new one.`,
    );
  }
  return manifest;
}

/**
 * The path with every symbolic link resolved. For a path that does not exist
 * yet, the nearest existing parent is resolved and the rest appended, so a new
 * folder below a link is judged by where it will actually be created.
 */
export async function canonicalPath(path: string): Promise<string> {
  const missing: string[] = [];
  let existing = resolve(path);
  for (;;) {
    try {
      return join(await realpath(existing), ...missing);
    } catch (error) {
      const parent = dirname(existing);
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        parent === existing
      ) {
        throw error;
      }
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

const insideCheckout =
  "The workspace resolves, through a link, to a location inside the source checkout or around it. Set FOUNDEROS_WORKSPACE_DIR in .env to a folder outside it.";

export function assertOutsideCheckout(workspace: string, checkout: string) {
  if (isWithin(checkout, workspace) || isWithin(workspace, checkout)) {
    throw new WorkspaceError(insideCheckout);
  }
}

/**
 * Applies the checkout boundary to the real location, after links, before
 * anything is created. `resolveWorkspaceDir` alone only compares the text of
 * the paths.
 */
export async function assertWorkspaceLocation(
  dir: string,
  options: { home?: string; checkout: string },
) {
  const [workspace, checkout, home] = await Promise.all([
    canonicalPath(dir),
    canonicalPath(options.checkout),
    canonicalPath(options.home ?? homedir()),
  ]);
  assertOutsideCheckout(workspace, checkout);
  if (workspace === home || workspace === sep) {
    throw new WorkspaceError(
      "The workspace resolves to your home folder or the file system root. Choose a dedicated folder.",
    );
  }
  return { workspace, checkout };
}

/**
 * Sandbox of a branch's runs: outside the workspace, beside it. A branch
 * keeps one sandbox because the sandbox scopes its native thread; a new
 * sandbox per turn would start a new thread every turn.
 */
export function branchSandboxDir(workspaceDir: string, branchId: string) {
  return join(
    dirname(workspaceDir),
    "sandboxes",
    basename(workspaceDir),
    "branches",
    branchId,
  );
}
