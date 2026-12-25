import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  readDocument,
  renameDocument,
  revisionOf,
  writeDocument,
} from "./documents.js";
import { parseFrontMatter } from "./front-matter.js";
import { withWriteLock } from "./lock.js";
import { TEMP_PREFIX, tempName } from "./paths.js";
import { scanScope } from "./scan.js";
import { base, put, scope, workspace } from "./test-helpers.js";

const path = `${base}/brain/strategy.md`;
const write = (
  root: string,
  content: string,
  expectedRevision: string | null,
) => writeDocument({ root, scope, path, content, expectedRevision });
const rev = (text: string) => revisionOf(Buffer.from(text));

describe("writeDocument", () => {
  it("creates, edits, and reports stale edits without overwriting", async () => {
    const root = await workspace();
    expect(await write(root, "one", null)).toMatchObject({
      ok: true,
      revision: rev("one"),
    });
    expect(await write(root, "two", rev("one"))).toMatchObject({ ok: true });
    const stale = { ok: false, reason: "stale", currentRevision: rev("two") };
    expect(await write(root, "three", rev("one"))).toEqual(stale);
    expect(await write(root, "three", null)).toEqual({
      ...stale,
      reason: "exists",
    });
    expect(await readFile(join(root, path), "utf8")).toBe("two");
    expect(await readdir(join(root, base, "brain"))).toEqual(["strategy.md"]);
  });

  it("reports a missing file as a conflict", async () => {
    const root = await workspace();
    expect(await write(root, "x", rev("gone"))).toEqual({
      ok: false,
      reason: "stale",
      currentRevision: null,
    });
  });

  it("lets exactly one of concurrent edits and creates win", async () => {
    const root = await workspace();
    for (const expected of [null, "winner"]) {
      const current = expected
        ? (await readDocument(root, scope, path)).revision
        : null;
      const results = await Promise.all(
        ["a", "b", "c", "d"].map((text) =>
          write(root, `${text}${expected}`, current),
        ),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
    }
  });

  it("does not replace a file created just before the replace", async () => {
    const root = await workspace();
    const result = await writeDocument(
      { root, scope, path, content: "app", expectedRevision: null },
      { beforeReplace: () => put(root, path, "outside") },
    );
    expect(result).toEqual({
      ok: false,
      reason: "exists",
      currentRevision: rev("outside"),
    });
    expect(await readFile(join(root, path), "utf8")).toBe("outside");
  });

  it("checks the revision again before replacing", async () => {
    const root = await workspace();
    await put(root, path, "one");
    const result = await writeDocument(
      { root, scope, path, content: "app", expectedRevision: rev("one") },
      { beforeRecheck: () => put(root, path, "outside") },
    );
    expect(result).toMatchObject({ ok: false, reason: "stale" });
    expect(await readFile(join(root, path), "utf8")).toBe("outside");
  });

  it("keeps the file mode on edit", async () => {
    const root = await workspace();
    await put(root, path, "one");
    await chmod(join(root, path), 0o640);
    await write(root, "two", rev("one"));
    expect((await lstat(join(root, path))).mode & 0o777).toBe(0o640);
  });

  it("removes its own leftover name, so the file can still move", async () => {
    const root = await workspace();
    await put(root, path, "one");
    const leftover = join(root, base, "brain", tempName(randomUUID()));
    await link(join(root, path), leftover);
    const to = `${base}/knowledge/moved.md`;
    expect(
      await renameDocument({
        root,
        scope,
        from: path,
        to,
        expectedRevision: rev("one"),
      }),
    ).toMatchObject({ ok: true });
    expect((await readDocument(root, scope, to)).content).toBe("one");
    expect(await readdir(join(root, base, "brain"))).toEqual([]);
  });

  it("keeps refusing other hard links", async () => {
    const root = await workspace();
    await put(root, path, "one");
    const other = join(root, base, "brain", `${TEMP_PREFIX}mine`);
    await link(join(root, path), other);
    await expect(readDocument(root, scope, path)).rejects.toMatchObject({
      code: "unsafe_file",
    });
    expect((await lstat(other)).nlink).toBe(2);
  });

  it("waits for a writer in another process, and survives its crash", async () => {
    const root = await workspace();
    await withWriteLock(root, async () => {});
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(${JSON.stringify(join(root, ".founderos/write.lock"))});
         db.exec("BEGIN EXCLUSIVE");
         process.stdout.write("held");
         setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise((resolve) => child.stdout.once("data", resolve));
    let settled = false;
    const pending = write(root, "x", null).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    child.kill("SIGKILL");
    expect(await pending).toMatchObject({ ok: true });
  });

  it("copes with what a crash leaves behind", async () => {
    const root = await workspace();
    await put(root, path, "one");
    await put(root, `${base}/brain/${TEMP_PREFIX}partial`, "half");
    await link(
      join(root, path),
      join(root, base, "brain", tempName(randomUUID())),
    );
    expect((await readDocument(root, scope, path)).content).toBe("one");
    const scanned = await scanScope(root, scope);
    expect(scanned.entries.map((e) => e.path)).toEqual([path]);
    expect(scanned.problems).toEqual([]);
    expect(await write(root, "two", rev("one"))).toMatchObject({ ok: true });
  });

  it("preserves bytes and never replaces invalid UTF-8", async () => {
    const root = await workspace();
    const original =
      '\uFEFF---\r\ncustom:  { a: 1 }\r\nid: "d-1"\r\n---\r\nText';
    await put(root, path, original);
    const read = await readDocument(root, scope, path);
    expect(read.content).toBe(original);
    expect(read.frontMatter).toEqual({ ok: true, frontMatter: { id: "d-1" } });
    await write(root, `${read.content}!`, read.revision);
    expect(await readFile(join(root, path))).toEqual(
      Buffer.from(`${original}!`),
    );
    await put(root, path, Buffer.from([0x61, 0xff]));
    await expect(readDocument(root, scope, path)).rejects.toMatchObject({
      code: "invalid_utf8",
    });
    await expect(write(root, "\ud800", null)).rejects.toMatchObject({
      code: "invalid_utf8",
    });
  });

  it("edits the owner profile in the owner scope", async () => {
    const root = await workspace();
    expect(
      await writeDocument({
        root,
        scope: { kind: "owner" },
        path: "brain/founder.md",
        content: "me",
        expectedRevision: null,
      }),
    ).toMatchObject({ ok: true });
  });
});

describe("renameDocument", () => {
  const to = `${base}/knowledge/plan.md`;
  const move = (root: string, target = to, expectedRevision = rev("one")) =>
    renameDocument({ root, scope, from: path, to: target, expectedRevision });

  it("moves within the scope and never replaces", async () => {
    const root = await workspace();
    await put(root, path, "one");
    await put(root, to, "taken");
    expect(await move(root)).toEqual({
      ok: false,
      reason: "exists",
      currentRevision: rev("taken"),
    });
    expect(await move(root, to, rev("old"))).toMatchObject({ reason: "stale" });
    await expect(move(root, "knowledge/plan.md")).rejects.toMatchObject({
      code: "invalid_path",
    });
    const free = `${base}/knowledge/free.md`;
    expect(await move(root, free)).toMatchObject({ ok: true, path: free });
    expect(await readFile(join(root, free), "utf8")).toBe("one");
    expect(await readdir(join(root, base, "brain"))).toEqual([]);
  });

  it("changes only the spelling of a name", async () => {
    const root = await workspace();
    await put(root, path, "one");
    const upper = `${base}/brain/Strategy.md`;
    expect(await move(root, upper)).toMatchObject({ ok: true, path: upper });
    expect(await readdir(join(root, base, "brain"))).toEqual(["Strategy.md"]);
  });

  it("finishes an interrupted rename when asked again", async () => {
    const root = await workspace();
    await put(root, path, "one");
    await link(join(root, path), join(root, to));
    await expect(readDocument(root, scope, to)).rejects.toMatchObject({
      code: "unsafe_file",
    });
    expect(await move(root)).toMatchObject({ ok: true, path: to });
    expect((await readDocument(root, scope, to)).content).toBe("one");
  });
});

describe("front matter", () => {
  it("reads the ID and title", () => {
    const block = `---
id: abc
title: 'It''s here' # note
extra:
  - nested: true
---
body`;
    expect(parseFrontMatter(block)).toEqual({
      ok: true,
      frontMatter: { id: "abc", title: "It's here" },
    });
    expect(parseFrontMatter('---\ntitle: "no\\te"\n---\n')).toEqual({
      ok: true,
      frontMatter: { title: "no\te" },
    });
  });

  it.each([
    "tags: work",
    "tags: [a, 'b, c']",
    "tags:\n- a\n- b",
    "status: [draft]",
    "kind: >\n  folded\n  text",
    "extra: [broken",
    "kind: a\nkind: b",
  ])("keeps the ID and title beside %j", async (line) => {
    const content = `---\nid: stable\n${line}\ntitle: Page\n---\n`;
    expect(parseFrontMatter(content)).toEqual({
      ok: true,
      frontMatter: { id: "stable", title: "Page" },
    });
    const root = await workspace();
    await put(root, path, content);
    const scanned = await scanScope(root, scope);
    expect(scanned.problems).toEqual([]);
    expect(scanned.entries).toMatchObject([{ path, id: "stable" }]);
  });

  it.each(["null", "~", '""', "''", "", "null # none"])(
    "reads id %j as no ID",
    (id) => {
      expect(parseFrontMatter(`---\nid: ${id}\n---\n`)).toEqual({
        ok: true,
        frontMatter: {},
      });
    },
  );

  it.each([
    "---\nid: a\n",
    "---\nid: a\nid: b\n---\n",
    "---\nid: ../x\n---\n",
    "---\ntitle: |\n  x\n---\n",
    "---\nid: [a]\n---\n",
    "---\nid:\n- a\n---\n",
    "---\nid: a\n  b\n---\n",
    "---\nid:bad\n---\n",
    "---\ntitle: a\ntitle: b\n---\n",
    "---\njust text\n---\n",
    "---\nid: a\nextra:no-space\n---\n",
  ])("reports %j as a problem", async (content) => {
    expect(parseFrontMatter(content)).toMatchObject({ ok: false });
    const root = await workspace();
    await put(root, path, content);
    const scanned = await scanScope(root, scope);
    expect(scanned.problems[0]?.code).toBe("front_matter");
    expect(scanned.entries).toHaveLength(1);
  });
});

describe("front matter line separators", () => {
  it("are refused at once, however much white space precedes them", () => {
    const content = `---\nx:${" ".repeat(16_000)}x\u2028\n---\n`;
    // Trying every space again took most of a second for each.
    for (let round = 0; round < 50; round += 1)
      expect(parseFrontMatter(content).ok).toBe(false);
  });
});
