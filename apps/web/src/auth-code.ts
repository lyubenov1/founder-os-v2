import { createServer } from "node:net";
import {
  createDatabase,
  createPool,
  loadDatabaseConfig,
} from "@founderos/database/connection";
import {
  createOwnerStore,
  localWebConfig,
  loopbackHost,
  probeRuntimeWeb,
  type LocalWebConfig,
} from "@founderos/security";

async function mayAdvertise(web: LocalWebConfig) {
  if (!web.runtimeId) return false;
  const status = await probeRuntimeWeb(web);
  if (status !== "unavailable") return status === "owned";
  // Issuing a code before starting the web app is supported only if its
  // assigned port has no listener. A silent or non-HTTP peer is not offline.
  const free = await new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(Number(web.port), loopbackHost, () =>
      server.close(() => resolve(true)),
    );
  });
  return free || (await probeRuntimeWeb(web)) === "owned";
}

if (!process.stdout.isTTY) {
  console.error(
    "Run this command in an interactive terminal to show the sign-in code.",
  );
  process.exitCode = 1;
} else {
  try {
    const web = localWebConfig();
    if (!(await mayAdvertise(web))) throw new Error("Unverified web origin.");
    const pool = createPool(loadDatabaseConfig(), {
      applicationName: "founderos-auth-code",
    });
    try {
      const code = await createOwnerStore(createDatabase(pool)).issueCode();
      if (!(await mayAdvertise(web))) throw new Error("Unverified web origin.");
      console.log(
        `Open ${web.origin} and paste this one-time code within 10 minutes:\n${code}`,
      );
    } finally {
      await pool.end();
    }
  } catch {
    console.error(
      "Unable to issue a code. Check that the assigned web port is free or serves this checkout, and that its database is migrated.",
    );
    process.exitCode = 1;
  }
}
