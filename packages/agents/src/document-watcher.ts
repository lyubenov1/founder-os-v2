import { watch as watchFolder } from "node:fs";
import { causeCode } from "./sql-state.js";

/*
 * Runs a reconcile on start, after file changes and periodically. The periodic
 * run is the safety net: a watcher that fails is reported, never fatal.
 */

export interface WatcherStatus {
  watching: boolean;
  /** Whether the last reconcile failed. */
  failed: boolean;
}

export function createDocumentWatcher({
  dir,
  reconcile,
  debounceMs = 500,
  intervalMs = 60_000,
  watch = watchFolder,
}: {
  dir: string;
  reconcile: () => Promise<unknown>;
  debounceMs?: number;
  intervalMs?: number;
  watch?: typeof watchFolder;
}) {
  const status: WatcherStatus = { watching: false, failed: false };
  let watcher: ReturnType<typeof watchFolder> | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let interval: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again = false;

  /** Runs now, or once more after the run in progress. */
  function run(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await reconcile();
          status.failed = false;
        } catch (error) {
          if (!status.failed)
            console.error("Indexing the workspace failed.", causeCode(error));
          status.failed = true;
        }
      } while (again);
      running = undefined;
    })();
    return running;
  }

  function fail() {
    status.watching = false;
    watcher?.close();
    watcher = undefined;
  }

  function listen() {
    try {
      watcher = watch(dir, { recursive: true }, (_event, name) => {
        // The app's own lock and history must not retrigger it.
        if (name?.toString().startsWith(".founderos")) return;
        clearTimeout(debounce);
        debounce = setTimeout(() => void run(), debounceMs);
      });
      watcher.on("error", fail);
      status.watching = true;
    } catch {
      fail();
    }
  }

  return {
    status: (): WatcherStatus => ({ ...status }),
    start() {
      listen();
      interval = setInterval(() => {
        if (!watcher) listen();
        void run();
      }, intervalMs);
      interval.unref();
      return run();
    },
    stop() {
      clearTimeout(debounce);
      clearInterval(interval);
      fail();
    },
  };
}
