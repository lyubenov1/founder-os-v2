import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  branchSandboxDir,
  workspaceManifestPath,
} from "@founderos/core/workspace-location";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandboxPreparer } from "../src/sandbox.js";

const workspaceId = "00000000-0000-4000-8000-000000000001";
const branchId = "00000000-0000-4000-8000-000000000002";

let root: string;
let workspace: string;
let checkout: string;
let sandbox: string;

async function makeWorkspace(dir: string) {
  await mkdir(join(dir, dirname(workspaceManifestPath)), { recursive: true });
  await writeFile(
    join(dir, workspaceManifestPath),
    JSON.stringify({
      formatVersion: 1,
      workspaceId,
      createdAt: "2026-12-11T10:00:00.000Z",
    }),
  );
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "founderos-sandbox-")));
  workspace = join(root, "home", "workspace");
  checkout = join(root, "checkout");
  sandbox = branchSandboxDir(workspace, branchId);
  await makeWorkspace(workspace);
  await mkdir(checkout);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function prepare(
  run: Partial<{
    branchId: string | null;
    workspaceId: string;
    sandboxDir: string;
  }> = {},
  env: NodeJS.ProcessEnv = { FOUNDEROS_WORKSPACE_DIR: workspace },
) {
  return sandboxPreparer({ env, checkout })({
    branchId,
    workspaceId,
    sandboxDir: sandbox,
    ...run,
  });
}

/** The folders the preparer may create, outermost first. */
function levels() {
  const branches = dirname(sandbox);
  return [dirname(dirname(branches)), dirname(branches), branches, sandbox];
}

const mode = async (path: string) => (await stat(path)).mode & 0o777;

describe("branch sandbox folder", () => {
  // 000 would leave new folders open; 277 would leave them unwritable.
  it.each([0o000, 0o277])(
    "is created owner-only at every level under umask %i",
    async (mask) => {
      const umask = process.umask(mask);
      try {
        await prepare();
      } finally {
        process.umask(umask);
      }
      for (const path of levels()) expect(await mode(path)).toBe(0o700);
    },
  );

  it.for(["sandboxes", "Sandboxes"])(
    "refuses to put it inside a workspace named %s",
    async (name, { skip }) => {
      const named = join(root, "home", name);
      await makeWorkspace(named);
      // Only a case-insensitive disk opens "Sandboxes" as "sandboxes".
      const aliased = await stat(join(root, "home", "sandboxes")).then(
        () => true,
        () => false,
      );
      skip(!aliased, "case-sensitive disk");
      await expect(
        prepare(
          { sandboxDir: branchSandboxDir(named, branchId) },
          { FOUNDEROS_WORKSPACE_DIR: named },
        ),
      ).rejects.toThrow("sandbox_path_refused");
      expect(await readdir(named)).toEqual([".founderos"]);
    },
  );

  it("is reused with its content and permissions untouched", async () => {
    await prepare();
    await writeFile(join(sandbox, "notes.txt"), "kept");
    await chmod(sandbox, 0o750);
    await prepare();
    expect(await readFile(join(sandbox, "notes.txt"), "utf8")).toBe("kept");
    expect(await mode(sandbox)).toBe(0o750);
  });

  it.each([0, 1, 2, 3])("refuses a link at level %i", async (level) => {
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    const path = levels()[level]!;
    await mkdir(dirname(path), { recursive: true });
    await symlink(elsewhere, path);
    await expect(prepare()).rejects.toThrow("sandbox_not_own_folder");
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it.each([0, 3])("refuses a file at level %i", async (level) => {
    const path = levels()[level]!;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "mine");
    await expect(prepare()).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("mine");
  });

  it.each([
    ["another folder", () => ({ sandboxDir: join(root, "other") })],
    ["a folder in the workspace", () => ({ sandboxDir: join(workspace, "s") })],
    ["an unnormalized path", () => ({ sandboxDir: `${sandbox}/../x` })],
    ["another branch's folder", () => ({ branchId: workspaceId })],
    ["no branch", () => ({ branchId: null })],
    ["another workspace", () => ({ workspaceId: branchId })],
  ])("refuses %s", async (_, run) => {
    await expect(prepare(run())).rejects.toThrow("sandbox_path_refused");
    await expect(stat(levels()[0]!)).rejects.toThrow("ENOENT");
  });

  it("refuses a sandbox inside the checkout", async () => {
    checkout = levels()[0]!;
    await mkdir(checkout);
    await expect(prepare()).rejects.toThrow("sandbox_path_refused");
    expect(await readdir(checkout)).toEqual([]);
  });

  it("judges a linked workspace by where it really is", async () => {
    const link = join(root, "link");
    await symlink(workspace, link);
    const env = { FOUNDEROS_WORKSPACE_DIR: link };
    await expect(
      prepare({ sandboxDir: branchSandboxDir(link, branchId) }, env),
    ).rejects.toThrow("sandbox_path_refused");
    await prepare({}, env);
    expect(await mode(sandbox)).toBe(0o700);
  });
});
