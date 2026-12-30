import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  createConversationStore,
  createRunStore,
  RESTORED_NOTE,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  type Database,
  type DatabaseConfig,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { UNKNOWN_USAGE } from "@founderos/providers";
import { createOwnerStore } from "@founderos/security";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  fixtureRunSpec,
  noEnqueue,
  TEST_WORKSPACE_ID,
  testProjectId,
} from "../../../packages/agents/test/helpers.js";
import { tableList } from "../src/backup-database.js";
import { listFiles } from "../src/backup-files.js";
import { createBackup, readContent } from "../src/backup.js";
import { restoreInto } from "../src/restore.js";
import {
  dumpText,
  openApproval,
  syntheticInstallation,
  testInstance,
} from "./backup-helpers.js";

let installation: Awaited<ReturnType<typeof syntheticInstallation>>;
let backup: string;
let approval: string;
let session: string;
let code: string;
const branches: string[] = [];
const ids = {} as Record<"finished" | "running" | "waiting" | "queued", string>;

async function turn(db: Database, branchId: string) {
  const started = await createConversationStore(db).startTurn(
    { branchId, content: "SYNTHETIC turn", run: fixtureRunSpec() },
    noEnqueue,
  );
  if (started.status !== "started") throw new Error(started.reason);
  return started.runId;
}

const claim = (db: Database, runId: string) =>
  createRunStore(db).claim(runId, "worker:test", 3_600_000, TEST_WORKSPACE_ID);

beforeAll(async () => {
  installation = await syntheticInstallation(async (db) => {
    const projectId = await testProjectId(db);
    for (let index = 0; index < 3; index += 1) {
      const created = await createConversationStore(db).createConversation({
        title: "SYNTHETIC chat",
        projectId,
      });
      if (created.status !== "created") throw new Error(created.reason);
      branches.push(created.branch.id);
    }
    // A finished turn whose session could go on, then a running one that waits
    // for an approval, with a queued one behind it.
    ids.finished = await turn(db, branches[0]!);
    await claim(db, ids.finished);
    await createRunStore(db).append(ids.finished, "worker:test", {
      contractVersion: 2,
      runId: ids.finished,
      providerSessionId: "thr_finished",
      providerTurnId: "turn_1",
      timestamp: new Date().toISOString(),
      type: "run.completed",
      payload: { usage: UNKNOWN_USAGE },
    });
    ids.waiting = await turn(db, branches[1]!);
    await claim(db, ids.waiting);
    approval = await openApproval(db, ids.waiting);
    ids.running = await turn(db, branches[2]!);
    await claim(db, ids.running);
    ids.queued = await turn(db, branches[1]!);
    const owners = createOwnerStore(db);
    session = (await owners.redeemCode(await owners.issueCode()))!.token;
    code = await owners.issueCode();
  });
  const backups = join(installation.folder, "backups");
  await mkdir(backups, { mode: 0o700 });
  backup = (await createBackup(installation.source, backups)).folder;
});
afterAll(() => installation?.remove());

async function using<T>(
  config: DatabaseConfig,
  work: (db: Database, pool: ReturnType<typeof createPool>) => Promise<T>,
) {
  const pool = createPool(config, { applicationName: "test" });
  try {
    return await work(createDatabase(pool), pool);
  } finally {
    await pool.end();
  }
}

/** An empty database, and a restore into it. */
async function restoring(name: string) {
  const database = await createTestDatabase();
  const { container } = await testInstance();
  const workspace = join(installation.folder, name);
  return {
    config: database.config,
    workspace,
    done: async () =>
      restoreInto(
        { config: database.config, container },
        backup,
        await readContent(backup),
        workspace,
      ),
    async drop() {
      await database.drop();
      await rm(workspace, { recursive: true, force: true });
    },
  };
}

it("holds the owner's session and sign-in code only as hashes", async () => {
  const text = await dumpText(installation.source.container.id, backup);
  for (const secret of [session, code]) {
    expect(text).not.toContain(secret);
    expect(text).toContain(createHash("sha256").update(secret).digest("hex"));
  }
});

it("restores a copy that starts no old work and resumes no old session", async () => {
  // In the original the next turn would go on with the session.
  const before = await tableList(installation.source.config);
  const copy = await restoring("restored");
  try {
    await copy.done();
    expect(await listFiles(copy.workspace)).toEqual(
      await listFiles(installation.source.workspace),
    );
    await using(copy.config, async (db, pool) => {
      const runs = createRunStore(db);
      expect(await runs.get(ids.queued)).toMatchObject({
        state: "cancelled",
        sideEffects: "none",
        reconciliation: RESTORED_NOTE,
      });
      for (const id of [ids.running, ids.waiting])
        expect(await runs.get(id)).toMatchObject({
          state: "interrupted",
          sideEffects: "unknown",
          reconciliation: RESTORED_NOTE,
        });
      expect(
        (
          await pool.query(
            "SELECT state FROM approval_requests WHERE id = $1",
            [approval],
          )
        ).rows,
      ).toEqual([{ state: "revoked" }]);
      const owners = createOwnerStore(db);
      expect(await owners.getOwner(session)).toBeNull();
      expect(
        (await pool.query("SELECT 1 FROM owner_sign_in_grants")).rowCount,
      ).toBe(0);
      // Its job may still be in the queue, but finds nothing to start.
      expect(await claim(db, ids.queued)).toMatchObject({
        status: "not_queued",
      });
      for (const branch of branches) {
        const next = await claim(db, await turn(db, branch));
        if (next.status !== "claimed") throw new Error(next.status);
        expect(next.nativeSession.status).not.toBe("resumed");
        expect(next.request.providerSessionId).toBeUndefined();
      }
    });
    expect(await tableList(installation.source.config)).toEqual(before);
  } finally {
    await copy.drop();
  }
  // The same turn in the original shows that only the restore ended the session.
  await using(installation.source.config, async (db) => {
    const next = await claim(db, await turn(db, branches[0]!));
    expect(next).toMatchObject({ nativeSession: { status: "resumed" } });
  });
});

it("refuses a database that holds something", async () => {
  const copy = await restoring("refused");
  try {
    await using(copy.config, (_, pool) =>
      pool.query("CREATE TABLE kept (n int)"),
    );
    await expect(copy.done()).rejects.toThrow(/not empty/);
    await using(copy.config, (_, pool) => pool.query("SELECT n FROM kept"));
  } finally {
    await copy.drop();
  }
});
