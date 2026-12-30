import { randomBytes } from "node:crypto";
import pg from "pg";
import type { DatabaseConfig } from "./config.js";
import { requireRuntime } from "./runtime.js";

const TEST_DATABASE = /^founderos_test_[0-9a-f]{16}$/;

export type TestDatabase = {
  readonly name: string;
  readonly config: DatabaseConfig;
  /** Drops the database, terminating any remaining connections. */
  readonly drop: () => Promise<void>;
};

async function onAdminConnection(
  config: DatabaseConfig,
  run: (client: pg.Client) => Promise<unknown>,
) {
  const client = new pg.Client({
    ...config,
    application_name: "founderos-test-admin",
  });
  await client.connect();
  try {
    await run(client);
  } finally {
    await client.end();
  }
}

/**
 * Creates a uniquely named database on the verified test instance of this
 * checkout, or of a disposable fixture directory.
 * Inherited ports, credentials and Compose projects cannot select the server.
 */
export async function createTestDatabase(
  fixture?: string,
): Promise<TestDatabase> {
  const runtime = await requireRuntime(fixture ? { fixture } : {});
  const admin = await runtime.connection("test");
  const name = `founderos_test_${randomBytes(8).toString("hex")}`;
  await onAdminConnection(admin, (client) =>
    client.query(`CREATE DATABASE "${name}"`),
  );
  return {
    name,
    config: { ...admin, database: name },
    drop: async () => {
      if (!TEST_DATABASE.test(name)) {
        throw new Error(
          "Refusing to drop a database that is not a test database.",
        );
      }
      const current = await runtime.connection("test");
      if (current.port !== admin.port) {
        throw new Error(
          "The test database binding changed; refusing to drop the fixture.",
        );
      }
      await onAdminConnection(current, (client) =>
        client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`),
      );
    },
  };
}
