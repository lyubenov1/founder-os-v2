import { execFileSync } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertRecordable,
  listHistory,
  readRecord,
  readRevision,
  recordRevision,
} from "./history.js";
import { base, OTHER, scope, tempFolder, workspace } from "./test-helpers.js";

// Each test runs many Git processes.
vi.setConfig({ testTimeout: 30_000 });

const path = `${base}/brain/strategy.md`;
const record = (root: string, content: string, at = path) =>
  recordRevision({
    root,
    scope,
    path: at,
    bytes: Buffer.from(content),
    message: "Edit\n{}",
  });

/** The records of the one path. */
const recorded = async (root: string) =>
  (await listHistory(root, scope)).filter((entry) => entry.path === path);

afterEach(() => vi.unstubAllEnvs());

describe("history", () => {
  it("stores exact bytes and lists them by path", async () => {
    const root = await workspace();
    expect(await recorded(root)).toEqual([]);
    const one = "---\nid: doc-1\n---\r\none";
    const first = await record(root, one);
    await record(root, one);
    const moved = `${base}/knowledge/moved.md`;
    const second = await record(root, `${one}!`, moved);
    expect(await recorded(root)).toHaveLength(1);
    expect((await listHistory(root, scope)).map((r) => r.path)).toEqual([
      moved,
      path,
    ]);
    expect(await readRevision(root, scope, first.blob)).toEqual(
      Buffer.from(one),
    );
    expect(await readRevision(root, scope, second.blob)).toEqual(
      Buffer.from(`${one}!`),
    );
    await expect(
      readRevision(root, { kind: "project", projectId: OTHER }, first.blob),
    ).rejects.toMatchObject({ code: "not_found" });
    // Not a recorded blob, and a content hash is no blob ID.
    for (const id of ["0".repeat(40), first.revision]) {
      await expect(readRevision(root, scope, id)).rejects.toMatchObject({
        code: "not_found",
      });
    }
  });

  it.each(["config", "commondir"])(
    "never runs a program named by a planted repository %s",
    async (via) => {
      const root = await workspace();
      const first = await record(root, "one");
      const dir = join(root, ".founderos/history.git");
      const ran = join(root, "ran");
      const program = join(root, "program");
      await writeFile(program, `#!/bin/sh\ntouch '${ran}'\n`);
      await chmod(program, 0o755);
      const git = (...args: string[]) =>
        execFileSync("git", ["--git-dir", dir, ...args])
          .toString()
          .trim();
      const signed = execFileSync(
        "git",
        ["--git-dir", dir, "hash-object", "-t", "commit", "-w", "--stdin"],
        {
          input: git("cat-file", "commit", "refs/heads/history").replace(
            "\n\n",
            "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n",
          ),
        },
      );
      git("update-ref", "refs/heads/history", signed.toString().trim());
      const planted = `[core]\n\trepositoryformatversion = 0\n\tbare = true\n[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${program}\n`;
      if (via === "config") await writeFile(join(dir, "config"), planted);
      else {
        const other = join(root, "other.git");
        execFileSync("cp", ["-R", dir, other]);
        await writeFile(join(other, "config"), planted);
        await writeFile(join(dir, "commondir"), `${other}\n`);
      }
      // The plant works against plain Git, so the check below means something.
      git("log", "-1", "refs/heads/history");
      await access(ran);
      await rm(ran);

      expect(await recorded(root)).toHaveLength(1);
      expect(await readRevision(root, scope, first.blob)).toEqual(
        Buffer.from("one"),
      );
      await record(root, "two");
      expect(await recorded(root)).toHaveLength(2);
      await expect(access(ran)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("records again after an interrupted run", async () => {
    const root = await workspace();
    await record(root, "one");
    const dir = join(root, ".founderos/history.git");
    await writeFile(join(dir, "refs/heads/history.lock"), "");
    await writeFile(join(dir, "HEAD.lock"), "");
    await writeFile(join(root, ".founderos/history-index-old"), "");
    await writeFile(join(root, ".founderos/history-index-old.lock"), "");
    await record(root, "two");
    expect(await recorded(root)).toHaveLength(2);
    expect((await readdir(join(root, ".founderos"))).sort()).toEqual([
      ".gitignore",
      "history.git",
      "write.lock",
    ]);
  });

  it("leaves an enclosing repository and hostile settings alone", async () => {
    const owner = await tempFolder();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", owner, ...args]).toString();
    git("init", "--quiet");
    const root = join(owner, "workspace");
    await mkdir(root);
    await workspace(root);
    const hooks = join(owner, "hooks");
    await mkdir(hooks);
    const trap = join(owner, "ran");
    await writeFile(
      join(hooks, "reference-transaction"),
      `#!/bin/sh\ntouch '${trap}'\nexit 1\n`,
      { mode: 0o755 },
    );
    const config = join(owner, "hostile.config");
    await writeFile(
      config,
      `[core]\n\thooksPath = ${hooks}\n\tautocrlf = true\n[commit]\n\tgpgSign = true\n`,
    );
    const before = await readdir(join(owner, ".git"), { recursive: true });
    for (const [name, value] of Object.entries({
      GIT_DIR: join(owner, ".git"),
      GIT_WORK_TREE: owner,
      GIT_INDEX_FILE: join(owner, ".git/index"),
      GIT_OBJECT_DIRECTORY: join(owner, ".git/objects"),
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_PARAMETERS: `'core.hooksPath=${hooks}'`,
      GIT_AUTHOR_NAME: "Someone",
      HOME: owner,
    })) {
      vi.stubEnv(name, value);
    }
    const { blob } = await record(root, "a\r\nb");
    expect(await readRevision(root, scope, blob)).toEqual(
      Buffer.from("a\r\nb"),
    );
    vi.unstubAllEnvs();
    expect(await readdir(join(owner, ".git"), { recursive: true })).toEqual(
      before,
    );
    await expect(readdir(owner)).resolves.not.toContain("ran");
    await writeFile(join(root, ".founderos/history-index-left"), "");
    expect(git("status", "--porcelain", "-uall")).not.toContain(".founderos");
    const author = execFileSync("git", [
      `--git-dir=${join(root, ".founderos/history.git")}`,
      "log",
      "--format=%an",
      "history",
    ]).toString();
    expect(author).toBe("FounderOS\n");
    await rm(hooks, { recursive: true });
  });

  it("refuses a path outside the scope", async () => {
    const root = await workspace();
    await expect(record(root, "x", "knowledge/a.md")).rejects.toMatchObject({
      code: "invalid_path",
    });
  });
});

describe("reading one record", () => {
  const objectFile = (root: string, id: string) =>
    join(root, ".founderos/history.git/objects", id.slice(0, 2), id.slice(2));

  it("gives nothing for a missing or damaged revision", async () => {
    const root = await workspace();
    await record(root, "one");
    await record(root, "two");
    const [two, one] = await recorded(root);
    await rm(objectFile(root, one!.blob));
    expect(await readRecord(root, one!)).toBeUndefined();
    await rm(objectFile(root, two!.blob));
    await writeFile(objectFile(root, two!.blob), "not an object");
    expect(await readRecord(root, two!)).toBeUndefined();
  });

  it("gives nothing for a record whose bytes differ from it", async () => {
    const root = await workspace();
    await record(root, "one");
    const [one] = await recorded(root);
    const other = { ...one!, revision: "0".repeat(64) };
    expect(await readRecord(root, other)).toBeUndefined();
    expect(await readRecord(root, one!)).toEqual(Buffer.from("one"));
  });

  it("still fails when the history cannot be read at all", async () => {
    const root = await workspace();
    await record(root, "one");
    const [one] = await recorded(root);
    vi.stubEnv("PATH", "");
    await expect(readRecord(root, one!)).rejects.toMatchObject({
      code: "history",
    });
    vi.unstubAllEnvs();
    await rm(objectFile(root, one!.commit));
    await rm(objectFile(root, one!.blob));
    await expect(readRecord(root, one!)).rejects.toMatchObject({
      code: "history",
    });
  });
});

describe("history folders that lead elsewhere", () => {
  it.each([
    "objects",
    "objects/info",
    "objects/pack",
    "objects/ab",
    "refs",
    "refs/heads",
    "refs/other",
    "info",
    "logs",
    "logs/refs",
  ])("refuses a linked %s and writes nothing through it", async (name) => {
    const root = await workspace();
    const { blob } = await record(root, "one");
    const outside = join(await tempFolder(), "target");
    const inner = join(root, ".founderos/history.git", name);
    await mkdir(inner, { recursive: true });
    await rename(inner, outside);
    await symlink(outside, inner);
    // Where a lock left by a crash would be, seen through a linked folder.
    const lock = join(outside, name === "refs" ? "heads" : "", "history.lock");
    await writeFile(lock, "kept");
    const before = await readdir(outside, { recursive: true });

    for (const refused of [
      () => record(root, "two"),
      () => assertRecordable(root, scope, path),
      () => recorded(root),
      () => readRevision(root, scope, blob),
    ]) {
      await expect(refused()).rejects.toMatchObject({ code: "unsafe_file" });
    }
    expect(await readdir(outside, { recursive: true })).toEqual(before);
  });

  it("refuses objects kept in another repository", async () => {
    const other = await workspace();
    await record(other, "other");
    const root = await workspace();
    await record(root, "one");
    const info = join(root, ".founderos/history.git/objects/info");
    await mkdir(info, { recursive: true });
    await writeFile(
      join(info, "alternates"),
      `${join(other, ".founderos/history.git/objects")}\n`,
    );
    for (const refused of [() => record(root, "two"), () => recorded(root)]) {
      await expect(refused()).rejects.toMatchObject({ code: "unsafe_file" });
    }
  });
});

describe("history creation", () => {
  it("creates nothing beside a folder whose name differs only by spelling", async () => {
    const root = await workspace();
    // Distinct from `history.git` on every disk, but folded to the same name.
    const folder = join(root, ".founderos");
    await mkdir(join(folder, "h\u0131story.git"), { recursive: true });
    await expect(record(root, "one")).rejects.toMatchObject({
      code: "unsafe_file",
    });
    expect(await readdir(folder)).not.toContain("history.git");
    expect(await recorded(root)).toEqual([]);
  });

  it("shows a reader nothing until it is complete", async () => {
    const root = await workspace();
    const bin = await tempFolder();
    const real = execFileSync("which", ["git"]).toString().trim();
    // A git whose `init` takes a while, so a reader arrives during it.
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" init "*) sleep 1;; esac\nexec "${real}" "$@"\n`,
    );
    await chmod(join(bin, "git"), 0o700);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    let done = false;
    const writing = record(root, "one").finally(() => (done = true));
    while (!done) {
      const found = await recorded(root);
      expect(found.length).toBeLessThanOrEqual(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await writing;
    expect(await recorded(root)).toHaveLength(1);
  }, 20_000);
});

describe("a history from someone else", () => {
  it("leaves out commits that hold no valid record, and says so", async () => {
    const root = await workspace();
    await record(root, "one");
    const git = (...args: string[]) =>
      execFileSync("git", [
        ...["--git-dir", join(root, ".founderos", "history.git")],
        ...["-c", "user.name=x", "-c", "user.email=x@example.com"],
        ...args,
      ])
        .toString()
        .trim();
    const ref = "refs/heads/history";
    const valid = git("rev-parse", ref);
    for (const message of ["not json", "null", '{"path":1}']) {
      const tree = `${ref}^{tree}`;
      const planted = git("commit-tree", tree, "-p", ref, "-m", message);
      git("update-ref", ref, planted);
    }
    // A valid record with a date no `Date` can hold.
    const dated = execFileSync(
      "git",
      [
        ...["--git-dir", join(root, ".founderos", "history.git")],
        ...["hash-object", "-t", "commit", "-w", "--stdin"],
      ],
      {
        input: git("cat-file", "commit", valid)
          .replace(/^(committer .*>) \d+/m, "$1 99999999999999")
          .replace(/^tree/, `parent ${git("rev-parse", ref)}\ntree`)
          .replace(/^(parent .*\n)(tree .*\n)/, "$2$1"),
      },
    );
    git("update-ref", ref, dated.toString().trim());
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await recorded(root)).toHaveLength(1);
      expect(log.mock.calls).toEqual([
        ["History: 4 commits hold no valid record."],
      ]);
      await record(root, "two");
      expect(await recorded(root)).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });
});
