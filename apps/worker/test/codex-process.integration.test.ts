import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { endLeftoverTrees, processTreeDir } from "../src/codex/process-tree.js";

// Needs `pnpm build`: the stand-in runs the built worker code.
const executable = fileURLToPath(
  new URL(
    "../../../tests/fixtures/providers/codex/fake-app-server.mjs",
    import.meta.url,
  ),
);
const holder = fileURLToPath(
  new URL("./fixtures/hold-codex.ts", import.meta.url),
);

/** Running, not a zombie its stopped parent has not reaped. */
const alive = (pid: number) => {
  try {
    const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)]);
    return !state.toString().trim().startsWith("Z");
  } catch {
    return false;
  }
};
let home: string | undefined;
let worker: ChildProcess | undefined;
const pids: number[] = [];

afterEach(async () => {
  if (worker?.exitCode === null) {
    worker.kill("SIGCONT");
    worker.kill("SIGKILL");
  }
  // Also what a test that failed early did not list.
  for (const name of ["fake.pid", "fake-children.pid"]) {
    const listed = await readFile(join(home!, name), "utf8").catch(() => "");
    pids.push(...listed.split("\n").filter(Boolean).map(Number));
  }
  for (const pid of pids.splice(0))
    if (alive(pid)) process.kill(pid, "SIGKILL");
  if (home) await rm(home, { recursive: true, force: true });
});

/** A worker with an App Server that outlives its input, and two commands. */
async function openInWorker() {
  home = await mkdtemp(join(tmpdir(), "founderos-tree-"));
  await writeFile(
    join(home, "fake-mode.json"),
    JSON.stringify({ mode: "stop-hang", children: [{}, { ownSession: true }] }),
  );
  worker = spawn(process.execPath, [holder, executable, home], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await once(worker.stdout!, "data");
  const dir = processTreeDir(home);
  const read = (name: string) => readFile(join(home!, name), "utf8");
  await vi.waitFor(
    async () => {
      const started = [
        Number(await read("fake.pid")),
        ...(await read("fake-children.pid")).trim().split("\n").map(Number),
      ];
      expect(started).toHaveLength(3);
      const [name] = await readdir(dir);
      const recorded = JSON.parse(await readFile(join(dir, name!), "utf8")) as {
        processes: unknown[];
      };
      expect(recorded.processes).toHaveLength(3);
      pids.splice(0, pids.length, ...started);
    },
    { timeout: 5_000 },
  );
  /** As if the worker had not renewed its record for longer than a run lease. */
  async function age(ms = 10_000) {
    const [name] = await readdir(dir);
    const at = new Date(Date.now() - ms);
    await utimes(join(dir, name!), at, at);
  }
  return { dir, age };
}

it("ends the tree of a worker killed with SIGKILL before the next start", async () => {
  const { dir } = await openInWorker();
  worker!.kill("SIGKILL");
  await once(worker!, "exit");
  for (const pid of pids) expect(alive(pid), String(pid)).toBe(true);
  // The worker is gone, so its fresh record is left over at once: the start
  // returns only once the server and its commands are gone.
  await endLeftoverTrees(dir);
  for (const pid of pids) expect(alive(pid), String(pid)).toBe(false);
  // Killed between the write and the rename of a save, the worker leaves a
  // fresh temporary file, which a later start removes once it is stale.
  const left = await readdir(dir);
  expect(left.filter((name) => !name.endsWith(".json.tmp"))).toEqual([]);
});

it("ends the tree of a worker paused past its lease, which then continues", async () => {
  const { dir, age } = await openInWorker();
  worker!.kill("SIGSTOP");
  // While it may still run, a start beside it is refused.
  await expect(endLeftoverTrees(dir)).rejects.toThrow(
    /Another FounderOS worker is running Codex/,
  );
  for (const pid of pids) expect(alive(pid), String(pid)).toBe(true);
  // Paused just before a lease renewal: that lease can lapse 10 s later.
  await age();
  await endLeftoverTrees(dir);
  for (const pid of pids) expect(alive(pid), String(pid)).toBe(false);
  worker!.kill("SIGCONT");
});
