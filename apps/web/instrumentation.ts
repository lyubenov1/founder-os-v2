/** Runs once when the web server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startDocuments } = await import("./src/documents/live");
    const { logFailure } = await import("./src/log-failure");
    await startDocuments().catch((error: unknown) => {
      logFailure("the start of indexing", error);
    });
  }
}
