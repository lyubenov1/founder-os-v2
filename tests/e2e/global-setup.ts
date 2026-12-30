import { requireRuntime } from "@founderos/database/runtime";
import { makeFixtureDirectory, removeFixtureDirectory } from "./slot.js";

let starting: Promise<void> | undefined;
let directory: string | undefined;
let runtime: Awaited<ReturnType<typeof requireRuntime>> | undefined;

async function start() {
  directory = await makeFixtureDirectory();
  runtime = await requireRuntime({ fixture: directory, create: true });
  await runtime.exclusive("test", () => runtime!.start("test"));
  process.env.FOUNDEROS_E2E_RUNTIME = directory;
}

/**
 * One database server for the whole suite, started before the first page opens
 * and stopped after the last one closed. On Linux, starting or stopping a
 * container changes the network interfaces of the host. Chromium then ends
 * requests that are just connecting, even to 127.0.0.1, with
 * ERR_NETWORK_CHANGED, and a page without one of its scripts never starts.
 */
export default async function globalSetup() {
  starting = start();
  await starting;
}

/** Also runs after a failed start, and after Ctrl-C in the middle of one. */
export async function stopServer() {
  await starting?.catch(() => undefined);
  try {
    await runtime?.stop("test");
  } catch (error) {
    console.error(
      `The test database server did not stop. Its receipt is kept in ${directory}.`,
    );
    throw error;
  }
  if (directory) await removeFixtureDirectory(directory);
}
