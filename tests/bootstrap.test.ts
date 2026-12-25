import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

function gitIgnoreStatus(path: string) {
  const result = spawnSync("git", ["check-ignore", "--no-index", "--", path], {
    cwd: repoRoot,
    encoding: "utf8",
  });

  if (result.error) {
    throw result.error;
  }

  return { status: result.status, stderr: result.stderr };
}

describe("source repository ignore rules", () => {
  it.each([
    ".env",
    "apps/web/.env.local",
    "packages/core/.env.test",
    "workspace/brain/strategy.md",
    ".founderos/run.json",
    "data/development.sqlite",
    "backups/database.dump",
  ])("excludes local state at %s", (path) => {
    expect(gitIgnoreStatus(path)).toEqual({ status: 0, stderr: "" });
  });

  it("permits committing .env.example", () => {
    expect(gitIgnoreStatus(".env.example")).toEqual({ status: 1, stderr: "" });
  });
});
