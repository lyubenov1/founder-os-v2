import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { expect, it } from "vitest";
import { ensureEnvFile, quoteEnvValue, UsageError } from "../src/env-file.js";

it("creates private workspace settings, never slot names, ports or DB passwords", async () => {
  const root = await mkdtemp(join(tmpdir(), "founderos-env-"));
  try {
    const results = await Promise.all([
      ensureEnvFile("/tmp/Workspace A", root),
      ensureEnvFile("/tmp/Workspace B", root),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const path = join(root, ".env");
    const first = await readFile(path, "utf8");
    expect(first.match(/^FOUNDEROS_WORKSPACE_DIR=/gm)).toHaveLength(1);
    expect(parseEnv(first)).toEqual({
      FOUNDEROS_WORKSPACE_DIR: results[0]
        ? "/tmp/Workspace A"
        : "/tmp/Workspace B",
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await ensureEnvFile("/tmp/Move", root)).toBe(false);
    expect(await readFile(path, "utf8")).toBe(first);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("quotes workspace paths only when needed", () => {
  expect(quoteEnvValue("/a/b-c")).toBe("/a/b-c");
  expect(quoteEnvValue("/a b/#c")).toBe('"/a b/#c"');
});

it.each(["/a/$HOME", '/a"b', "/a\\b", "/a\nb", "/a'b"])(
  "refuses ambiguous workspace settings %j",
  (value) => expect(() => quoteEnvValue(value)).toThrow(UsageError),
);
