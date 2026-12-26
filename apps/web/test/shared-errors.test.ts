import { createDocumentApi } from "../src/documents/api";
import { KnowledgeError } from "@founderos/knowledge";
import { localWebConfig } from "@founderos/security";
import { expect, it } from "vitest";
import { csrfHeader } from "../src/csrf";
import { createKnowledgeApi } from "../src/knowledge/api";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3001" });
const projectId = "1c4a7b63-8a5f-4d1f-8b1e-2d3c4b5e6f70";

/** The class as another built route has it. */
class OtherCopy extends Error {
  override readonly name = "KnowledgeError";
  readonly code = "invalid_path";
}

const project = { id: projectId, isInitial: true, archivedAt: null };
const options = {
  config,
  owners: () => ({
    getOwner: () => Promise.resolve({ id: 1, onboardingCompletedAt: null }),
  }),
  workspace: () => Promise.resolve({ id: "w", dir: "/srv/space" }),
  projects: () => ({
    getProject: () => Promise.resolve(project),
    getInitialProject: () => Promise.resolve(project),
  }),
};
const headers = {
  host: config.host,
  origin: config.origin,
  "content-type": "application/json",
  cookie: `${config.cookieName}=${"a".repeat(64)}`,
  [csrfHeader]: "1",
};
const errors = [
  new KnowledgeError("invalid_path", "synthetic"),
  new OtherCopy(),
];

async function expectNamed(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: { code: "invalid_path" } });
}

it.each(errors)(
  "names a refusal of the documents service, whichever route made it",
  async (error) => {
    const api = createDocumentApi({
      ...options,
      documents: () => ({ service: { create: () => Promise.reject(error) } }),
    } as unknown as Parameters<typeof createDocumentApi>[0]);
    await expectNamed(
      await api.create(
        new Request(`${config.origin}/api/documents?project=${projectId}`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            scope: "project",
            path: "../escape.md",
            content: "x",
          }),
        }),
      ),
    );
  },
);

it.each(errors)(
  "names a refusal of the knowledge service, whichever route made it",
  async (error) => {
    const api = createKnowledgeApi({
      ...options,
      knowledge: () => ({ list: () => Promise.reject(error) }),
    } as unknown as Parameters<typeof createKnowledgeApi>[0]);
    await expectNamed(
      await api.list(
        new Request(`${config.origin}/api/knowledge?project=${projectId}`, {
          headers,
        }),
      ),
    );
  },
);

it("marks new starter files and reports one it could not mark", async () => {
  const created = [
    { file: "brain/strategy.md", projectId, documentId: "a", fresh: true },
    { file: "brain/configuration.md", projectId, documentId: "b", fresh: true },
  ];
  const calls: unknown[][] = [];
  const api = createDocumentApi({
    ...options,
    documents: () => ({
      service: {
        applyPreferences: () => Promise.resolve(created),
        copyPreferences: () =>
          Promise.resolve([{ ...created[0], fresh: false }]),
      },
    }),
    context: () => ({
      setRole: (...args: unknown[]) => {
        calls.push(args);
        return args[2] === "a"
          ? Promise.resolve({ status: "saved" })
          : Promise.reject(new Error("synthetic"));
      },
    }),
  } as unknown as Parameters<typeof createDocumentApi>[0]);
  const post = (path: string, body?: unknown) =>
    new Request(`${config.origin}${path}?project=${projectId}`, {
      method: "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const added = await api.applyPreferences(
    post("/api/documents/preferences", { "brain/strategy.md": "x" }),
  );
  expect(await added.json()).toEqual({
    created: ["brain/strategy.md", "brain/configuration.md"],
    unmarked: ["brain/configuration.md"],
  });
  expect(calls).toEqual([
    ["w", projectId, "a", "preference"],
    ["w", projectId, "b", "preference"],
  ]);

  // A path that held a document keeps its mark or lack of one.
  calls.length = 0;
  const copied = await api.copyPreferences(
    post("/api/documents/preferences/copy"),
  );
  expect(await copied.json()).toEqual({
    created: ["brain/strategy.md"],
    unmarked: [],
  });
  expect(calls).toEqual([]);
});
