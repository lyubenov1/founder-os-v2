import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { RUN_LEASE_MS, RUN_RENEW_MS } from "../lease.js";

/**
 * Every Codex App Server this worker starts, and every process below it, is
 * recorded by process number and start time in a file under the dedicated
 * Codex home, so that it can be ended later, also by another worker. Codex
 * 0.179.0 starts each command in a session of its own and ends it when the
 * App Server gets SIGTERM or loses its input, but not when the App Server is
 * killed; a process a command moves to another session is never ended by
 * Codex. Process numbers are reused, so a process is only signalled while its
 * start time is the recorded one.
 */

const run = promisify(execFile);
/** How often a live tree is read and its file renewed. */
const POLL_MS = 500;
/**
 * A tree whose worker still runs counts as left over once its record was not
 * renewed for a lease minus one renewal interval: the worker is paused, and
 * its run's lease can lapse from then on. Before that, a start is refused.
 */
const STALE_MS = RUN_LEASE_MS - RUN_RENEW_MS;
const TERM_WAIT_MS = 1_000;
const KILL_WAIT_MS = 2_000;

type Recorded = { pid: number; start: string };
type Entry = {
  ended: boolean;
  processes: Recorded[];
  pending?: number;
  /** The worker that started the tree. */
  owner?: Recorded;
};
/**
 * Trees of this process by record: null while live, the ending while it is
 * ended. A live tree of this worker is never a leftover, and the next start
 * waits for every ending.
 */
const own = new Map<string, Promise<boolean> | null>();
type Snapshot = Map<number, { ppid: number; start: string }>;

export class CodexLeftoverError extends Error {}

const psEnv = { PATH: "/bin:/usr/bin", LC_ALL: "C" };
let self: Recorded | undefined;
/** This worker, as a record names its owner. Read once. */
function owner(): Recorded {
  self ??= {
    pid: process.pid,
    start: execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], {
      env: psEnv,
    })
      .toString()
      .trim(),
  };
  return self;
}

export function processTreeDir(codexHome: string) {
  return join(codexHome, "founderos-processes");
}

/** Every live process, without zombies. Throws when the list cannot be read. */
async function snapshot(): Promise<Snapshot> {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,stat=,lstart="], {
    env: psEnv,
    maxBuffer: 16 * 1024 * 1024,
  });
  const processes: Snapshot = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match || match[3]!.startsWith("Z")) continue;
    processes.set(Number(match[1]), {
      ppid: Number(match[2]),
      start: match[4]!,
    });
  }
  if (processes.size === 0) throw new Error("No process list.");
  return processes;
}

/** The recorded processes that still run, with all their current descendants. */
function liveTree(recorded: Recorded[], processes: Snapshot): Recorded[] {
  const live = new Map<number, string>();
  for (const { pid, start } of recorded)
    if (processes.get(pid)?.start === start) live.set(pid, start);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, { ppid, start }] of processes) {
      if (!live.has(pid) && live.has(ppid) && pid !== process.pid) {
        live.set(pid, start);
        grew = true;
      }
    }
  }
  return [...live].map(([pid, start]) => ({ pid, start }));
}

/**
 * Ends a recorded tree: SIGTERM, then SIGKILL. Returns the processes that are
 * still running; an empty list proves the tree is gone.
 */
async function endTree(recorded: Recorded[]): Promise<Recorded[]> {
  let live = liveTree(recorded, await snapshot());
  for (const [signal, waitMs] of [
    ["SIGTERM", TERM_WAIT_MS],
    ["SIGKILL", KILL_WAIT_MS],
  ] as const) {
    if (live.length === 0) return [];
    for (const { pid } of live) {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
    const until = Date.now() + waitMs;
    do {
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Children started meanwhile are included.
      live = liveTree(live, await snapshot());
    } while (live.length > 0 && Date.now() < until);
  }
  return live;
}

/**
 * Records the tree under `pid` until `end` is called, which ends the tree and
 * resolves to whether it is proven gone. Until then, the file stays and
 * keeps every next start from relying on the tree being over.
 */
export function trackProcessTree(dir: string, pid: number) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${randomUUID()}.json`);
  // Until the start time is read, the record cannot prove the server gone.
  const by = owner();
  let entry: Entry = { ended: false, processes: [], pending: pid, owner: by };
  // Synchronous, so no write can come between a check and its save.
  const save = () => {
    writeFileSync(`${file}.tmp`, JSON.stringify(entry), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  // Written at once, so a worker that dies now still leaves a record.
  save();
  own.set(file, null);
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>) => {
    const next = chain.then(task);
    chain = next.catch(() => undefined);
    return next;
  };
  /** The recorded tree, or the server itself the first time it is read. */
  const recorded = (processes: Snapshot): Recorded[] => {
    if (entry.pending === undefined) return entry.processes;
    const root = processes.get(pid);
    return root ? [{ pid, start: root.start }] : [];
  };
  const poll = () =>
    serial(async () => {
      const processes = await snapshot();
      // An end recorded meanwhile is never overwritten.
      if (entry.ended) return;
      entry = {
        ended: false,
        processes: liveTree(recorded(processes), processes),
        owner: by,
      };
      save();
    }).catch(() => undefined);
  void poll();
  const timer = setInterval(() => void poll(), POLL_MS);
  timer.unref();
  let ended: Promise<boolean> | undefined;
  return {
    /** `release` runs once the tree is read, before any signal. */
    end(release: () => void = () => {}) {
      if (ended) return ended;
      clearInterval(timer);
      // Recorded before anything is awaited: from now on every next start
      // waits for this tree.
      entry = { ...entry, ended: true };
      try {
        save();
      } catch {
        // The ending below retries; the old record is not newer.
      }
      ended = serial(async () => {
        const processes = await snapshot();
        entry = {
          ended: true,
          processes: liveTree(recorded(processes), processes),
          owner: by,
        };
        save();
        release();
        const left = await endTree(entry.processes);
        if (left.length > 0) {
          entry = { ended: true, processes: left, owner: by };
          save();
          return false;
        }
        await unlink(file);
        return true;
      })
        .catch(() => {
          release();
          return false;
        })
        .finally(() => own.delete(file));
      own.set(file, ended);
      return ended;
    },
  };
}

/**
 * Ends every recorded tree whose run is over or whose worker stopped renewing
 * it. Throws a `CodexLeftoverError` when one cannot be proven gone; then no
 * Codex process may start.
 */
export async function endLeftoverTrees(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw cause;
  }
  // This worker's own trees that are being ended are waited for.
  await Promise.all([...own.values()].filter((ending) => ending !== null));
  const left: number[] = [];
  let unreadable = false;
  let busy = false;
  let processes: Snapshot | null | undefined;
  for (const name of names) {
    const file = join(dir, name);
    if (name.endsWith(".json.tmp")) {
      // Left by a save that crashed; a live save renames its file at once.
      const age = await stat(file).then(
        ({ mtimeMs }) => Date.now() - mtimeMs,
        () => 0,
      );
      if (age >= STALE_MS) await unlink(file).catch(() => undefined);
      continue;
    }
    if (!name.endsWith(".json") || own.get(file) === null) continue;
    let entry: Entry;
    let modified: number;
    try {
      modified = (await stat(file)).mtimeMs;
      entry = JSON.parse(await readFile(file, "utf8")) as typeof entry;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      unreadable = true;
      continue;
    }
    if (!entry.owner) {
      unreadable = true;
      continue;
    }
    processes ??= await snapshot().catch(() => null);
    if (!processes) {
      unreadable = true;
      continue;
    }
    // A tree whose worker is gone is left over at once, whatever its age.
    const ownerRuns =
      processes.get(entry.owner.pid)?.start === entry.owner.start;
    if (ownerRuns && !entry.ended) {
      // Two workers are not supported: never start beside a live one.
      if (Date.now() - modified < STALE_MS) {
        busy = true;
        continue;
      }
    }
    if (entry.pending !== undefined) {
      // Its worker stopped before the start time was read: not provable.
      unreadable = true;
      continue;
    }
    let remaining: Recorded[];
    try {
      remaining = await endTree(entry.processes);
    } catch {
      unreadable = true;
      continue;
    }
    if (remaining.length > 0) left.push(...remaining.map(({ pid }) => pid));
    else await unlink(file).catch(() => undefined);
  }
  if (busy)
    throw new CodexLeftoverError(
      "Another FounderOS worker is running Codex with the same Codex home, so no Codex process was started. Run one worker per installation: stop the other worker, then try again.",
    );
  if (left.length > 0 || unreadable) {
    throw new CodexLeftoverError(
      left.length > 0
        ? `A process an earlier Codex run started is still running (process ${left.join(", ")}) and could not be stopped, so no Codex process was started. End it, or restart the computer, then try again.`
        : `It could not be proven that every process of an earlier Codex run has ended, so no Codex process was started. Check that no Codex process is left, then remove the founderos-processes folder in the dedicated Codex home and try again.`,
    );
  }
}
