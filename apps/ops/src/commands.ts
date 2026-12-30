import { realpath } from "node:fs/promises";
import { createProjectStore } from "@founderos/agents";
import { ensureProjectFolders } from "@founderos/knowledge";
import { readWorkspaceManifest } from "@founderos/core/workspace-location";
import {
  createDatabase,
  createPool,
  MigrationError,
  readMigrationStatus,
  runMigrations,
  type DatabaseConfig,
} from "@founderos/database";

/** A failure with a message written for the person running the command. */
export class CommandError extends Error {
  override readonly name = "CommandError";
}

/**
 * Applies pending migrations. With `upgrade: false` it migrates only an empty
 * database and refuses, before changing anything, to upgrade one that has
 * history, because migrations cannot be undone.
 */
export async function migrate(
  config: DatabaseConfig,
  { upgrade = true }: { upgrade?: boolean } = {},
) {
  const pool = createPool(config, {
    applicationName: "founderos-setup",
    max: 1,
  });
  try {
    if (!upgrade) {
      const status = await readMigrationStatus(pool).catch(() => {
        throw new MigrationError(
          "Could not read the database's migration history. Run pnpm local:doctor for details.",
        );
      });
      if (status.status === "invalid") throw new MigrationError(status.reason);
      if (status.status === "pending" && status.applied > 0) {
        const count = status.pending.length;
        throw new CommandError(
          [
            `The database needs ${count} pending migration${count === 1 ? "" : "s"}. Nothing was changed.`,
            "Upgrading cannot be undone, so make a backup first: pnpm local:backup (docs/LOCAL_DEVELOPMENT.md, Backup and restore).",
            "Then run pnpm local:setup to upgrade, and start pnpm local:dev again.",
            "The database was left running; pnpm db:down stops it.",
          ].join("\n"),
        );
      }
    }
    return await runMigrations(pool);
  } finally {
    await pool.end();
  }
}

/** Records the workspace and its initial project. Safe to rerun. */
export async function registerWorkspace(config: DatabaseConfig, dir: string) {
  const { workspaceId } = await readWorkspaceManifest(dir);
  const pool = createPool(config, {
    applicationName: "founderos-setup",
    max: 1,
  });
  try {
    const projects = createProjectStore(createDatabase(pool));
    const outcome = await projects.registerWorkspace(workspaceId);
    if (outcome.status !== "registered") {
      throw new CommandError("The workspace could not be registered.");
    }
    for (const project of await projects.listProjects(workspaceId)) {
      await ensureProjectFolders(await realpath(dir), project.id);
    }
    return outcome;
  } finally {
    await pool.end();
  }
}
