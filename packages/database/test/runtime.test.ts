import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  assertLocalWorkspace,
  cleanLocalEnv,
  localProcessEnv,
  openRuntime,
  readLocalSettings,
  requirePublishedPort,
  RuntimeError,
} from "../src/runtime.js";

it("scrubs all inherited resource selectors while retaining product settings", () => {
  expect(
    cleanLocalEnv({
      DOCKER_CONTEXT: "foreign",
      DOCKER_HOST: "tcp://example.invalid:2375",
      COMPOSE_PROJECT_NAME: "foreign",
      COMPOSE_FILE: "foreign.yml",
      FOUNDEROS_DB_PORT: "1",
      FOUNDEROS_TEST_DB_PORT: "1",
      PGHOST: "foreign",
      FOUNDEROS_DB_PASSWORD: "foreign",
      FOUNDEROS_WEB_PORT: "1",
      DATABASE_URL: "foreign",
      FOUNDEROS_WORKSPACE_DIR: "/foreign",
      FOUNDEROS_FIXTURE_PROVIDER: "1",
    }),
  ).toEqual({ FOUNDEROS_FIXTURE_PROVIDER: "1" });
});

it("loads app defaults from .env without overriding the shell or accepting resource selectors", async () => {
  const root = await mkdtemp(join(tmpdir(), "founderos-runtime-env-"));
  try {
    await writeFile(
      join(root, ".env"),
      [
        "FOUNDEROS_FIXTURE_PROVIDER=from-file",
        "FOUNDEROS_CHAT_LIVE_PROVIDERS=from-file",
        "FOUNDEROS_DB_PORT=1",
      ].join("\n"),
    );
    expect(
      await localProcessEnv(root, {
        FOUNDEROS_FIXTURE_PROVIDER: "from-shell",
        FOUNDEROS_WEB_PORT: "1",
      }),
    ).toEqual({
      FOUNDEROS_FIXTURE_PROVIDER: "from-shell",
      FOUNDEROS_CHAT_LIVE_PROVIDERS: "from-file",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("missing read-only state stays missing; symlinked state and settings are refused", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "founderos-runtime-")),
  );
  try {
    expect(await openRuntime({ root })).toBeUndefined();
    expect(await readLocalSettings(root)).toBeUndefined();
    expect(await readdir(root)).toEqual([]);
    await mkdir(join(root, "foreign"));
    await writeFile(
      join(root, "foreign", "settings"),
      "FOUNDEROS_WORKSPACE_DIR=/foreign\n",
    );
    await symlink(join(root, "foreign"), join(root, ".founderos"));
    await symlink(join(root, "foreign", "settings"), join(root, ".env"));
    await expect(openRuntime({ root, create: true })).rejects.toThrow(
      /private directory/,
    );
    await expect(readLocalSettings(root)).rejects.toThrow();
    expect(await readdir(join(root, "foreign"))).toEqual(["settings"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses a workspace reached through a symlink, including a missing leaf", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "founderos-runtime-")),
  );
  try {
    await mkdir(join(root, "foreign"));
    await symlink(join(root, "foreign"), join(root, "link"));
    await expect(
      assertLocalWorkspace(join(root, "link", "new")),
    ).rejects.toThrow(/symlink/);
    expect(await assertLocalWorkspace(join(root, "new"))).toBe(
      join(root, "new"),
    );
    expect(await readdir(join(root, "foreign"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Puts a stand-in Docker client first on PATH; info answers only when `answers`. */
async function fakeDocker(root: string, answers: boolean, cases = "") {
  const bin = join(root, "bin");
  const socketPath = join(root, "docker.sock");
  await mkdir(join(root, ".founderos", "runtime"), {
    recursive: true,
    mode: 0o700,
  });
  await mkdir(bin);
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh
case "$*" in
  context*) echo "unix://${socketPath}" ;;
  *info*) [ "${answers}" = true ] || { echo "Cannot connect: secret-detail" >&2; exit 1; }; echo daemon-0123456789 ;;
  ${cases}
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  return { socketPath, restore: () => (process.env.PATH = path) };
}

const notRunning = /^Docker is not reachable\. Start Docker/;
const unexpected =
  /^Docker did not answer as expected\. Check that Docker is running and that this account may use it\.$/;

it.each([
  ["a missing socket", "missing", notRunning],
  ["a refused connection", "refused", notRunning],
  ["permission denied on the socket", "denied", unexpected],
  ["an error answered by the daemon", "error", unexpected],
  [
    "an ownership mismatch",
    "foreign",
    /^Runtime receipt is invalid or belongs to a different checkout or daemon\.$/,
  ],
])("reports %s without driver details", async (_, mode, message) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "founderos-runtime-")),
  );
  const server = createServer();
  const docker = await fakeDocker(root, mode === "foreign");
  try {
    if (mode === "refused") {
      // A listener killed without cleanup leaves a socket that refuses connections.
      const child = spawn(process.execPath, [
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(docker.socketPath)}, () => console.log("ready"))`,
      ]);
      await once(child.stdout, "data");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    } else if (mode !== "missing") {
      await new Promise<void>((done) => server.listen(docker.socketPath, done));
    }
    if (mode === "denied") await chmod(docker.socketPath, 0);
    if (mode === "foreign")
      await writeFile(
        join(root, ".founderos", "runtime", "daemon-0123456789.json"),
        JSON.stringify({ version: 1, scope: "other" }),
      );
    const error = await openRuntime({ root }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(RuntimeError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toMatch(/secret|\/|ENOENT|EACCES/);
  } finally {
    docker.restore();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([true, false])(
  "warns about another daemon's record only when one exists (%s)",
  async (other) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "founderos-runtime-")),
    );
    const server = createServer();
    const docker = await fakeDocker(root, true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await new Promise<void>((done) => server.listen(docker.socketPath, done));
      if (other)
        await writeFile(
          join(root, ".founderos", "runtime", "daemon-other.json"),
          "{}",
          { mode: 0o600 },
        );
      // The stand-in refuses every later Docker call, so only the record is made.
      await openRuntime({ root, create: true }).catch(() => undefined);
      expect(await readdir(join(root, ".founderos", "runtime"))).toContain(
        "daemon-0123456789.json",
      );
      const warnings = warn.mock.calls.map(([text]) => String(text));
      expect(warnings.some((text) => /another Docker daemon/.test(text))).toBe(
        other,
      );
      expect(warnings.join("")).not.toMatch(/daemon-|\//);
    } finally {
      warn.mockRestore();
      docker.restore();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

/** A checkout with a real receipt, made against the stand-in daemon. */
async function recorded(
  check: (checkout: { root: string; path: string }) => Promise<void>,
) {
  const parent = await realpath(
    await mkdtemp(join(tmpdir(), "founderos-runtime-")),
  );
  const root = join(parent, "checkout");
  await mkdir(root);
  const server = createServer();
  const docker = await fakeDocker(parent, true);
  try {
    await new Promise<void>((done) => server.listen(docker.socketPath, done));
    await openRuntime({ root, create: true });
    await check({
      root,
      path: join(root, ".founderos", "runtime", "daemon-0123456789.json"),
    });
  } finally {
    docker.restore();
    server.close();
    await rm(parent, { recursive: true, force: true });
  }
}

/** Rewrites one recorded field, as if the receipt had been made elsewhere. */
async function rewrite(
  path: string,
  change: (receipt: { scope: string; daemon: string }) => void,
) {
  const receipt = JSON.parse(await readFile(path, "utf8")) as {
    scope: string;
    daemon: string;
  };
  change(receipt);
  await writeFile(path, JSON.stringify(receipt));
}

it("ends an image download that takes longer than its limit", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "founderos-runtime-")),
  );
  const server = createServer();
  // The image is not there yet, and its download never ends.
  const docker = await fakeDocker(
    root,
    true,
    `*" image pull "*) echo $$ > "${join(root, "pull.pid")}"; exec sleep 60 ;;
  *" config --images"*) echo "example/db@sha256:${"0".repeat(64)}" ;;
  *" ps "*|*" volume ls "*|*" network ls "*) ;;`,
  );
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await new Promise<void>((done) => server.listen(docker.socketPath, done));
    const runtime = await openRuntime({ root, create: true, imagePullMs: 500 });
    await expect(
      runtime!.exclusive("dev", () => runtime!.start("dev")),
    ).rejects.toThrow(/^Could not download the database image\./);
    const pid = Number(await readFile(join(root, "pull.pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    log.mockRestore();
    docker.restore();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

const foreign =
  /^Runtime receipt is invalid or belongs to a different checkout or daemon\.$/;

it("accepts its receipt after the device number changed, and leaves it as it is", async () => {
  await recorded(async ({ root, path }) => {
    const { webPort } = (await openRuntime({ root }))!;
    await rewrite(path, (receipt) => {
      const scope = JSON.parse(receipt.scope) as string[];
      scope[2] = String(Number(scope[2]) + 1);
      receipt.scope = JSON.stringify(scope);
    });
    const before = await readFile(path, "utf8");
    expect((await openRuntime({ root, create: true }))?.webPort).toBe(webPort);
    expect(await readFile(path, "utf8")).toBe(before);
  });
});

it.each<[string, (scope: unknown[]) => unknown]>([
  ["another checkout path", ([, ...rest]) => ["/other", ...rest]],
  ["another owner path", ([a, , ...rest]) => [a, "/other", ...rest]],
  ["another inode", ([a, b, device]) => [a, b, device, "1"]],
  ["no inode", (scope) => scope.slice(0, 3)],
  ["an extra part", (scope) => [...scope, "1"]],
  ["no device number", ([a, b, , inode]) => [a, b, "", inode]],
  ["a device that is not a number", ([a, b, , inode]) => [a, b, "x1", inode]],
  ["a device of another type", ([a, b, , inode]) => [a, b, 1, inode]],
  ["a scope that is not a list", () => null],
])("refuses a receipt with %s", async (_, change) => {
  await recorded(async ({ root, path }) => {
    await rewrite(path, (receipt) => {
      receipt.scope = JSON.stringify(
        change(JSON.parse(receipt.scope) as unknown[]),
      );
    });
    await expect(openRuntime({ root })).rejects.toThrow(foreign);
  });
});

it("refuses a receipt of another daemon", async () => {
  await recorded(async ({ root, path }) => {
    await rewrite(path, (receipt) => {
      receipt.daemon = "daemon-9876543210";
    });
    await expect(openRuntime({ root })).rejects.toThrow(foreign);
  });
});

it("refuses a copied checkout, also at the original's path, and takes the original back", async () => {
  await recorded(async ({ root }) => {
    const copy = `${root}-copy`;
    await cp(root, copy, { recursive: true });
    await expect(openRuntime({ root: copy })).rejects.toThrow(foreign);
    await rename(root, `${root}-original`);
    await rename(copy, root);
    await expect(openRuntime({ root })).rejects.toThrow(foreign);
    await rename(root, copy);
    await rename(`${root}-original`, root);
    expect(await openRuntime({ root })).toBeDefined();
  });
});

describe("the published port of a started database", () => {
  type Ports = Record<string, { HostIp: string; HostPort: string }[] | null>;
  const bound = (HostPort: string, HostIp = "127.0.0.1"): Ports => ({
    "5432/tcp": [{ HostIp, HostPort }],
  });
  const empty: Ports = { "5432/tcp": [] };
  /** Answers in turn, the last one for good. Port 15000 is the right one. */
  async function check(answers: [Ports | undefined, boolean][], limit = 5_000) {
    let looks = 0;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const result = await requirePublishedPort(
      async () => {
        await delay(20);
        const [Ports, Running] =
          answers[Math.min(looks++, answers.length - 1)]!;
        return {
          State: { Running, Paused: false, Restarting: false },
          NetworkSettings: { Ports, Networks: {} },
        };
      },
      (ports) =>
        JSON.stringify(ports) === JSON.stringify(bound("15000"))
          ? 15_000
          : undefined,
      limit,
    ).then(
      () => "published",
      (error: Error) => error.message,
    );
    const logged = log.mock.calls.flat();
    log.mockRestore();
    return { looks, result, logged };
  }

  it("is taken at the first look without a word", async () => {
    expect(await check([[bound("15000"), true]])).toEqual({
      looks: 1,
      result: "published",
      logged: [],
    });
  });

  it("is looked for again while its list is empty, and the wait is written once", async () => {
    const { looks, result, logged } = await check([
      [empty, true],
      [empty, true],
      [bound("15000"), true],
    ]);
    expect([looks, result]).toEqual([3, "published"]);
    expect(logged).toEqual([
      expect.stringMatching(
        /^Docker reported the database port only after \d\.\d s\.$/,
      ),
    ]);
  });

  it("is refused with the time waited when its list stays empty", async () => {
    const { looks, result, logged } = await check([[empty, true]], 600);
    expect(looks).toBeGreaterThan(1);
    expect(result).toMatch(
      /binding after \d\.\d s\. It reported \{"5432\/tcp":\[\]\} for a container that is running\.$/,
    );
    expect(logged).toEqual([]);
  });

  it("is looked for again although the first look took longer than the limit", async () => {
    expect((await check([[empty, true]], 10)).looks).toBe(2);
  });

  it.each<[string, Ports | undefined, boolean]>([
    ["another port", bound("15001"), true],
    ["another address", bound("15000", "0.0.0.0"), true],
    ["a foreign entry", { "80/tcp": [] }, true],
    ["a second entry", { ...empty, "80/tcp": [] }, true],
    ["an entry without a list", { "5432/tcp": null }, true],
    ["no entry", {}, true],
    ["no ports", undefined, true],
    ["a stopped container", empty, false],
    ["a stopped container with its port", bound("15000"), false],
  ])("is refused at once for %s", async (_, ports, running) => {
    const { looks, result } = await check([[ports, running]]);
    expect(looks).toBe(1);
    expect(result).toContain(
      `loopback binding. It reported ${JSON.stringify(ports)} for a container that is ${running ? "running" : "not running"}.`,
    );
  });

  it.each<[string, Ports, boolean]>([
    ["a wrong port", bound("15001"), true],
    ["no entry", {}, true],
    ["a stopped container", {}, false],
  ])(
    "is refused at once when %s follows an empty list",
    async (_, ports, running) => {
      const { looks, result } = await check([
        [empty, true],
        [ports, running],
      ]);
      expect(looks).toBe(2);
      expect(result).toContain(JSON.stringify(ports));
    },
  );
});
