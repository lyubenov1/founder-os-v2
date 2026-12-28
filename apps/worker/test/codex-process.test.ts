import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  initializeAppServer,
  loadCodexProcessConfig,
  openAppServer,
} from "../src/codex/process.js";
import {
  CodexLeftoverError,
  endLeftoverTrees,
  processTreeDir,
} from "../src/codex/process-tree.js";

const executable = fileURLToPath(
  new URL(
    "../../../tests/fixtures/providers/codex/fake-app-server.mjs",
    import.meta.url,
  ),
);
let home: string | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
  home = undefined;
});

async function open(mode: Record<string, unknown>) {
  home = await mkdtemp(join(tmpdir(), "founderos-process-"));
  await writeFile(join(home, "fake-mode.json"), JSON.stringify(mode));
  const server = openAppServer(
    { executable, codexHome: home, home },
    new AbortController().signal,
  );
  await initializeAppServer(server.rpc, home);
  const read = (name: string) => readFile(join(home!, name), "utf8");
  return { ...server, read };
}

it("passes only the listed environment to the child", async () => {
  vi.stubEnv("OWNER_SECRET", "private");
  const { close, read } = await open({ mode: "hang", logEnvironment: true });
  const closed = close();
  try {
    const names = /^environment (.*)$/m
      .exec(await read("fake-methods.log"))![1]!
      .split(",")
      // Added by macOS itself.
      .filter((name) => name !== "__CF_USER_TEXT_ENCODING");
    expect(names).toEqual(["CODEX_HOME", "HOME", "LANG", "PATH"]);
  } finally {
    // It still writes into the folder that is removed after the test.
    await closed;
  }
});

it("ends a child that ignores a closed input, first with SIGTERM, then SIGKILL", async () => {
  const { close, read } = await open({ mode: "stop-hang" });
  const pid = Number(await read("fake.pid"));
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const closed = close();
  try {
    await vi.waitFor(async () =>
      expect(await read("fake-methods.log")).toContain("SIGTERM"),
    );
    expect(alive()).toBe(true);
    await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 4_000 });
  } finally {
    if (alive()) process.kill(pid, "SIGKILL");
    await closed;
  }
});

it("refuses the default Codex home, also under another spelling", async (context) => {
  home = await mkdtemp(join(tmpdir(), "founderos-process-"));
  vi.stubEnv("HOME", home);
  expect(homedir()).toBe(home);
  for (const name of [".codex/inner", "dedicated", "process"])
    await mkdir(join(home, name), { recursive: true });
  const load = (codexHome: string) =>
    loadCodexProcessConfig({
      FOUNDEROS_CODEX_BIN: executable,
      FOUNDEROS_CODEX_HOME: join(home!, codexHome),
      FOUNDEROS_CODEX_ISOLATED_HOME: join(home!, "process"),
      FOUNDEROS_CODEX_BILLING_MODE: "plan",
    });
  expect(load("dedicated")).not.toBeNull();
  const refusal = /dedicated home outside the default/;
  for (const name of [".codex", ".codex/inner", "."])
    expect(() => load(name), name).toThrow(refusal);
  // Only a disk that ignores case has the folder under this name.
  if (!existsSync(join(home, ".CODEX"))) return context.skip();
  for (const name of [".CODEX", ".Codex/INNER"])
    expect(() => load(name), name).toThrow(refusal);
});

it("runs a linked executable by its real path", async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "founderos-process-")));
  const link = join(home, "codex");
  await symlink(executable, link);
  const config = loadCodexProcessConfig({
    FOUNDEROS_CODEX_BIN: link,
    FOUNDEROS_CODEX_HOME: home,
    FOUNDEROS_CODEX_ISOLATED_HOME: home,
    FOUNDEROS_CODEX_BILLING_MODE: "plan",
  });
  expect(config?.executable).toBe(realpathSync(executable));
});

it("refuses a ChatGPT plan folder inside the checkout", async () => {
  home = await mkdtemp(join(tmpdir(), "founderos-process-"));
  const checkout = fileURLToPath(new URL("../../../", import.meta.url));
  const load = (planDir: string) =>
    loadCodexProcessConfig({
      FOUNDEROS_CODEX_BIN: executable,
      FOUNDEROS_CODEX_HOME: home!,
      FOUNDEROS_CODEX_ISOLATED_HOME: home!,
      FOUNDEROS_CODEX_BILLING_MODE: "plan",
      FOUNDEROS_CHATGPT_PLAN_DIR: planDir,
    });
  expect(load(join(home, "plan"))?.planDir).toBe(join(home, "plan"));
  expect(() => load(join(checkout, "plan"))).toThrow(/outside the source tree/);
});

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const startTime = (pid: number) =>
  execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
  })
    .toString()
    .trim();
const spawned: number[] = [];
afterEach(() => {
  for (const pid of spawned.splice(0))
    if (alive(pid)) process.kill(pid, "SIGKILL");
});
/** A process that ignores SIGTERM, in a session of its own. */
function stubborn() {
  const child = spawn(
    process.execPath,
    ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
    { detached: true, stdio: "ignore" },
  );
  spawned.push(child.pid!);
  return child.pid!;
}

it("ends the commands of a closed server, also those that ignore SIGTERM or left its session", async () => {
  const { close, read } = await open({
    mode: "hang",
    children: [{}, { ownSession: true }],
  });
  const dir = processTreeDir(home!);
  const pids = [Number(await read("fake.pid"))];
  await vi.waitFor(async () => {
    const children = (await read("fake-children.pid")).trim().split("\n");
    expect(children).toHaveLength(2);
    pids.push(...children.map(Number));
    // Recorded with their start times before the server is closed.
    const [record] = await readdir(dir);
    const recorded = JSON.parse(await readFile(join(dir, record!), "utf8")) as {
      processes: { pid: number }[];
    };
    expect(recorded.processes.map(({ pid }) => pid).sort()).toEqual(
      [...new Set(pids)].sort(),
    );
  });
  spawned.push(...pids);
  expect(await close()).toBe(true);
  for (const pid of pids) expect(alive(pid), String(pid)).toBe(false);
  expect(await readdir(dir)).toEqual([]);
});

/** A worker that is gone: process 1 never started then. */
const goneWorker = { pid: 1, start: "Thu Jan  1 00:00:00 1970" };
async function record(entry: object, ageMs: number) {
  home ??= await mkdtemp(join(tmpdir(), "founderos-process-"));
  const dir = processTreeDir(home);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ owner: goneWorker, ...entry }));
  const at = new Date(Date.now() - ageMs);
  await utimes(file, at, at);
  return { dir, file };
}

it("ends the tree of a worker that is gone at once, however fresh its record", async () => {
  const pid = stubborn();
  const { dir } = await record(
    { ended: false, processes: [{ pid, start: startTime(pid) }] },
    0,
  );
  await endLeftoverTrees(dir);
  expect(alive(pid)).toBe(false);
  expect(await readdir(dir)).toEqual([]);
});

it("refuses a start beside a fresh record of another living worker, and ends it once that worker stopped renewing", async () => {
  const [worker, pid] = [stubborn(), stubborn()];
  const { dir, file } = await record(
    {
      ended: false,
      processes: [{ pid, start: startTime(pid) }],
      owner: { pid: worker, start: startTime(worker) },
    },
    9_000,
  );
  await expect(endLeftoverTrees(dir)).rejects.toThrow(
    /Another FounderOS worker is running Codex/,
  );
  expect(alive(pid)).toBe(true);
  // Paused just before a lease renewal: that lease can lapse 10 s later.
  const at = new Date(Date.now() - 10_000);
  await utimes(file, at, at);
  await endLeftoverTrees(dir);
  expect(alive(pid)).toBe(false);
});

it("refuses a start beside a record that names no worker", async () => {
  const pid = stubborn();
  const { dir } = await record(
    { ended: true, processes: [{ pid, start: startTime(pid) }], owner: null },
    0,
  );
  await expect(endLeftoverTrees(dir)).rejects.toThrow(CodexLeftoverError);
  expect(alive(pid)).toBe(true);
});

it("never signals a process whose start time is not the recorded one", async () => {
  const pid = stubborn();
  const { dir } = await record(
    { ended: true, processes: [{ pid, start: "Thu Jan  1 00:00:00 1970" }] },
    0,
  );
  await endLeftoverTrees(dir);
  expect(alive(pid)).toBe(true);
  expect(await readdir(dir)).toEqual([]);
});

it("refuses the next start when a recorded tree cannot be proven gone", async () => {
  // The worker stopped before it read the server's start time.
  const { dir } = await record(
    { ended: false, processes: [], pending: 1 },
    16_000,
  );
  await expect(endLeftoverTrees(dir)).rejects.toThrow(CodexLeftoverError);
  await expect(endLeftoverTrees(dir)).rejects.toThrow(
    /no Codex process was started/,
  );
});

it("never treats a live tree of this worker as a leftover, however old its record", async () => {
  const { close, read } = await open({ mode: "hang" });
  const pid = Number(await read("fake.pid"));
  const dir = processTreeDir(home!);
  const [name] = await readdir(dir);
  // As after a sleep of the computer: nothing renewed it for a minute.
  const at = new Date(Date.now() - 60_000);
  await utimes(join(dir, name!), at, at);
  await endLeftoverTrees(dir);
  expect(alive(pid)).toBe(true);
  expect(await close()).toBe(true);
  expect(alive(pid)).toBe(false);
});

it("removes what a crashed save left", async () => {
  const { dir, file } = await record({ ended: true, processes: [] }, 0);
  const temporary = `${file}.tmp`;
  await writeFile(temporary, "{");
  const at = new Date(Date.now() - 16_000);
  await utimes(temporary, at, at);
  await endLeftoverTrees(dir);
  expect(await readdir(dir)).toEqual([]);
});
