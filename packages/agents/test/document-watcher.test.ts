import { EventEmitter } from "node:events";
import type { watch } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDocumentWatcher } from "../src/document-watcher.js";

afterEach(() => vi.useRealTimers());

function fakeWatch() {
  const watcher = Object.assign(new EventEmitter(), { close: () => {} });
  let listener: (event: string, name: string) => void = () => {};
  const watchFolder = ((
    _dir: string,
    _options: unknown,
    on: typeof listener,
  ) => {
    listener = on;
    return watcher;
  }) as unknown as typeof watch;
  return {
    watch: watchFolder,
    change: (name: string) => listener("change", name),
    break: () => watcher.emit("error", new Error("limit")),
  };
}

describe("document watcher", () => {
  it("debounces changes and ignores the app's own files", async () => {
    vi.useFakeTimers();
    const events = fakeWatch();
    const reconcile = vi.fn(() => Promise.resolve());
    const watcher = createDocumentWatcher({
      dir: "/w",
      reconcile,
      watch: events.watch,
    });
    await watcher.start();
    events.change(".founderos/history.git/index");
    events.change("brain/a.md");
    events.change("brain/b.md");
    await vi.advanceTimersByTimeAsync(600);
    expect(reconcile).toHaveBeenCalledTimes(2);
    watcher.stop();
  });

  it("reports a failed watcher and keeps scanning periodically", async () => {
    vi.useFakeTimers();
    const reconcile = vi.fn<() => Promise<void>>(() =>
      Promise.reject(new Error("down")),
    );
    const watcher = createDocumentWatcher({
      dir: "/w",
      reconcile,
      watch: () => {
        throw new Error("unsupported");
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await watcher.start();
    expect(watcher.status()).toEqual({ watching: false, failed: true });
    await vi.advanceTimersByTimeAsync(60_000);
    // Once per outage, and never the message.
    expect(logged.mock.calls).toEqual([
      ["Indexing the workspace failed.", "Error"],
    ]);
    logged.mockRestore();
    reconcile.mockImplementation(() => Promise.resolve());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(watcher.status()).toEqual({ watching: false, failed: false });
    watcher.stop();
  });

  it("notices a watcher that breaks later", async () => {
    const events = fakeWatch();
    const watcher = createDocumentWatcher({
      dir: "/w",
      reconcile: () => Promise.resolve(),
      watch: events.watch,
    });
    await watcher.start();
    expect(watcher.status().watching).toBe(true);
    events.break();
    expect(watcher.status().watching).toBe(false);
    watcher.stop();
  });
});
