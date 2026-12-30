import { execFile } from "node:child_process";
import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createApprovalStore,
  createDocumentService,
  createDocumentStore,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  runMigrations,
  type Database,
} from "@founderos/database";
import { requireRuntime } from "@founderos/database/runtime";
import { createTestDatabase } from "@founderos/database/testing";
import { createQueueClient } from "@founderos/worker/queue";
import { registerWorkspace } from "../src/commands.js";
import { initializeWorkspace } from "../src/workspace.js";

/** A temporary folder without links in its path, which macOS has. */
export async function temporaryFolder() {
  return mkdtemp(join(await realpath(tmpdir()), "founderos-backup-"));
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** The test instance as the commands reach it: by port and by container. */
export async function testInstance() {
  const runtime = await requireRuntime();
  return {
    config: await runtime.connection("test"),
    container: await runtime.container("test"),
  };
}

/** A stopped synthetic installation on the test instance. */
export async function syntheticInstallation(
  fill: (db: Database, projectId: string) => Promise<void>,
) {
  const folder = await temporaryFolder();
  const database = await createTestDatabase();
  const { container } = await testInstance();
  const migrating = createPool(database.config, { applicationName: "test" });
  await runMigrations(migrating);
  await migrating.end();
  const { root: workspace, manifest } = await initializeWorkspace(
    join(folder, "workspace"),
  );
  const { initialProject } = await registerWorkspace(
    database.config,
    workspace,
  );

  const project = join(workspace, "projects", initialProject.id);
  // Spelled in both Unicode forms, which a copy must not change.
  for (const name of ["\u00fcn\u00ef.md", "cafe\u0301.md", "line\nbreak.md"])
    await writeFile(join(project, "inbox", name), "SYNTHETIC text\n");
  await writeFile(join(project, "inbox", "._note.md"), "not metadata\n");
  await mkdir(join(workspace, "empty folder"));
  await symlink("brain", join(workspace, "link"));

  const pool = createPool(database.config, { applicationName: "test" });
  const boss = createQueueClient(database.config, "producer");
  try {
    const db = createDatabase(pool);
    await createDocumentService({
      store: createDocumentStore(db),
      workspace: { id: manifest.workspaceId, dir: workspace },
      projects: () =>
        Promise.resolve([{ id: initialProject.id, isInitial: true }]),
    }).reconcile();
    await fill(db, initialProject.id);
    await boss.start();
  } finally {
    await boss.stop({ graceful: false });
    await pool.end();
  }
  return {
    folder,
    source: {
      config: database.config,
      container,
      workspace,
      webPort: await freePort(),
      settings: ["FOUNDEROS_BACKUP_DIR"],
      commit: "0".repeat(40),
    },
    workspaceId: manifest.workspaceId,
    projectId: initialProject.id,
    note: join(project, "inbox", "._note.md"),
    async remove() {
      await database.drop();
      await rm(folder, { recursive: true, force: true });
    },
  };
}

export const edit = (path: string) => appendFile(path, "edited\n");

/** The dump of a backup as text, as `pg_restore` writes it. */
export async function dumpText(container: string, backup: string) {
  const { stdout } = await promisify(execFile)(
    "sh",
    [
      ...["-c", 'exec docker exec -i "$1" pg_restore -f - < "$2"', "sh"],
      ...[container, join(backup, "database.dump")],
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout;
}

/** An open approval of a running run, as a provider would ask for it. */
export async function openApproval(db: Database, runId: string) {
  const outcome = await createApprovalStore(db).request({
    runId,
    providerSessionId: "thr_synthetic",
    providerTurnId: "turn_1",
    providerRequestId: "n:1",
    kind: "command",
    summary: "SYNTHETIC request",
    actionHash: "c".repeat(64),
    policyVersionId: "policy-v1",
    riskTier: "R2",
    expiresInMs: 3_600_000,
    preview: { kind: "command", command: "ls -la", cwd: "/sandbox" },
  });
  if (outcome.status !== "requested") throw new Error(outcome.reason);
  return outcome.approval.id;
}
