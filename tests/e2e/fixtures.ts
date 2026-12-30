import { test as base, expect, type Page } from "@playwright/test";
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

export type Slot = { origin: string; issueOwnerCode: () => Promise<string> };

/** Fills in the one-time code and keeps it out of the trace and of errors. */
export async function fillOwnerCode(page: Page, slot: Slot) {
  const { tracing } = page.context();
  const code = await slot.issueOwnerCode();
  await tracing.stopChunk();
  try {
    await page.getByLabel("One-time code").fill(code);
  } catch {
    throw new Error("Could not fill the one-time owner code.");
  } finally {
    await tracing.startChunk();
  }
}

/** Opens a page and signs in there. Setup, which follows, stays open. */
export async function enterOwnerCode(
  page: Page,
  slot: Slot,
  path = "/onboarding",
) {
  await page.goto(`${slot.origin}${path}`);
  await fillOwnerCode(page, slot);
  await page.getByLabel("One-time code").press("Enter");
}

/** Signs in and skips setup. */
export async function signIn(page: Page, slot: Slot) {
  await enterOwnerCode(page, slot);
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
}
