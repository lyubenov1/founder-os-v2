import { realpath } from "node:fs/promises";
import { createProjectStore } from "@founderos/agents";
import { ensureProjectFolders } from "@founderos/knowledge";
import { readWorkspaceManifest } from "@founderos/core/workspace-location";
import {
  createDatabase,
  createPool,
  runMigrations,
  type DatabaseConfig,
} from "@founderos/database";

/** A failure with a message written for the person running the command. */
export class CommandError extends Error {
  override readonly name = "CommandError";
}

export async function migrate(config: DatabaseConfig) {
  const pool = createPool(config, {
    applicationName: "founderos-setup",
    max: 1,
  });
  try {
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
