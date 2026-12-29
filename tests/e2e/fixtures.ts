import { test as base } from "@playwright/test";
import { recordBrowserDiagnostics, writeDiagnostics } from "./diagnostics.js";
import {
  createSlot,
  makeFixtureDirectory,
  removeFixtureDirectory,
} from "./slot.js";

/** A disposable slot per test, with diagnostics written only when a test fails. */
export const test = base.extend<{
  slot: Awaited<ReturnType<typeof createSlot>>;
  /** Registers the scripted fixture provider in the web app and worker. */
  fixtureProvider: boolean;
  /** Configures plan sign-in with an empty plan folder; nothing signs in. */
  planDir: boolean;
  /** A stand-in embedding service of the test, with 4 dimensions. */
  embeddingsUrl: string | null;
}>({
  fixtureProvider: [false, { option: true }],
  planDir: [false, { option: true }],
  embeddingsUrl: [null, { option: true }],
  slot: async (
    { page, fixtureProvider, planDir, embeddingsUrl },
    use,
    info,
  ) => {
    const directory = await makeFixtureDirectory();
    const events: string[] = [];
    const log = (event: string) => events.push(event);
    let slot: Awaited<ReturnType<typeof createSlot>> | undefined;
    let prepared = false;
    let setupOrTeardownFailed = false;
    try {
      slot = await createSlot(directory, log, {
        fixtureProvider,
        planDir,
        embeddingsUrl,
      });
      const { origin } = slot;
      // The fixture only exercises local assets and endpoints.
      await page.context().route(
        (url) => url.origin !== origin,
        (route) => route.abort(),
      );
      recordBrowserDiagnostics(page, log);
      await page.context().tracing.start({
        screenshots: false,
        snapshots: false,
        sources: false,
      });
      await slot.prepare();
      prepared = true;
      await use(slot);
    } catch (error) {
      setupOrTeardownFailed = true;
      throw error;
    } finally {
      let keepReceipt = false;
      try {
        const cleanup = slot?.dispose().catch((error: unknown) => {
          setupOrTeardownFailed = true;
          keepReceipt = true;
          throw error;
        });
        try {
          await cleanup;
        } finally {
          if (setupOrTeardownFailed || info.status !== info.expectedStatus) {
            await writeDiagnostics(info, page, directory, events, prepared);
          } else {
            await page.context().tracing.stop();
          }
        }
      } finally {
        if (!keepReceipt) await removeFixtureDirectory(directory);
      }
    }
  },
});
