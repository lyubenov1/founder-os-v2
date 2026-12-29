import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { localWebConfig } from "@founderos/security";
import { expect, it, vi } from "vitest";
import { createChatApi } from "../src/chat/api";
import { createRedactor } from "../src/chat/projection";
import { createContextApi } from "../src/context/api";
import { csrfHeader } from "../src/csrf";
import { createDocumentApi } from "../src/documents/api";
import { createHistoryApi } from "../src/history/api";
import { createGrowthApi } from "../src/growth/api";
import { createKnowledgeApi } from "../src/knowledge/api";
import { createOpportunityApi } from "../src/opportunities/api";
import { createSignalApi } from "../src/signals/api";
import { createVentureApi } from "../src/ventures/api";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3027" });
const projectId = randomUUID();
const workspace = { id: randomUUID(), dir: "/synthetic/workspace" };
const token = "a".repeat(64);
const unexpected = () => {
  throw new Error("Reached an unexpected dependency");
};
const unavailable = () => Promise.resolve(null);
const scoped = {
  config,
  owners: () => ({
    getOwner: () =>
      Promise.resolve({ id: 1, onboardingCompletedAt: new Date() }),
  }),
  projects: () => ({
    getProject: () => Promise.resolve({ id: projectId, archivedAt: null }),
    getInitialProject: unexpected,
    listProjects: unexpected,
  }),
  workspace: () => Promise.resolve(workspace),
};
const documents = createDocumentApi({
  ...scoped,
  store: unexpected,
  documents: () => ({ service: {} as never, watcher: unexpected }),
} as unknown as Parameters<typeof createDocumentApi>[0]);
const chat = createChatApi({
  ...scoped,
  workspace: unavailable,
  conversations: unexpected,
  runs: unexpected,
  approvals: unexpected,
  context: unexpected,
  enqueue: unexpected,
  fixtureEnabled: false,
  redact: createRedactor([]),
} as unknown as Parameters<typeof createChatApi>[0]);
const fixtures = {
  signals: createSignalApi({
    ...scoped,
    store: () => ({
      capture: rejectInvalid,
      addClaim: rejectInvalid,
      correctClaim: rejectInvalid,
      addAssessment: rejectInvalid,
      addInsight: rejectInvalid,
    }),
  } as unknown as Parameters<typeof createSignalApi>[0]),
  opportunities: createOpportunityApi({
    ...scoped,
    store: () => ({
      create: rejectInvalid,
      edit: rejectInvalid,
      createFromEvidence: rejectInvalid,
      setWeights: rejectInvalid,
    }),
  } as unknown as Parameters<typeof createOpportunityApi>[0]),
  ventures: createVentureApi({
    ...scoped,
    store: () => ({ edit: rejectInvalid }),
  } as unknown as Parameters<typeof createVentureApi>[0]),
  growth: createGrowthApi({
    ...scoped,
    store: () => ({}),
  } as unknown as Parameters<typeof createGrowthApi>[0]),
  knowledge: createKnowledgeApi({
    ...scoped,
    knowledge: () => ({}),
  } as unknown as Parameters<typeof createKnowledgeApi>[0]),
  context: createContextApi({
    ...scoped,
    context: unexpected,
  } as unknown as Parameters<typeof createContextApi>[0]),
  history: createHistoryApi({
    ...scoped,
    history: unexpected,
    runs: unexpected,
    approvals: unexpected,
    context: unexpected,
    conversations: unexpected,
    redact: createRedactor([]),
  } as unknown as Parameters<typeof createHistoryApi>[0]),
  documents,
  chat,
};

/** A store that must see no body when the request was refused. */
function rejectInvalid(...args: unknown[]) {
  expect(args.at(-1)).toBeUndefined();
  return Promise.resolve({ status: "rejected", reason: "invalid_input" });
}

vi.doMock("../src/chat/live", () => ({ chatApi: fixtures.chat }));
vi.doMock("../src/context/live", () => ({ contextApi: fixtures.context }));
vi.doMock("../src/documents/live", () => ({ documentApi: fixtures.documents }));
vi.doMock("../src/history/live", () => ({ historyApi: fixtures.history }));
vi.doMock("../src/knowledge/live", () => ({
  knowledgeApi: fixtures.knowledge,
}));
vi.doMock("../src/opportunities/live", () => ({
  opportunityApi: fixtures.opportunities,
}));
vi.doMock("../src/signals/live", () => ({ signalApi: fixtures.signals }));
vi.doMock("../src/growth/live", () => ({ growthApi: fixtures.growth }));
vi.doMock("../src/ventures/live", () => ({ ventureApi: fixtures.ventures }));
declare global {
  interface ImportMeta {
    glob<T>(pattern: string): Record<string, () => Promise<T>>;
  }
}
const routeModules = import.meta.glob<
  Partial<Record<"GET" | "POST" | "PUT", Handler>>
>("../app/api/**/route.ts");
const modulePaths = new Map(
  Object.keys(routeModules).map((file) => [
    file
      .replace("../app/api/", "")
      .replace("/route.ts", "")
      .replaceAll("[seq]", "1")
      .replace(/\[[^\]]+\]/g, "id"),
    file,
  ]),
);

type Handler = (request: Request, context: never) => Promise<Response>;
type Case = [string, "GET" | "POST" | "PUT", Handler, boolean?];
const {
  signals: s,
  opportunities: o,
  ventures: v,
  growth: g,
  context: c,
  knowledge: k,
  history: h,
} = fixtures;
const d = documents;
const cases: Case[] = [
  ["signals", "GET", s.list],
  ["signals", "POST", s.capture, true],
  ["signals/id", "GET", s.get],
  ["signals/id/analyses", "GET", s.analyses],
  ["signals/id/analyses", "POST", s.analyse, true],
  ["signals/id/analyses/id", "GET", s.analysis],
  ["signals/id/archive", "POST", s.archive, true],
  ["signals/id/assessments", "POST", s.assess, true],
  ["signals/id/claims", "POST", s.addClaim, true],
  ["signals/id/claims/id", "POST", s.correctClaim, true],
  ["signals/id/export", "GET", s.export],
  ["signals/id/insights", "POST", s.addInsight, true],
  ["signals/insights", "GET", s.insights],
  ["opportunities", "GET", o.list],
  ["opportunities", "POST", o.create, true],
  ["opportunities/id", "GET", o.get],
  ["opportunities/id", "PUT", o.edit, true],
  ["opportunities/id/actions", "POST", o.act, true],
  ["opportunities/links", "GET", o.links],
  ["opportunities/links", "POST", o.createFromEvidence, true],
  ["opportunities/weights", "PUT", o.setWeights, true],
  ["ventures", "GET", v.list],
  ["ventures/id", "GET", v.get],
  ["ventures/id", "PUT", v.edit, true],
  ["ventures/id/actions", "POST", v.act, true],
  ["ventures/id/export", "GET", v.export],
  ["growth", "GET", g.overview],
  ["growth/actions", "POST", g.act, true],
  ["growth/id", "GET", g.getLead],
  ["growth/id/actions", "POST", g.actOnLead, true],
  ["context", "GET", c.get],
  ["context", "POST", c.change, true],
  ["knowledge", "GET", k.list],
  ["knowledge", "POST", k.create, true],
  ["knowledge/source", "GET", k.source],
  ["knowledge/id", "GET", k.get],
  ["knowledge/id/versions", "POST", k.edit, true],
  ["knowledge/id/decision", "POST", k.decide, true],
  ["knowledge/id/apply", "POST", k.apply],
  ["knowledge/id/undo", "POST", k.undo],
  ["history/runs", "GET", h.listRuns],
  ["history/runs/id", "GET", h.getRun],
  ["history/runs/id/export", "GET", h.exportRun],
  ["history/conversations/id/export", "GET", h.exportConversation],
  ["history/approvals", "GET", h.listApprovals],
  ["history/approvals/count", "GET", h.countPending],
  ["runs/id/rerun", "POST", chat.rerun, true],
  ["runs/id", "GET", chat.getRun],
  ["runs/id/events", "GET", chat.runEvents],
  ["runs/id/cancel", "POST", chat.cancelRun],
  ["approvals/id/decision", "POST", chat.decideApproval, true],
  ["branches/id", "GET", chat.getBranch],
  ["branches/id/turns", "GET", chat.forecastTurn],
  ["branches/id/turns", "POST", chat.startTurn, true],
  ["documents", "GET", d.list],
  ["documents", "POST", d.create, true],
  ["documents/id", "GET", d.get],
  ["documents/id", "PUT", d.save, true],
  ["documents/id/exclude", "POST", d.exclude],
  ["documents/id/include", "POST", d.include],
  ["documents/id/rename", "POST", d.rename, true],
  ["documents/id/resolve", "POST", d.resolve, true],
  ["documents/id/revisions/1", "GET", d.revision],
  ["documents/assign", "POST", d.assign, true],
  ["documents/complete", "POST", d.complete, true],
  ["documents/reindex", "POST", d.reindex],
  ["documents/preferences", "GET", d.preferences],
  ["documents/preferences", "POST", d.applyPreferences, true],
  ["documents/preferences/copy", "POST", d.copyPreferences],
  ["search", "GET", d.search],
  ["projects", "GET", chat.listProjects],
  ["projects", "POST", chat.createProject, true],
  ["conversations", "GET", chat.listConversations],
  ["conversations", "POST", chat.createConversation, true],
  ["conversations/id", "GET", chat.getConversation],
  ["conversations/id", "PUT", chat.renameConversation, true],
  ["branches", "POST", chat.createBranch, true],
];

const id = randomUUID();
const params = {
  params: Promise.resolve({
    signalId: id,
    claimId: id,
    opportunityId: id,
    ventureId: id,
    leadId: id,
    proposalId: id,
    runId: id,
    approvalId: id,
    branchId: id,
    conversationId: id,
    documentId: id,
    seq: "1",
  }),
};

/*
 * Every route file is loaded with an API whose stores fail when reached, so an
 * unguarded handler, or one wired to another method, does not pass.
 */
it.each(cases)(
  "%s %s applies the request boundary",
  async (path, method, expectedHandler, json) => {
    const modulePath = modulePaths.get(path);
    expect(modulePath).toBeDefined();
    const handler = (await routeModules[modulePath!]!())[method]!;
    expect(handler).toBe(expectedHandler);
    const request = (overrides: Record<string, string>, body?: string) =>
      new Request(`${config.origin}/api/${path}?project=${projectId}`, {
        method,
        headers: {
          host: config.host,
          origin: config.origin,
          cookie: `${config.cookieName}=${token}`,
          [csrfHeader]: "1",
          "content-type": "application/json",
          ...overrides,
        },
        body,
      });
    const call = (overrides: Record<string, string>, body?: string) =>
      handler(request(overrides, body), params as never);
    expect((await call({ cookie: "" })).status).toBe(401);
    expect((await call({ origin: "https://foreign.invalid" })).status).toBe(
      403,
    );
    expect((await call({ host: "foreign.invalid" })).status).toBe(403);
    expect((await call({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    if (method !== "GET")
      expect((await call({ [csrfHeader]: "" })).status).toBe(403);
    if (json) {
      const rejectedHeaders: Record<string, string>[] = [
        { "content-type": "text/plain" },
        { "content-length": String(8 * 1024 * 1024) },
      ];
      for (const headers of rejectedHeaders) {
        const input = request(headers, "{}");
        const read = vi.spyOn(input, "body", "get");
        expect((await handler(input, params as never)).status).toBe(400);
        expect(read).not.toHaveBeenCalled();
      }
      const input = request({}, " ".repeat(8 * 1024 * 1024) + "{}");
      const cancel = vi.spyOn(ReadableStreamDefaultReader.prototype, "cancel");
      try {
        expect((await handler(input, params as never)).status).toBe(400);
        expect(cancel).toHaveBeenCalledOnce();
      } finally {
        cancel.mockRestore();
      }
    } else if (method !== "GET") {
      const input = request(
        { "content-type": "text/plain" },
        " ".repeat(8 * 1024 * 1024),
      );
      const read = vi.spyOn(input, "body", "get");
      await handler(input, params as never);
      expect(read).not.toHaveBeenCalled();
    }
  },
);

// The stores fail when reached, so a refusal here never comes from a lookup.
it.each(["?project=unverified", "?project=", ""])(
  "refuses every project-scoped record for %j",
  async (query) => {
    const scopedChat = createChatApi({
      ...scoped,
      projects: () => ({
        getInitialProject: () => Promise.resolve({ id: projectId }),
        getProject: unexpected,
      }),
      conversations: unexpected,
      runs: unexpected,
      approvals: unexpected,
      context: unexpected,
      enqueue: unexpected,
      fixtureEnabled: false,
      redact: createRedactor([]),
    } as unknown as Parameters<typeof createChatApi>[0]);
    const handlers = [
      scopedChat.listConversations,
      scopedChat.getConversation,
      scopedChat.getBranch,
      scopedChat.getRun,
      scopedChat.runEvents,
      scopedChat.cancelRun,
      h.listRuns,
      h.getRun,
      h.exportRun,
      h.listApprovals,
      c.get,
      k.list,
      // Naming no project means the initial one here; an empty name does not.
      ...(query === "" ? [] : [h.countPending, s.list, o.list, v.list, d.list]),
    ] as Handler[];
    for (const handler of handlers) {
      const response = await handler(
        new Request(`${config.origin}/api/any${query}`, {
          method: handler === scopedChat.cancelRun ? "POST" : "GET",
          headers: {
            host: config.host,
            origin: config.origin,
            cookie: `${config.cookieName}=${token}`,
            [csrfHeader]: "1",
          },
        }),
        params as never,
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: { code: "invalid_input" },
      });
    }
  },
);

it("covers every method of every route file", () => {
  // These have their own guards and tests.
  const own = /^(auth|codex-plan)\/|^(onboarding|runtime-identity)$/;
  const found = [...modulePaths]
    .filter(([path]) => !own.test(path))
    .flatMap(([path, file]) =>
      [
        ...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(
          /export (?:const|(?:async )?function) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/g,
        ),
      ].map((match) => `${path} ${match[1]}`),
    );
  expect(cases.map(([path, method]) => `${path} ${method}`).sort()).toEqual(
    found.sort(),
  );
});

it("does not find the documents of an archived project", async () => {
  const project = { id: projectId, archivedAt: new Date() };
  const api = createDocumentApi({
    ...scoped,
    projects: () => ({
      getProject: () => Promise.resolve(project),
      getInitialProject: () => Promise.resolve(project),
    }),
    store: unexpected,
    documents: () => ({ service: {} as never, watcher: unexpected }),
  } as unknown as Parameters<typeof createDocumentApi>[0]);
  for (const handler of [api.list, api.search, api.create, api.reindex]) {
    const mutation = handler === api.create || handler === api.reindex;
    const call = (query: string) =>
      handler(
        new Request(`${config.origin}/api/any?q=a${query}`, {
          method: mutation ? "POST" : "GET",
          headers: {
            host: config.host,
            origin: config.origin,
            cookie: `${config.cookieName}=${token}`,
            [csrfHeader]: "1",
          },
        }),
        params,
      );
    expect((await call(`&project=${projectId}`)).status).toBe(404);
    // Without a name it is the initial project, here archived too.
    expect((await call("")).status).toBe(503);
  }
});
