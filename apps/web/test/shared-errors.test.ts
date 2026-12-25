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
