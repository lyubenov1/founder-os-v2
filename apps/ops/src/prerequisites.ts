import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { repoRoot } from "./env-file.js";
import type { Check } from "./report.js";

const run = promisify(execFile);

/** Runs a fixed executable with an argument array, never through a shell. */
async function version(command: string, args: string[]) {
  try {
    const { stdout } = await run(command, args, {
      timeout: 15_000,
      cwd: repoRoot,
      ...(command === "docker" && {
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      }),
    });
    return stdout.trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "not_installed" : "failed";
  }
}

export async function pinnedVersions(root = repoRoot) {
  const manifest = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ) as { packageManager?: string };
  return {
    node: (await readFile(join(root, ".node-version"), "utf8")).trim(),
    pnpm: versionIn(manifest.packageManager ?? "") ?? "unknown",
  };
}

/** Extracts the first dotted version number from command output. */
export function versionIn(output: string) {
  return /\d+\.\d+(?:\.\d+)?/.exec(output)?.[0];
}

export function pnpmFromUserAgent(userAgent: string | undefined) {
  return /\bpnpm\/(\d+\.\d+\.\d+)/.exec(userAgent ?? "")?.[1];
}

/** Linux only: elsewhere the engine runs in a virtual machine of its own. */
export function exposesLoopbackPorts(
  engine: string,
  platform: NodeJS.Platform = process.platform,
) {
  return platform === "linux" && olderThan(engine, 28);
}

/** Whether a version is older than the first one that works. */
export function olderThan(version: string, major: number, minor = 0) {
  const [ownMajor = 0, ownMinor = 0] = version.split(".").map(Number);
  return ownMajor < major || (ownMajor === major && ownMinor < minor);
}

/**
 * Checks the tools a fresh checkout needs: the pinned Node and pnpm, Git, and
 * a running Docker Engine with Compose. The test database's health check sets
 * the oldest versions.
 */
export async function checkPrerequisites(): Promise<Check[]> {
  const pinned = await pinnedVersions();
  const group = "Runtime";
  const checks: Check[] = [];

  const node = process.versions.node;
  checks.push(
    node === pinned.node
      ? { group, name: "Node.js", status: "ok", detail: node }
      : {
          group,
          name: "Node.js",
          status: "fail",
          detail: `${node} is running; the checkout pins ${pinned.node}.`,
          action: `Install Node.js ${pinned.node} (see .node-version) and put it first on your PATH.`,
        },
  );

  // pnpm reports its version to scripts it runs; fall back to asking it.
  const pnpm =
    pnpmFromUserAgent(process.env.npm_config_user_agent) ??
    versionIn(await version("pnpm", ["--version"]));
  checks.push(
    pnpm === pinned.pnpm
      ? { group, name: "pnpm", status: "ok", detail: pnpm }
      : {
          group,
          name: "pnpm",
          status: "fail",
          detail: `${pnpm ?? "Not found"}; the checkout pins ${pinned.pnpm}.`,
          action: "Run corepack enable in this checkout.",
        },
  );

  const git = await version("git", ["--version"]);
  checks.push(
    versionIn(git)
      ? { group, name: "Git", status: "ok", detail: versionIn(git)! }
      : {
          group,
          name: "Git",
          status: "fail",
          detail: "Not found.",
          action: "Install Git.",
        },
  );

  const docker = await version("docker", [
    "version",
    "--format",
    "{{.Server.Version}}",
  ]);
  if (docker === "not_installed") {
    checks.push({
      group,
      name: "Docker",
      status: "fail",
      detail: "Not found.",
      action:
        "Install Docker Desktop or another Docker Engine with Compose 2.24 or later.",
    });
  } else if (!versionIn(docker)) {
    checks.push({
      group,
      name: "Docker",
      status: "fail",
      detail: "The Docker Engine is not responding.",
      action: "Start Docker Desktop or the Docker Engine, then rerun.",
    });
  } else {
    const engine = versionIn(docker)!;
    checks.push(
      exposesLoopbackPorts(engine)
        ? {
            group,
            name: "Docker",
            status: "fail",
            detail: `Engine ${engine} lets other machines on the network reach ports published on 127.0.0.1.`,
            action: "Update to Docker Engine 28 or later.",
          }
        : olderThan(engine, 25)
          ? {
              group,
              name: "Docker",
              status: "fail",
              detail: `Engine ${engine} is too old.`,
              action: "Update to Docker Engine 25 or later.",
            }
          : { group, name: "Docker", status: "ok", detail: `Engine ${engine}` },
    );
    const compose = versionIn(
      await version("docker", ["compose", "version", "--short"]),
    );
    checks.push(
      compose && !olderThan(compose, 2, 24)
        ? { group, name: "Docker Compose", status: "ok", detail: compose }
        : {
            group,
            name: "Docker Compose",
            status: "fail",
            detail: compose ? `${compose} is too old.` : "Not found.",
            action: "Install Docker Compose 2.24 or later.",
          },
    );
  }
  return checks;
}
