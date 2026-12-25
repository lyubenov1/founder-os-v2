// Preloaded in the Next CLI and inherited by its development server fork.
// Both are explicitly launched with IPC. Do not bind the life of unrelated
// subprocesses (e.g. build workers) that inherit Next's NODE_OPTIONS.
const entry = process.argv[1] ?? "";
if (
  process.send &&
  (entry.endsWith("/next/dist/bin/next") ||
    entry.endsWith("/next/dist/server/lib/start-server.js"))
) {
  const stop = () => {
    // Next installs its graceful shutdown handlers after startup. Before then
    // there is nothing to drain; after then do not let an orphan hang forever.
    if (!process.listenerCount("SIGTERM")) process.exit(0);
    setTimeout(() => process.exit(1), 10_000).unref();
    process.kill(process.pid, "SIGTERM");
  };
  process.once("disconnect", stop);
  if (!process.connected) process.exit(0);
}
