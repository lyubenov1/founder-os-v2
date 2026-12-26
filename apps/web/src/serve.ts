import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import { localWebConfig, loopbackHost } from "@founderos/security";

const mode = process.argv[2];
if (mode !== "dev" && mode !== "start")
  throw new Error("Expected dev or start.");
const shutdown = new AbortController();
const stop = () => shutdown.abort();
for (const event of ["SIGINT", "SIGTERM", "disconnect"] as const)
  process.on(event, stop);
if (process.send) {
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  if (!process.connected) stop();
}

const { port, origin } = localWebConfig();
async function waitForPort() {
  // Allow the previous server to drain after it loses its launcher. Never
  // connect to or signal another listener, even if it is on our assigned port.
  const deadline = Date.now() + 12_000;
  while (!shutdown.signal.aborted) {
    try {
      await new Promise<void>((resolve, reject) => {
        const probe = createServer();
        probe.once("error", reject);
        probe.listen(Number(port), loopbackHost, () =>
          probe.close(() => resolve()),
        );
      });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      if (Date.now() >= deadline) {
        // Only "in use" is known here, not which process holds the port.
        console.error(
          `The web port ${port} is in use by another process, perhaps an earlier start; stop that process, then start again.`,
        );
        process.exitCode = 1;
        return false;
      }
      await delay(50);
    }
  }
  return false;
}
try {
  if ((await waitForPort()) && !shutdown.signal.aborted) {
    const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
    console.log(`Open FounderOS at ${origin}`);
    const child = spawn(
      process.execPath,
      [next, mode, "--hostname", loopbackHost, "--port", port],
      {
        stdio: ["inherit", "inherit", "inherit", "ipc"],
        env: {
          ...process.env,
          NEXT_TELEMETRY_DISABLED: "1",
          NODE_OPTIONS: [
            process.env.NODE_OPTIONS,
            ...["./next-request-guard.ts", "./next-lifetime.ts"].map(
              (file) => `--import=${new URL(file, import.meta.url).href}`,
            ),
          ]
            .filter(Boolean)
            .join(" "),
        },
      },
    );
    const terminate = () => {
      if (child.connected) child.disconnect();
    };
    shutdown.signal.addEventListener("abort", terminate, { once: true });
    try {
      process.exitCode = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        // Stdio is inherited; wait for the process itself, not IPC stream
        // bookkeeping after our side explicitly disconnects the channel.
        child.once("exit", (code, signal) => {
          // Next reports graceful signal shutdown as a numeric 128+signal
          // exit status. Only accept that status after our own stop request.
          const stopped =
            shutdown.signal.aborted &&
            (signal === "SIGINT" ||
              signal === "SIGTERM" ||
              code === 128 + constants.signals.SIGINT ||
              code === 128 + constants.signals.SIGTERM);
          resolve(stopped ? 0 : (code ?? 1));
        });
      });
    } finally {
      shutdown.signal.removeEventListener("abort", terminate);
    }
  }
} finally {
  for (const event of ["SIGINT", "SIGTERM", "disconnect"] as const)
    process.off(event, stop);
}
