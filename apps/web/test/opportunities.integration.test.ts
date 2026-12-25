import { randomUUID } from "node:crypto";
import {
  createOpportunityStore,
  createProjectStore,
  createSignalStore,
} from "@founderos/agents";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { createOwnerStore, localWebConfig } from "@founderos/security";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { csrfHeader } from "../src/csrf";
import { createOpportunityApi } from "../src/opportunities/api";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3023" });
let api: ReturnType<typeof createOpportunityApi>;
let signals: ReturnType<typeof createSignalStore>;
let cookie: string;
let first: string;
const workspaceId = randomUUID();
const second = randomUUID();
let teardown: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const fixture = await createTestDatabase();
  const pool = createPool(fixture.config, {
    applicationName: "founderos-test-opportunities-api",
    max: 5,
  });
  teardown = async () => {
    await pool.end();
    await fixture.drop();
  };
  await runMigrations(pool);
  const db = createDatabase(pool);
  signals = createSignalStore(db);
  const owners = createOwnerStore(db);
  const session = await owners.redeemCode(await owners.issueCode());
  if (!session) throw new Error("Sign-in failed.");
  cookie = `${config.cookieName}=${session.token}`;
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspaceId);
  if (registered.status !== "registered") throw new Error(registered.reason);
  first = registered.initialProject.id;
  await projects.createProject({ id: second, workspaceId, name: "Second" });
  api = createOpportunityApi({
    config,
    owners: () => owners,
    projects: () => projects,
    store: () => createOpportunityStore(db),
    workspace: () => Promise.resolve({ id: workspaceId }),
  });
});

afterAll(async () => {
  await teardown?.();
});

function request(project: string, body?: unknown, headers = {}) {
  return new Request(`${config.origin}/api/opportunities?project=${project}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      host: config.host,
      origin: config.origin,
      cookie,
      ...(body !== undefined && {
        [csrfHeader]: "1",
        "content-type": "application/json",
      }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("opportunities API", () => {
  it("checks the request and keeps records and links in their project", async () => {
    const captured = await signals.capture(
      { workspaceId, projectId: first },
      { content: "A text." },
    );
    if (captured.status === "rejected") throw new Error(captured.reason);
    const link = {
      signalId: captured.id,
      insightId: null,
      role: "supports",
      note: "",
    };
    const sent = { id: randomUUID(), fields: { name: "Idea" }, link };
    expect(
      (await api.links(request(first, undefined, { cookie: "" }))).status,
    ).toBe(401);
    expect(
      (
        await api.createFromEvidence(
          request(first, sent, { origin: "https://example.com" }),
        )
      ).status,
    ).toBe(403);
    expect((await api.createFromEvidence(request(second, sent))).status).toBe(
      404,
    );
    expect((await api.createFromEvidence(request(first, sent))).status).toBe(
      201,
    );

    const context = { params: Promise.resolve({ opportunityId: sent.id }) };
    expect((await api.get(request(second), context)).status).toBe(404);
    expect(
      (await api.act(request(second, { action: "link", ...link }), context))
        .status,
    ).toBe(404);
    expect((await api.links(request(randomUUID()))).status).toBe(404);
    expect(await (await api.links(request(second))).json()).toEqual({
      links: [],
      signals: [],
      insights: [],
    });
    expect(await (await api.list(request(second))).json()).toMatchObject({
      opportunities: [],
    });
  });
});
