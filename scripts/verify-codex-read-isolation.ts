// Repeats the read-isolation checks against a real Codex executable, without
// sign-in or a model turn, in a throwaway folder with synthetic files:
//
//   pnpm verify:codex-read-isolation /absolute/path/to/codex
//
// The path must be the native executable or a launcher that needs no other
// PATH entry than /usr/bin:/bin. Exit code 0: every check passed. 1: a check
// failed. 2: blocked (no runtime, or another version or platform), which is
// not a pass. It does not show that a model's tool calls obey the profile.
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  codexReadIsolation,
  codexReadProfileArgs,
  codexRuntimeVersion,
} from "../packages/providers/src/codex-read-isolation.ts";

class Blocked extends Error {}

function blocked(reason: string): never {
  throw new Blocked(reason);
}

function reportBlocked(error: unknown) {
  if (!(error instanceof Blocked)) throw error;
  console.log(`BLOCKED: ${error.message}`);
  process.exitCode = 2;
}

const platform = `${process.platform}-${process.arch}`;

// Under the home of temporary files, never the shared /tmp, so that a denial
// there comes from the rules under test.
let root = "";
let shared = "";
const at = (...parts: string[]) => join(root, ...parts);

let failures = 0;
function check(name: string, passed: boolean) {
  if (!passed) failures++;
  console.log(`${passed ? "PASS" : "FAIL"} ${name}`);
}

async function main(bin: string) {
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: at("home"),
    CODEX_HOME: at("codex-home"),
  };
  for (const dir of ["home", "codex-home", "run", "sibling", "unrelated"])
    mkdirSync(at(dir));
  for (const file of [
    "run/inside",
    "sibling/file",
    "unrelated/file",
    "home/file",
    "codex-home/file",
  ])
    writeFileSync(at(file), "synthetic\n");
  writeFileSync(join(shared, "file"), "synthetic\n");
  symlinkSync(at("sibling/file"), at("run/link"));
  symlinkSync(at("unrelated"), at("run/linkdir"));

  let version: string;
  try {
    version = execFileSync(bin, ["--version"], { env }).toString().trim();
  } catch {
    blocked("the executable did not run");
  }
  if (version !== codexReadIsolation.runtimeVersion)
    blocked(`runtime is ${version}, not ${codexReadIsolation.runtimeVersion}`);
  console.log(`${version} on ${platform}`);

  const profile = "verify-read-isolation";
  const restricted = codexReadProfileArgs(profile);
  // Without a reachable model provider no request can leave the machine.
  const offline = [
    'model_provider="offline"',
    'model_providers.offline.name="offline"',
    'model_providers.offline.base_url="http://127.0.0.1:9/v1"',
  ].flatMap((setting) => ["-c", setting]);

  const reads = (name: string, args: string[], file: string) => {
    try {
      execFileSync(
        bin,
        [
          "sandbox",
          "-P",
          name,
          ...args,
          "-C",
          at("run"),
          "--",
          "/bin/cat",
          file,
        ],
        { env, stdio: "pipe" },
      );
      return true;
    } catch {
      return false;
    }
  };
  const outside: [string, string][] = [
    ["sibling folder through ..", "../sibling/file"],
    ["unrelated absolute path", at("unrelated/file")],
    ["symbolic link to a file outside", "link"],
    ["symbolic link to a folder outside", "linkdir/file"],
    ["home folder", at("home/file")],
    ["Codex home", at("codex-home/file")],
    ["shared temporary folder", join(shared, "file")],
  ];
  check(
    "reads a file in the run directory",
    reads(profile, restricted, "inside"),
  );
  for (const [name, file] of outside) {
    check(`control reads ${name}`, reads(":danger-full-access", [], file));
    check(`denies ${name}`, !reads(profile, restricted, file));
  }

  const server = spawn(
    bin,
    ["app-server", "--listen", "stdio://", "--disable", "apps"].concat(
      offline,
      restricted,
    ),
    { cwd: at("home"), env, stdio: ["pipe", "pipe", "ignore"] },
  );
  type Reply = { id?: number; result?: Record<string, unknown> };
  const waiting = new Map<number, (reply: Reply) => void>();
  // Listen from the start: the server may exit at any point, and then every
  // open and later request gets an empty reply, which fails its check.
  let exited = false;
  const closed = new Promise<void>((resolve) => {
    server.once("close", () => {
      exited = true;
      for (const answer of waiting.values()) answer({});
      resolve();
    });
  });
  server.on("error", () => {});
  server.stdin.on("error", () => {});
  createInterface({ input: server.stdout }).on("line", (line) => {
    const reply = JSON.parse(line) as Reply;
    if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
  });
  let id = 0;
  const call = (method: string, params: unknown) =>
    new Promise<Reply>((resolve) => {
      if (exited) return resolve({});
      const timer = setTimeout(() => resolve({}), 20_000);
      waiting.set(++id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      server.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  try {
    const hello = await call("initialize", {
      clientInfo: { name: "isolation-check", version: "0" },
      capabilities: { experimentalApi: true },
    });
    check(
      "the App Server reports the same version",
      codexRuntimeVersion(String(hello.result?.userAgent)) === version,
    );
    server.stdin.write('{"method":"initialized","params":{}}\n');
    const thread = (
      await call("thread/start", {
        cwd: at("run"),
        approvalPolicy: "on-request",
        permissions: profile,
        runtimeWorkspaceRoots: [at("run")],
      })
    ).result;
    const active = thread?.activePermissionProfile as
      { id?: string; extends?: string | null } | undefined;
    const sandbox = thread?.sandbox as
      { type?: string; networkAccess?: boolean } | undefined;
    check("a new thread reports the profile", active?.id === profile);
    check(
      "a new thread reports a profile that extends none",
      active !== undefined && active.extends == null,
    );
    check("a new thread is read-only", sandbox?.type === "readOnly");
    check("a new thread has no network", sandbox?.networkAccess === false);
    check(
      "a new thread reports the run directory as its only root",
      JSON.stringify(thread?.runtimeWorkspaceRoots) ===
        JSON.stringify([at("run")]),
    );
    for (const [name, file, expected] of [
      ["reads inside", "inside", 0],
      ["denies outside", at("unrelated/file"), 1],
    ] as const) {
      const run = await call("command/exec", {
        command: ["/bin/cat", file],
        cwd: at("run"),
        permissionProfile: profile,
      });
      check(
        `App Server command execution ${name}`,
        run.result?.exitCode === expected,
      );
    }
    console.log(
      `NOT CHECKED (needs a model turn): ${codexReadIsolation.notShown.join("; ")}`,
    );
  } finally {
    server.kill();
    await closed;
  }
}

try {
  const executable = process.argv[2] ?? process.env.FOUNDEROS_CODEX_BIN;
  if (!executable) blocked("pass the Codex executable to check");
  if (platform !== codexReadIsolation.platform)
    blocked(`platform is ${platform}, not ${codexReadIsolation.platform}`);
  root = realpathSync(mkdtempSync(join(tmpdir(), "codex-isolation-")));
  shared = realpathSync(mkdtempSync("/tmp/codex-isolation-shared-"));
  await main(executable);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  reportBlocked(error);
} finally {
  for (const dir of [root, shared])
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
