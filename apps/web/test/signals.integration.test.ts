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
import { createSignalApi, type SignalApiOptions } from "../src/signals/api";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3022" });
let api: ReturnType<typeof createSignalApi>;
let cookie: string;
let first: string;
let opportunities: ReturnType<typeof createOpportunityStore>;
const second = randomUUID();
const archived = randomUUID();
let teardown: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const fixture = await createTestDatabase();
  const pool = createPool(fixture.config, {
    applicationName: "founderos-test-signals-api",
    max: 5,
  });
  teardown = async () => {
    await pool.end();
    await fixture.drop();
  };
  await runMigrations(pool);
  const db = createDatabase(pool);
  opportunities = createOpportunityStore(db);
  const owners = createOwnerStore(db);
  const session = await owners.redeemCode(await owners.issueCode());
  if (!session) throw new Error("Sign-in failed.");
  cookie = `${config.cookieName}=${session.token}`;
  const workspace = { id: randomUUID(), dir: "/synthetic/workspace" };
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspace.id);
  if (registered.status !== "registered") throw new Error(registered.reason);
  first = registered.initialProject.id;
  await projects.createProject({
    id: second,
    workspaceId: workspace.id,
    name: "Second",
  });
  await projects.createProject({
    id: archived,
    workspaceId: workspace.id,
    name: "Archived",
  });
  await pool.query("UPDATE projects SET archived_at = now() WHERE id = $1", [
    archived,
  ]);
  api = createSignalApi({
    config,
    owners: () => owners,
    projects: () => projects,
    store: () => createSignalStore(db),
    workspace: () => Promise.resolve(workspace),
    // Not reached: analyses have their own test file.
    chat: {} as SignalApiOptions["chat"],
  });
});

afterAll(async () => {
  await teardown?.();
});

function request(path: string, body?: unknown, headers = {}) {
  return new Request(`${config.origin}/api/signals${path}`, {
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

describe("signals API", () => {
  it("answers not found for an archived project", async () => {
    const path = `?project=${archived}`;
    expect((await api.list(request(path))).status).toBe(404);
    expect((await api.insights(request(path))).status).toBe(404);
    expect((await api.capture(request(path, { content: "x" }))).status).toBe(
      404,
    );
  });

  it("answers a changed repeat and a stale assessment as conflicts", async () => {
    const captured = await api.capture(request("", { content: "Repeats." }));
    const { id } = (await captured.json()) as { id: string };
    const context = { params: Promise.resolve({ signalId: id }) };
    const claim = { id: randomUUID(), statement: "One", kind: "fact" };
    const add = (body: object) => api.addClaim(request("", body), context);
    expect((await add(claim)).status).toBe(200);
    expect((await add(claim)).status).toBe(200);
    expect((await add({ ...claim, statement: "Two" })).status).toBe(409);
    const assess = (summary: string) =>
      api.assess(
        request("", { expectedVersion: 0, verdict: "actionable", summary }),
        context,
      );
    expect((await assess("One")).status).toBe(200);
    expect((await assess("Two")).status).toBe(409);
  });

  it("checks the request, scopes by project and exports a download", async () => {
    expect(
      (await api.list(request("", undefined, { cookie: "" }))).status,
    ).toBe(401);
    expect(
      (
        await api.capture(
          request("", { content: "x" }, { origin: "https://example.com" }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await api.capture(
          request("", {
            content: "x",
            sourceUrl: "https://user:pw@example.com",
          }),
        )
      ).status,
    ).toBe(400);
    const created = await api.capture(
      request(`?project=${first}`, { content: "An article." }),
    );
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const again = await api.capture(request("", { content: "An article." }));
    expect(await again.json()).toEqual({ status: "existing", id });

    const context = { params: Promise.resolve({ signalId: id }) };
    expect(
      (await api.get(request(`/${id}?project=${second}`), context)).status,
    ).toBe(404);
    expect(
      (
        await api.export(
          request(`/${id}/export?format=md&project=${second}`),
          context,
        )
      ).status,
    ).toBe(404);
    const exported = await api.export(
      request(`/${id}/export?format=md&project=${first}`),
      context,
    );
    expect(exported.headers.get("content-disposition")).toContain("attachment");
    expect(await exported.text()).toContain("An article.");

    // Exports name the linked opportunities, not removed ones.
    const link = {
      signalId: id,
      insightId: null,
      role: "supports",
      note: "",
    };
    const make = async (name: string) => {
      const opportunityId = randomUUID();
      await opportunities.createFromEvidence(first, {
        id: opportunityId,
        fields: { name },
        link,
      });
      return opportunityId;
    };
    await make("Kept idea");
    const dropped = await make("Dropped idea");
    const [removed] = (await opportunities.get(first, dropped))!.links;
    await opportunities.unlink(first, dropped, { linkId: removed!.id });
    for (const format of ["md", "json"]) {
      const text = await (
        await api.export(
          request(`/${id}/export?format=${format}&project=${first}`),
          context,
        )
      ).text();
      expect(text).toContain("Kept idea");
      expect(text).not.toContain("Dropped idea");
    }
  });
});
