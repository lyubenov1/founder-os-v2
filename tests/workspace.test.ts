import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

type PackageJson = {
  engines?: { node?: string };
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};

function readJson(path: string): PackageJson {
  return JSON.parse(readFileSync(join(repoRoot, path), "utf8")) as PackageJson;
}

function workspaceDirectories() {
  return ["apps", "packages"].flatMap((group) =>
    readdirSync(join(repoRoot, group))
      .filter((name) => !name.startsWith("."))
      .map((name) => `${group}/${name}`)
      .filter((path) => statSync(join(repoRoot, path)).isDirectory()),
  );
}

describe("workspace verification coverage", () => {
  it.each(workspaceDirectories())(
    "%s is a package with a typecheck script",
    (path) => {
      const manifest = readJson(`${path}/package.json`);
      expect(manifest.scripts?.typecheck).toBeTruthy();
    },
  );

  // Loading ESLint and its plugins can take longer than the default limit on a
  // busy machine. The configuration applies by extension; the files need not exist.
  it.each([
    "apps/web/app/page.tsx",
    "apps/worker/src/index.ts",
    "packages/core/src/index.mts",
    "packages/core/src/index.cts",
  ])(
    "applies type-aware lint rules to %s",
    async (path) => {
      const eslint = new ESLint({ cwd: repoRoot });
      const config = (await eslint.calculateConfigForFile(path)) as {
        rules?: Record<string, unknown>;
      };
      const rule = config.rules?.["@typescript-eslint/no-floating-promises"];
      expect(rule).toBeDefined();
      expect([0, "off"]).not.toContain(Array.isArray(rule) ? rule[0] : rule);
    },
    30_000,
  );
});

describe("runtime pins", () => {
  const manifest = readJson("package.json");
  const nodeVersion = readFileSync(
    join(repoRoot, ".node-version"),
    "utf8",
  ).trim();

  it("uses the same Node version in .node-version and engines", () => {
    expect(manifest.engines?.node).toBe(nodeVersion);
  });

  it("uses Node type definitions for the pinned major version", () => {
    const typesMajor = manifest.devDependencies?.["@types/node"]?.split(".")[0];
    expect(typesMajor).toBe(nodeVersion.split(".")[0]);
  });
});
