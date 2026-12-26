import { randomUUID } from "node:crypto";
import {
  createConversationStore,
  createOpportunityStore,
  createProjectStore,
  createSignalStore,
} from "@founderos/agents";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chatRunSpec } from "../src/chat/run-spec";
import { readOverview } from "../src/overview-read";

const workspaceId = randomUUID();
const second = randomUUID();
let first: string;
let pool: ReturnType<typeof createPool>;
let db: ReturnType<typeof createDatabase>;
let drop: () => Promise<void>;
let config: Parameters<typeof createPool>[0];

beforeAll(async () => {
  const fixture = await createTestDatabase();
  drop = fixture.drop;
  config = fixture.config;
  pool = createPool(fixture.config, {
    applicationName: "founderos-test-overview",
    max: 5,
  });
  await runMigrations(pool);
  db = createDatabase(pool);
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspaceId);
  if (registered.status !== "registered") throw new Error(registered.reason);
  first = registered.initialProject.id;
  await projects.createProject({ id: second, workspaceId, name: "Second" });
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

describe("overview reads", () => {
  it("counts by project and reports a failed read as unavailable", async () => {
    const signals = createSignalStore(db);
    const opportunities = createOpportunityStore(db);
    const capture = async (projectId: string, content: string) => {
      const outcome = await signals.capture(
        { workspaceId, projectId },
        { content },
      );
      if (outcome.status === "rejected") throw new Error(outcome.reason);
      return outcome.id;
    };
    expect(await readOverview(db, workspaceId)).toMatchObject({
      signals: 0,
      opportunities: 0,
      recent: [],
      pending: 0,
    });
    const archived = await capture(first, "Old");
    await signals.setArchived(
      { workspaceId, projectId: first },
      archived,
      true,
    );
    for (let n = 0; n < 6; n += 1) await capture(first, `Text ${n}`);
    await capture(second, "Elsewhere");
    await opportunities.create(second, {
      id: randomUUID(),
      fields: { name: "Open" },
    });

    const all = await readOverview(db, workspaceId);
    expect(all).toMatchObject({ signals: 7, opportunities: 1 });
    expect(all.recent).toHaveLength(5);
    expect(await readOverview(db, workspaceId, first)).toMatchObject({
      signals: 6,
      opportunities: 0,
      runs: { total: 0 },
    });
    expect(await readOverview(db, workspaceId, second)).toMatchObject({
      signals: 1,
      opportunities: 1,
      recent: [{ verdict: null, projectId: second }],
    });
    expect(await readOverview(db, null)).toMatchObject({
      signals: "unavailable",
      opportunities: "unavailable",
      runs: "unavailable",
    });

    const closed = createPool(config, {
      applicationName: "founderos-test-overview-closed",
      max: 1,
    });
    await closed.end();
    expect(await readOverview(createDatabase(closed), workspaceId)).toEqual({
      runs: "unavailable",
      signals: "unavailable",
      opportunities: "unavailable",
      recent: "unavailable",
      pending: "unavailable",
    });
  });

  it("counts open runs of the current workspace only", async () => {
    const otherWorkspace = randomUUID();
    const registered =
      await createProjectStore(db).registerWorkspace(otherWorkspace);
    if (registered.status !== "registered") throw new Error(registered.reason);
    const conversations = createConversationStore(db);
    const start = async (projectId: string, id: string) => {
      const created = await conversations.createConversation({
        title: "Count",
        projectId,
      });
      if (created.status !== "created") throw new Error(created.reason);
      const started = await conversations.startTurn(
        {
          branchId: created.branch.id,
          content: "Hello",
          run: chatRunSpec({
            providerId: "fixture",
            billingMode: "local",
            workspace: { id, dir: "/tmp/founderos-test" },
            branchId: created.branch.id,
          }),
        },
        () => Promise.resolve(),
      );
      if (started.status !== "started") throw new Error(started.reason);
    };
    await start(registered.initialProject.id, otherWorkspace);
    expect((await readOverview(db, workspaceId)).runs).toMatchObject({
      total: 0,
    });
    await start(second, workspaceId);
    expect((await readOverview(db, workspaceId)).runs).toMatchObject({
      total: 1,
      byState: { queued: 1 },
    });
    expect((await readOverview(db, workspaceId, first)).runs).toMatchObject({
      total: 0,
    });
  });
});
