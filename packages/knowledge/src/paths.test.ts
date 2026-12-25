import { execFileSync } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_FILE_BYTES,
  readDocument,
  revisionOf,
  writeDocument,
} from "./documents.js";
import { matchIdentities } from "./identity.js";
import { scanScope, scanUnassigned } from "./scan.js";
import { classifyPath, ensureProjectFolders } from "./scope.js";
import {
  base,
  OTHER,
  PROJECT,
  put,
  scope,
  tempFolder,
  workspace,
} from "./test-helpers.js";

const create = (root: string, path: string, content = "x") =>
  writeDocument({ root, scope, path, content, expectedRevision: null });

describe("classifyPath", () => {
  it("derives the scope from the location only", () => {
    expect(classifyPath("brain/founder.md")).toEqual({ kind: "owner" });
    expect(classifyPath(`${base}/knowledge/a/b.md`)).toEqual(scope);
    for (const path of [
      "brain/other.md",
      "Brain/founder.md",
      "knowledge/a.md",
      `${base}/a.md`,
      `${base}/evals/a.md`,
      "projects/not-a-uuid/brain/a.md",
      ".founderos/a.md",
      `${base}/brain/../../x.md`,
    ]) {
      expect(classifyPath(path), path).toBe("unassigned");
    }
  });
});

describe("path safety", () => {
  it.each([
    "/etc/a.md",
    `${base}/brain/../a.md`,
    `${base}/brain/./a.md`,
    `${base}/brain//a.md`,
    `${base}/brain/a.md/`,
    `${base}/brain/.hidden.md`,
    `${base}/brain/.hidden/a.md`,
    `${base}/brain/a\0.md`,
    `${base}/brain/a\n.md`,
    `${base}/brain\\a.md`,
    `${base}/brain/a\\b.md`,
    `${base}/brain/a.txt`,
    `${base}/brain/${"a".repeat(300)}.md`,
    `${base}/brain/${"d/".repeat(12)}a.md`,
    `projects/${OTHER}/brain/a.md`,
    "brain/founder.md",
  ])("rejects %j", async (path) => {
    const root = await workspace();
    for (const attempt of [
      () => create(root, path),
      () => readDocument(root, scope, path),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "invalid_path" });
    }
  });

  it("rejects links in any component, hard links and folders", async () => {
    const root = await workspace();
    const outside = await tempFolder();
    await put(outside, "secret.md", "secret");
    const brain = join(root, base, "brain");
    await symlink(join(outside, "secret.md"), join(brain, "link.md"));
    await symlink(outside, join(brain, "folder"));
    await symlink(join(outside, "absent.md"), join(brain, "dangling.md"));
    await link(join(outside, "secret.md"), join(brain, "hard.md"));
    await mkdir(join(brain, "dir.md"));
    for (const name of [
      "link.md",
      "folder/secret.md",
      "dangling.md",
      "hard.md",
      "dir.md",
    ]) {
      const path = `${base}/brain/${name}`;
      for (const attempt of [
        () => readDocument(root, scope, path),
        () => create(root, path),
      ]) {
        await expect(attempt(), name).rejects.toMatchObject({
          code: "unsafe_file",
        });
      }
    }
    expect(await readFile(join(outside, "secret.md"), "utf8")).toBe("secret");
    const scanned = await scanScope(root, scope);
    expect(scanned.entries).toEqual([]);
    expect(scanned.problems.map((p) => p.code)).toEqual(
      Array(4).fill("unsafe_file"),
    );
  });

  it("rejects a linked scope folder", async () => {
    const root = await tempFolder();
    const outside = await tempFolder();
    await put(outside, "brain/a.md", "a");
    await mkdir(join(root, "projects"));
    await symlink(outside, join(root, base));
    await expect(
      readDocument(root, scope, `${base}/brain/a.md`),
    ).rejects.toMatchObject({ code: "unsafe_file" });
    const scanned = await scanScope(root, scope);
    expect(scanned.entries).toEqual([]);
    expect(scanned.problems).not.toEqual([]);
  });

  it("rejects FIFOs and sockets without blocking", async () => {
    const root = await workspace();
    const brain = join(root, base, "brain");
    execFileSync("mkfifo", [join(brain, "pipe.md")]);
    const server = createServer();
    // A relative address keeps within the socket path length limit.
    const previous = process.cwd();
    process.chdir(brain);
    try {
      await new Promise<void>((done) => server.listen("sock.md", done));
    } finally {
      process.chdir(previous);
    }
    try {
      for (const name of ["pipe.md", "sock.md"]) {
        await expect(
          readDocument(root, scope, `${base}/brain/${name}`),
        ).rejects.toMatchObject({ code: "unsafe_file" });
      }
      expect((await scanScope(root, scope)).problems).toHaveLength(2);
    } finally {
      server.close();
    }
  });

  it("treats case and normalization variants as one file", async () => {
    const root = await workspace();
    await create(root, `${base}/brain/Caf\u00e9.md`, "one");
    const variant = `${base}/brain/cafe\u0301.md`;
    expect(await create(root, variant, "two")).toMatchObject({
      ok: false,
      reason: "exists",
    });
    expect((await readDocument(root, scope, variant)).content).toBe("one");
    expect(await readdir(join(root, base, "brain"))).toHaveLength(1);
    await expect(
      readDocument(root, scope, `projects/${PROJECT}/Brain/a.md`),
    ).rejects.toMatchObject({ code: "invalid_path" });
  });

  it.skipIf(process.getuid?.() === 0)(
    "reports unreadable files and folders and carries on",
    async () => {
      const root = await workspace();
      await put(root, `${base}/inbox/a.md`, "a");
      await put(root, `${base}/inbox/b.md`, "b");
      await put(root, `${base}/knowledge/locked/c.md`, "c");
      const locked = [`${base}/inbox/a.md`, `${base}/knowledge/locked`];
      for (const path of locked) await chmod(join(root, path), 0);
      try {
        const scanned = await scanScope(root, scope);
        expect(scanned.entries.map((e) => e.path)).toEqual([
          `${base}/inbox/b.md`,
        ]);
        expect(scanned.problems.map((p) => p.path).sort()).toEqual(locked);
      } finally {
        for (const path of locked) await chmod(join(root, path), 0o700);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0).each(["projects", base])(
    "keeps documents below an unreadable %s from looking missing",
    async (folder) => {
      const root = await workspace();
      await put(root, `${base}/brain/a.md`, "a");
      const known = {
        scope,
        path: `${base}/brain/a.md`,
        revision: revisionOf(Buffer.from("a")),
      };
      await chmod(join(root, folder), 0);
      try {
        const scanned = await scanScope(root, scope);
        expect(scanned.problems.map((p) => [p.path, p.code])).toEqual([
          [folder, "unreadable"],
        ]);
        expect(matchIdentities([known], [scanned]).documents).toMatchObject([
          { status: "conflict", reason: "unreadable" },
        ]);
      } finally {
        await chmod(join(root, folder), 0o700);
      }
    },
  );

  it("bounds file size and scan size explicitly", async () => {
    const root = await workspace();
    const big = "a".repeat(MAX_FILE_BYTES + 1);
    await expect(create(root, `${base}/inbox/a.md`, big)).rejects.toMatchObject(
      { code: "too_large" },
    );
    await put(root, `${base}/inbox/a.md`, big);
    await put(root, `${base}/inbox/b.md`, "b");
    expect((await scanScope(root, scope)).problems[0]?.code).toBe("too_large");
    expect((await scanScope(root, scope, { maxEntries: 1 })).limitReached).toBe(
      true,
    );
  });
});

describe("project folders and unassigned files", () => {
  it("creates private folders, repeatably, keeping files", async () => {
    const root = await workspace();
    await put(root, `${base}/brain/strategy.md`, "keep");
    await ensureProjectFolders(root, PROJECT);
    expect(await readFile(join(root, base, "brain/strategy.md"), "utf8")).toBe(
      "keep",
    );
    expect((await lstat(join(root, base, "inbox"))).mode & 0o777).toBe(0o700);
    expect(await readdir(join(root, base, "inbox"))).toEqual([]);
  });

  it("refuses links, files and bad IDs", async () => {
    const root = await tempFolder();
    await symlink(await tempFolder(), join(root, "projects"));
    await expect(ensureProjectFolders(root, PROJECT)).rejects.toMatchObject({
      code: "unsafe_file",
    });
    const other = await tempFolder();
    await mkdir(join(other, base), { recursive: true });
    await writeFile(join(other, base, "brain"), "");
    await expect(ensureProjectFolders(other, PROJECT)).rejects.toMatchObject({
      code: "unsafe_file",
    });
    await expect(ensureProjectFolders(other, "..")).rejects.toMatchObject({
      code: "invalid_path",
    });
  });

  it("lists unassigned files and never the internal folder", async () => {
    const root = await workspace();
    await put(root, "knowledge/old.md", "old");
    await put(root, `${base}/loose.md`, "loose");
    await put(root, ".founderos/internal.md", "no");
    await put(root, "brain/founder.md", "me");
    await put(root, `${base}/brain/a.md`, "a");
    const paths = (await scanUnassigned(root)).entries.map((e) => e.path);
    expect(paths).toEqual(["knowledge/old.md", `${base}/loose.md`]);
    expect(
      (await scanScope(root, { kind: "owner" })).entries.map((e) => e.path),
    ).toEqual(["brain/founder.md"]);
  });
});
