import { fork, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export type Service = { name: string; cwd: string; args: string[] };
const modulePath = fileURLToPath(import.meta.url);
const guardArg = "--founderos-dev-services";
const shutdownMs = 10_000;

/**
 * Run the dev service group in a detached session with its parent IPC as its
 * lifetime fence. A killed CLI closes that pipe just like a graceful stop.
 */
export async function runServices(
  list: readonly Service[],
  checkout: string,
  env = process.env,
) {
  const guard = fork(modulePath, [guardArg], {
    detached: true,
    execArgv: [],
    env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  let requested = false;
  let clean = false;
  const stop = () => {
    if (guard.connected) guard.send(requested ? "kill" : "stop", () => {});
    requested = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    return await new Promise<boolean>((resolve) => {
      guard.on("message", (value) => {
        clean = value === "stopped";
      });
      guard.once("error", () => resolve(false));
      guard.once("exit", (_code, signal) =>
        resolve(clean && signal === "SIGKILL"),
      );
      guard.send({ list, checkout }, () => {});
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

function prefix(child: ChildProcess, name: string) {
  for (const [stream, out] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ] as const) {
    if (!stream) continue;
    createInterface({ input: stream }).on("line", (line) => {
      out.write(`[${name}] ${line}\n`);
    });
  }
}

async function acquire(checkout: string, signal: AbortSignal) {
  const hash = createHash("sha256")
    .update(`founderos:dev:${process.getuid?.()}:${checkout}`)
    .digest();
  // Linux abstract sockets have no stale filesystem entries. Other hosts use
  // a local bind without connecting to (or removing) anything at that address.
  const address =
    process.platform === "linux"
      ? { path: `\0founderos-dev-${hash.toString("hex")}` }
      : { host: "127.0.0.1", port: 32_768 + (hash.readUInt16BE() % 16_384) };
  const deadline = Date.now() + shutdownMs + 2_000;
  while (!signal.aborted) {
    const lock = createServer((connection) => connection.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        lock.once("error", reject);
        lock.listen({ ...address, exclusive: true }, resolve);
      });
      return lock;
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EADDRINUSE" ||
        Date.now() >= deadline
      )
        throw error;
      await delay(50, undefined, { signal });
    }
  }
}

/** One line on a lock that was not taken: what is known, and what to do. */
function lockError({ code, port }: NodeJS.ErrnoException & { port?: number }) {
  if (code !== "EADDRINUSE")
    return "[dev] This checkout's service lock could not be taken; no services were started.";
  // A loopback port can be held by any program; an abstract socket name cannot.
  const other = port
    ? ` If it is not, find the program that uses 127.0.0.1:${port} and stop it.`
    : "";
  return `[dev] FounderOS seems to be running already from this checkout; stop it (Ctrl-C in its terminal), then start again.${other}`;
}

async function guard() {
  const abort = new AbortController();
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  // This process stays the live leader of its detached group. In particular,
  // there is no remote or persisted PID to look up, reuse, or signal on restart.
  const signalGroup = (signal: NodeJS.Signals) =>
    process.kill(-process.pid, signal);
  const stop = () => {
    if (abort.signal.aborted) return;
    abort.abort();
    if (!running) return;
    console.log("[dev] Stopping all services");
    signalGroup("SIGTERM");
    timer = setTimeout(() => signalGroup("SIGKILL"), shutdownMs);
  };
  // Output may have been piped through the killed caller. Losing the log sink
  // must not interrupt group shutdown.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.on("disconnect", stop);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("message", (message) => {
    if (message === "stop") stop();
    if (message === "kill" && running) signalGroup("SIGKILL");
  });

  const options = await new Promise<
    { list: Service[]; checkout: string } | undefined
  >((resolve) => {
    process.once("disconnect", () => resolve(undefined));
    process.once("message", (value) =>
      resolve(value as { list: Service[]; checkout: string }),
    );
  });
  if (!options) return;
  let lock;
  try {
    lock = await acquire(options.checkout, abort.signal);
  } catch (error) {
    if (!abort.signal.aborted)
      console.error(lockError(error as NodeJS.ErrnoException));
  }
  if (!lock || abort.signal.aborted) {
    lock?.close();
    if (process.connected) process.disconnect?.();
    return;
  }

  // Preserve the checkout lock in the service processes themselves. If the
  // guard dies, their IPC closes but a replacement cannot start until they
  // have actually exited. The descriptor is only inherited, never used.
  const lockFd = (lock as unknown as { _handle: { fd: number } })._handle.fd;
  running = true;
  process.once("exit", () => signalGroup("SIGKILL"));
  let unexpected = false;
  const results = await Promise.all(
    options.list.map(
      (service) =>
        new Promise<boolean>((resolve) => {
          const child = spawn(process.execPath, service.args, {
            cwd: service.cwd,
            stdio: ["ignore", "pipe", "pipe", "ipc", lockFd],
          });
          prefix(child, service.name);
          const exited = (reason: string) => {
            if (abort.signal.aborted) return;
            unexpected = true;
            console.error(
              `[dev] ${service.name} ${reason}; stopping the other services`,
            );
            stop();
          };
          child.once("error", () => exited("could not start"));
          child.once("exit", (code, signal) =>
            exited(`exited (${signal ?? `code ${code}`})`),
          );
          child.once("close", (code, signal) =>
            resolve(code === 0 || signal === "SIGTERM"),
          );
        }),
    ),
  );
  clearTimeout(timer);
  // Even after the direct children close, a descendant may still exist.
  // Kill only our still-anchored group; release its lock by exiting with it.
  if (
    !unexpected &&
    results.every(Boolean) &&
    process.connected &&
    process.send
  )
    await new Promise<void>((resolve) =>
      process.send!("stopped", () => resolve()),
    );
  signalGroup("SIGKILL");
}

if (
  process.argv[1] === modulePath &&
  process.argv[2] === guardArg &&
  process.send
)
  await guard();
