import { createPool } from "../client.js";
import { describeDatabase, loadDatabaseConfig } from "../config.js";
import { MigrationError, runMigrations } from "../migrations.js";

const instance = process.argv.includes("--test") ? "test" : "development";

async function main() {
  const config = loadDatabaseConfig(process.env, instance);
  const target = describeDatabase(config);
  const pool = createPool(config, {
    applicationName: "founderos-migrate",
    max: 1,
  });
  try {
    const result = await runMigrations(pool);
    if (result.applied.length === 0) {
      console.log(
        `${target} is up to date (${result.previouslyApplied} migration(s) applied).`,
      );
    } else {
      console.log(
        `Applied ${result.applied.length} migration(s) to ${target}: ${result.applied.join(", ")}`,
      );
    }
  } catch (error) {
    const sqlState =
      error instanceof MigrationError && error.sqlState
        ? ` [SQLSTATE ${error.sqlState}]`
        : "";
    console.error(
      `Migrations not applied to ${target}${sqlState}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
