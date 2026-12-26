import { spawn } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProjectStore } from "@founderos/agents";
import { readWorkspaceManifest } from "@founderos/core/workspace-location";
import {
  createDatabase,
  createPool,
  MIGRATIONS_FOLDER,
  readMigrationStatus,
  readMigrations,
  runMigrations,
  type DatabaseConfig,
} from "@founderos/database";
import {
  createTestDatabase,
  type TestDatabase,
} from "@founderos/database/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import type { Check } from "../src/report.js";
import { CommandError, migrate, registerWorkspace } from "../src/commands.js";
import { initializeWorkspace } from "../src/workspace.js";

const notRunning = (() =>
  Promise.reject(new TypeError("fetch failed"))) as typeof fetch;

function doctorEnv(config: DatabaseConfig, workspace: string) {
  return {
    FOUNDEROS_WEB_PORT: "3008",
    FOUNDEROS_DB_HOST: config.host,
    FOUNDEROS_DB_PORT: String(config.port),
    FOUNDEROS_DB_USER: config.user,
    FOUNDEROS_DB_NAME: config.database,
    FOUNDEROS_DB_PASSWORD: config.password,
    FOUNDEROS_WORKSPACE_DIR: workspace,
  };
}

const find = (checks: Check[], group: string, name: string) =>
  checks.find((check) => check.group === group && check.name === name);

describe("doctor against a disposable database", () => {
  let database: TestDatabase;
  let workspaceParent: string;
  let workspace: string;

  beforeEach(async () => {
    database = await createTestDatabase();
    // The workspace check refuses links, and macOS links its temp folder.
    workspaceParent = await mkdtemp(
      join(await realpath(tmpdir()), "founderos-doctor-"),
    );
    workspace = join(workspaceParent, "workspace");
  });
  afterEach(async () => {
    await database.drop();
    await rm(workspaceParent, { recursive: true, force: true });
  });

  it("reports pending migrations, then a healthy schema, without changing anything", async () => {
    const env = doctorEnv(database.config, workspace);
    const before = await runDoctor({
      env,
      envFile: false,
      fetch: notRunning,
    });
    expect(find(before, "Database", "Connection")?.status).toBe("ok");
    expect(find(before, "Database", "Schema")).toMatchObject({
      status: "fail",
      action: "Run pnpm db:migrate.",
    });
    expect(find(before, "Workspace", "Folder")?.status).toBe("fail");

    const pool = createPool(database.config, { applicationName: "test" });
    try {
      // The doctor is read-only: the history table still does not exist.
      const { rows } = await pool.query<{ exists: boolean }>(
        "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists",
      );
      expect(rows[0]?.exists).toBe(false);
      await runMigrations(pool);
    } finally {
      await pool.end();
    }
    await initializeWorkspace(workspace);

    const after = await runDoctor({
      env,
      envFile: false,
      fetch: notRunning,
    });
    expect(find(after, "Database", "Schema")?.status).toBe("ok");
    expect(find(after, "Database", "pgvector")?.status).toBe("ok");
    expect(find(after, "Owner sign-in", "Owner")?.status).toBe("info");
    expect(find(after, "Worker", "Heartbeat")).toMatchObject({
      status: "warn",
      detail: "No heartbeat yet.",
    });
    expect(find(after, "Web", "Server")?.status).toBe("warn");
    expect(find(after, "Workspace", "Folder")?.status).toBe("ok");
    expect(JSON.stringify(after)).not.toContain(database.config.password);

    expect(find(after, "Workspace", "Registration")?.status).toBe("warn");

    const setupPool = createPool(database.config, { applicationName: "test" });
    try {
      const { workspaceId } = await readWorkspaceManifest(workspace);
      await createProjectStore(createDatabase(setupPool)).registerWorkspace(
        workspaceId,
      );
    } finally {
      await setupPool.end();
    }
    const registered = await runDoctor({
      env,
      envFile: false,
      fetch: notRunning,
    });
    expect(find(registered, "Workspace", "Registration")?.status).toBe("ok");

    const strict = await runDoctor({
      env,
      envFile: false,
      expectRunning: true,
      fetch: notRunning,
    });
    expect(find(strict, "Worker", "Heartbeat")?.status).toBe("fail");
    expect(find(strict, "Web", "Server")?.status).toBe("fail");
  });

  it("reports missing project folders, which setup creates again", async () => {
    const pool = createPool(database.config, { applicationName: "test" });
    try {
      await runMigrations(pool);
    } finally {
      await pool.end();
    }
    const { root } = await initializeWorkspace(workspace);
    await registerWorkspace(database.config, root);
    const folders = async () =>
      find(
        await runDoctor({
          env: doctorEnv(database.config, workspace),
          envFile: false,
          fetch: notRunning,
        }),
        "Workspace",
        "Project folders",
      );
    expect((await folders())?.status).toBe("ok");

    await rm(join(root, "projects"), { recursive: true });
    expect((await folders())?.status).toBe("warn");
    // Doctor only reads, so a second look finds the same.
    expect((await folders())?.status).toBe("warn");
    await registerWorkspace(database.config, root);
    expect((await folders())?.status).toBe("ok");
  });

  it("prints JSON and fails without probing any database when Docker is unavailable", async () => {
    const launcher = fileURLToPath(new URL("../doctor.mjs", import.meta.url));
    // Exercise the real launcher without giving it any route to the checkout's
    // live dev database. The checks that need SQL run above on a test database.
    const bin = join(workspaceParent, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "docker"), "#!/bin/sh\nexit 1\n", {
      mode: 0o700,
    });
    const result = await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      const child = spawn(process.execPath, [launcher, "--json"], {
        env: {
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          HOME: workspaceParent,
          ...doctorEnv(database.config, workspace),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += String(chunk)));
      child.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
      child.once("error", reject);
      child.once("exit", (code) => resolve({ code, stdout, stderr }));
    });
    // The launcher needs the ops build; its stderr explains a missing one.
    expect(result.stderr, result.stderr).not.toMatch(/not built yet/);
    const report = JSON.parse(result.stdout) as {
      summary: { fail: number };
      checks: Check[];
    };
    expect(
      find(report.checks, "Configuration", "Runtime ownership")?.status,
    ).toBe("fail");
    expect(report.checks.some(({ group }) => group === "Database")).toBe(false);
    expect(report.summary.fail).toBeGreaterThan(0);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain(database.config.password);
  });

  it("does not probe database, web or workspace without verified settings", async () => {
    const checks = await runDoctor({ envFile: false, fetch: notRunning });
    expect(
      checks.some(({ group }) =>
        ["Database", "Web", "Workspace"].includes(group),
      ),
    ).toBe(false);
  });

  it("names a missing database without exposing the password", async () => {
    const env = doctorEnv(
      { ...database.config, database: "founderos_missing" },
      workspace,
    );
    const checks = await runDoctor({
      env,
      envFile: false,
      fetch: notRunning,
    });
    expect(find(checks, "Database", "Connection")).toMatchObject({
      status: "fail",
      action: expect.stringContaining("Restore your own backup") as string,
    });
    expect(JSON.stringify(checks)).not.toContain(database.config.password);
  });

  it("rejects a wrong password with guidance, not the driver's message", async () => {
    const env = doctorEnv(
      { ...database.config, password: "wrong-password-0123456789" },
      workspace,
    );
    const checks = await runDoctor({
      env,
      envFile: false,
      fetch: notRunning,
    });
    expect(find(checks, "Database", "Connection")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("rejected") as string,
    });
    expect(JSON.stringify(checks)).not.toContain("wrong-password");
  });
});

describe("readMigrationStatus", () => {
  let database: TestDatabase;
  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.drop());

  it("lists pending migrations and flags an unknown applied one", async () => {
    const pool = createPool(database.config, { applicationName: "test" });
    try {
      const all = (await readMigrations()).map((migration) => migration.tag);
      expect(await readMigrationStatus(pool)).toEqual({
        status: "pending",
        applied: 0,
        pending: all,
      });
      await runMigrations(pool);
      expect(await readMigrationStatus(pool)).toEqual({
        status: "current",
        applied: all.length,
        pending: [],
      });
      await pool.query(
        `INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ('x', 1)`,
      );
      expect(await readMigrationStatus(pool)).toMatchObject({
        status: "invalid",
      });
    } finally {
      await pool.end();
    }
  });
});

describe("migrate without upgrade", () => {
  let database: TestDatabase;
  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.drop());

  it("refuses one pending migration and leaves the schema and history alone", async () => {
    const all = await readMigrations();
    // An older checkout: every migration except the last one.
    const older = await mkdtemp(join(tmpdir(), "founderos-migrations-"));
    const pool = createPool(database.config, { applicationName: "test" });
    try {
      await cp(MIGRATIONS_FOLDER, older, { recursive: true });
      const journalPath = join(older, "meta/_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
        entries: { tag: string }[];
      };
      journal.entries = journal.entries.filter(
        (entry) => entry.tag !== all.at(-1)!.tag,
      );
      await writeFile(journalPath, JSON.stringify(journal));
      await runMigrations(pool, pathToFileURL(`${older}/`));

      const snapshot = async () => ({
        columns: (
          await pool.query(
            `SELECT table_schema, table_name, column_name, data_type
               FROM information_schema.columns
              WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
              ORDER BY 1, 2, 3`,
          )
        ).rows,
        objects: (
          await pool.query(
            `SELECT n.nspname, c.relname, c.relkind FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
              ORDER BY 1, 2`,
          )
        ).rows,
        types: (
          await pool.query(
            `SELECT t.typname, e.enumlabel FROM pg_enum e
               JOIN pg_type t ON t.oid = e.enumtypid ORDER BY 1, e.enumsortorder`,
          )
        ).rows,
        history: (
          await pool.query(
            `SELECT id, hash, created_at FROM "drizzle"."__drizzle_migrations" ORDER BY id`,
          )
        ).rows,
      });
      const before = await snapshot();
      expect(before.history).toHaveLength(all.length - 1);

      const error = await migrate(database.config, { upgrade: false }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CommandError);
      expect((error as Error).message).toMatch(/1 pending migration\./);
      expect(await snapshot()).toEqual(before);
    } finally {
      await pool.end();
      await rm(older, { recursive: true, force: true });
    }
  });
});
