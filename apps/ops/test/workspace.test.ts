import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setup } from "../src/setup.js";
import {
  displayPath,
  initializeWorkspace,
  inspectWorkspace,
  isWithin,
  resolveWorkspaceDir,
  WorkspaceError,
} from "../src/workspace.js";

const home = "/srv/fixture-home";
const checkout = "/srv/fixture-home/code/checkout";

describe("resolveWorkspaceDir", () => {
  const resolveFor = (env: NodeJS.ProcessEnv) =>
    resolveWorkspaceDir(env, { home, checkout });

  it("refuses a missing or empty setting instead of guessing a folder", () => {
    for (const env of [{}, { FOUNDEROS_WORKSPACE_DIR: "" }]) {
      expect(() => resolveFor(env)).toThrow(WorkspaceError);
      expect(() => resolveFor(env)).toThrow(/is not set/);
    }
  });

  it("expands ~/ and normalizes a configured folder", () => {
    expect(resolveFor({ FOUNDEROS_WORKSPACE_DIR: "~/Notes/FounderOS" })).toBe(
      "/srv/fixture-home/Notes/FounderOS",
    );
    expect(resolveFor({ FOUNDEROS_WORKSPACE_DIR: "/data/./fos/" })).toBe(
      "/data/fos",
    );
  });

  it.each([
    ["a relative path", "workspace"],
    ["the checkout", checkout],
    ["a folder inside the checkout", `${checkout}/workspace`],
    ["a parent of the checkout", "/srv/fixture-home/code"],
    ["the home folder", "~"],
    ["the file system root", "/"],
  ])("refuses %s", (_, value) => {
    expect(() => resolveFor({ FOUNDEROS_WORKSPACE_DIR: value })).toThrow(
      WorkspaceError,
    );
  });

  it("refuses a folder inside the checkout whose name starts with ..", () => {
    expect(() =>
      resolveFor({ FOUNDEROS_WORKSPACE_DIR: `${checkout}/..workspace` }),
    ).toThrow(WorkspaceError);
  });

  it("accepts a sibling whose name starts with the checkout's name", () => {
    expect(resolveFor({ FOUNDEROS_WORKSPACE_DIR: `${checkout}-data` })).toBe(
      `${checkout}-data`,
    );
  });
});

describe("isWithin", () => {
  it.each([
    ["/a/b", "/a/b", true],
    ["/a/b", "/a/b/c", true],
    ["/a/b", "/a/b/..c", true],
    ["/a/b", "/a/b/..", false],
    ["/a/b", "/a", false],
    ["/a/b", "/a/bc", false],
    ["/a/b", "/a/..b", false],
    ["/a/b", "/x/y", false],
  ])("%s contains %s: %s", (parent, child, expected) => {
    expect(isWithin(parent, child)).toBe(expected);
  });
});

describe("displayPath", () => {
  it("shortens paths under the home folder only", () => {
    expect(displayPath("/srv/fixture-home/FounderOS", home)).toBe(
      "~/FounderOS",
    );
    expect(displayPath("/srv/fixture-homeelse/x", home)).toBe(
      "/srv/fixture-homeelse/x",
    );
  });
});

describe("initializeWorkspace", () => {
  let parent: string;
  let dir: string;
  beforeEach(async () => {
    parent = await mkdtemp(join(tmpdir(), "founderos-workspace-"));
    dir = join(parent, "workspace");
  });
  afterEach(() => rm(parent, { recursive: true, force: true }));

  it("creates the workspace layout, private to the owner, with a manifest", async () => {
    const result = await initializeWorkspace(dir);
    expect((await readdir(dir)).sort()).toEqual([".founderos", "brain"]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(result.created).toContain(".founderos/workspace.json");
    const manifest = JSON.parse(
      await readFile(join(dir, ".founderos/workspace.json"), "utf8"),
    ) as unknown;
    expect(manifest).toEqual(result.manifest);
    expect(result.manifest.formatVersion).toBe(1);
    expect(await inspectWorkspace(dir)).toMatchObject({ status: "ok" });
  });

  it("is safe to rerun and keeps existing content", async () => {
    const first = await initializeWorkspace(dir);
    await writeFile(join(dir, "brain/founder.md"), "# Mine\n");
    const second = await initializeWorkspace(dir);
    expect(second.created).toEqual([]);
    expect(second.manifest).toEqual(first.manifest);
    expect(await readFile(join(dir, "brain/founder.md"), "utf8")).toBe(
      "# Mine\n",
    );
  });

  it("leaves folders of an earlier layout alone and does not ask for them", async () => {
    const first = await initializeWorkspace(dir);
    const earlier = ["artifacts", "inbox", "knowledge/industries", "skills"];
    for (const folder of earlier) {
      await mkdir(join(dir, folder), { recursive: true });
      await writeFile(join(dir, folder, "note.md"), "# Mine\n");
    }
    const again = await initializeWorkspace(dir);
    expect(again.created).toEqual([]);
    expect(again.manifest).toEqual(first.manifest);
    for (const folder of earlier) {
      expect(await readFile(join(dir, folder, "note.md"), "utf8")).toBe(
        "# Mine\n",
      );
    }
    expect(await inspectWorkspace(dir)).toMatchObject({ status: "ok" });
    // Deleting an unused folder is not a problem either.
    await rm(join(dir, "inbox"), { recursive: true });
    expect(await inspectWorkspace(dir)).toMatchObject({ status: "ok" });
  });

  it("refuses a link where a workspace folder belongs", async () => {
    const outside = join(parent, "outside");
    await mkdir(outside);
    await mkdir(dir);
    await symlink(outside, join(dir, "brain"));
    await expect(initializeWorkspace(dir)).rejects.toThrow(WorkspaceError);
  });

  it("refuses a file where a workspace folder belongs", async () => {
    await mkdir(dir);
    await writeFile(join(dir, "brain"), "");
    await expect(initializeWorkspace(dir)).rejects.toThrow(/brain/);
  });

  it("refuses an invalid manifest instead of replacing it", async () => {
    await initializeWorkspace(dir);
    await writeFile(join(dir, ".founderos/workspace.json"), "{}");
    await expect(initializeWorkspace(dir)).rejects.toThrow(WorkspaceError);
    expect(await readFile(join(dir, ".founderos/workspace.json"), "utf8")).toBe(
      "{}",
    );
  });
});

describe("setup", () => {
  it("refuses an empty --workspace before doing anything", async () => {
    await expect(setup(["--workspace="])).rejects.toThrow(
      /--workspace needs a folder/,
    );
  });
});

describe("workspace links into the checkout", () => {
  let parent: string;
  let checkout: string;
  beforeEach(async () => {
    parent = await mkdtemp(join(tmpdir(), "founderos-boundary-"));
    checkout = join(parent, "checkout");
    await mkdir(join(checkout, "docs"), { recursive: true });
  });
  afterEach(() => rm(parent, { recursive: true, force: true }));

  it("refuses a link outside the checkout that points into it", async () => {
    const link = join(parent, "workspace");
    await symlink(join(checkout, "docs"), link);
    await expect(initializeWorkspace(link, { checkout })).rejects.toThrow(
      /inside the source checkout/,
    );
    await expect(stat(join(checkout, "docs/.founderos"))).rejects.toThrow();
    expect(await inspectWorkspace(link, { checkout })).toMatchObject({
      status: "fail",
    });
  });

  it("refuses a new folder below a link into the checkout", async () => {
    await symlink(checkout, join(parent, "link"));
    const dir = join(parent, "link", "new", "workspace");
    await expect(initializeWorkspace(dir, { checkout })).rejects.toThrow(
      WorkspaceError,
    );
    await expect(stat(join(checkout, "new"))).rejects.toThrow();
  });

  it("refuses a workspace that contains the checkout through a link", async () => {
    const link = join(parent, "above");
    await symlink(parent, link);
    await expect(initializeWorkspace(link, { checkout })).rejects.toThrow(
      WorkspaceError,
    );
  });

  it("refuses a link to a checkout folder whose name starts with ..", async () => {
    const inside = join(checkout, "..workspace");
    await mkdir(inside);
    const link = join(parent, "workspace");
    await symlink(inside, link);
    await expect(initializeWorkspace(link, { checkout })).rejects.toThrow(
      /inside the source checkout/,
    );
    await expect(stat(join(inside, ".founderos"))).rejects.toThrow();
    expect(await inspectWorkspace(link, { checkout })).toMatchObject({
      status: "fail",
    });
  });

  it("accepts a link to a folder outside the checkout", async () => {
    const real = join(parent, "real");
    await mkdir(real, { mode: 0o700 });
    const link = join(parent, "workspace");
    await symlink(real, link);
    await initializeWorkspace(link, { checkout });
    expect(await inspectWorkspace(link, { checkout })).toMatchObject({
      status: "ok",
    });
  });
});

describe("inspectWorkspace", () => {
  let parent: string;
  let dir: string;
  beforeEach(async () => {
    parent = await mkdtemp(join(tmpdir(), "founderos-inspect-"));
    dir = join(parent, "workspace");
  });
  afterEach(() => rm(parent, { recursive: true, force: true }));

  it("fails for a missing folder without creating it", async () => {
    expect(await inspectWorkspace(dir)).toMatchObject({
      status: "fail",
      action: "Run pnpm local:setup to initialize it.",
    });
    await expect(stat(dir)).rejects.toThrow();
  });

  it("fails for a folder without a manifest", async () => {
    await mkdir(dir);
    expect(await inspectWorkspace(dir)).toMatchObject({ status: "fail" });
  });

  const manifestFile = () => join(dir, ".founderos/workspace.json");

  it.each([
    ["empty", () => ""],
    ["truncated", (text: string) => text.slice(0, 40)],
    ["incomplete", () => "{}"],
  ])(
    "doctor and setup give the same advice for an %s manifest and keep the file",
    async (_, damage) => {
      await initializeWorkspace(dir);
      const damaged = damage(await readFile(manifestFile(), "utf8"));
      await writeFile(manifestFile(), damaged);
      const check = await inspectWorkspace(dir);
      expect(check.status).toBe("fail");
      expect(check.detail).toMatch(/not a valid .* Restore it from a backup/);
      expect(check.action).toBeUndefined();
      await expect(initializeWorkspace(dir)).rejects.toThrow(
        new WorkspaceError(check.detail),
      );
      expect(await readFile(manifestFile(), "utf8")).toBe(damaged);
      expect(await readdir(join(dir, ".founderos"))).toEqual([
        "workspace.json",
      ]);
    },
  );

  // Root can read any file, so permissions show nothing there.
  it.runIf(process.getuid?.() !== 0).each([
    ["file", ".founderos/workspace.json", 0o600],
    ["folder", ".founderos", 0o700],
  ])(
    "doctor and setup ask for read access when the manifest's %s is unreadable",
    async (_, locked, mode) => {
      await initializeWorkspace(dir);
      const before = await readFile(manifestFile(), "utf8");
      await chmod(join(dir, locked), 0o000);
      try {
        const check = await inspectWorkspace(dir);
        expect(check.status).toBe("fail");
        expect(check.detail).toMatch(/could not be read\. Give your account/);
        expect(check.action).toBeUndefined();
        await expect(initializeWorkspace(dir)).rejects.toThrow(
          new WorkspaceError(check.detail),
        );
      } finally {
        await chmod(join(dir, locked), mode);
      }
      expect(await readFile(manifestFile(), "utf8")).toBe(before);
    },
  );

  it("warns about missing layout folders and shared permissions", async () => {
    await initializeWorkspace(dir);
    await rm(join(dir, "brain"), { recursive: true });
    expect(await inspectWorkspace(dir)).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("brain") as string,
    });
    await mkdir(join(dir, "brain"));
    await chmod(dir, 0o755);
    expect(await inspectWorkspace(dir)).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("other users") as string,
    });
  });
});
