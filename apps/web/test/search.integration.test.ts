import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createContextStore,
  createDocumentService,
  createDocumentStore,
  createEmbeddingStore,
  createProjectStore,
  createSemanticSearch,
  EmbeddingError,
  type EmbeddingSetting,
} from "@founderos/agents";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { createOwnerStore, localWebConfig } from "@founderos/security";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeEmbedder } from "../../../packages/agents/test/fake-embedder";
import { csrfHeader } from "../src/csrf";
import { createDocumentApi, type DocumentApi } from "../src/documents/api";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3021" });
let api: DocumentApi;
let setting: EmbeddingSetting = { status: "not_configured" };
let semantic: () => ReturnType<typeof createSemanticSearch>;
let workspaceId: string;
let cookie: string;
let dir: string;
let first: string;
const second = randomUUID();
let pool: ReturnType<typeof createPool>;
let teardown: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const fixture = await createTestDatabase();
  pool = createPool(fixture.config, {
    applicationName: "founderos-test-search-api",
    max: 5,
  });
  teardown = async () => {
    await pool.end();
    await fixture.drop();
  };
  await runMigrations(pool);
  const db = createDatabase(pool);
  const owners = createOwnerStore(db);
  const session = await owners.redeemCode(await owners.issueCode());
  if (!session) throw new Error("Sign-in failed.");
  cookie = `${config.cookieName}=${session.token}`;

  dir = await realpath(await mkdtemp(join(tmpdir(), "search-api-")));
  await mkdir(join(dir, "brain"));
  const workspace = { id: randomUUID(), dir };
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspace.id);
  if (registered.status !== "registered") throw new Error(registered.reason);
  first = registered.initialProject.id;
  await projects.createProject({
    id: second,
    workspaceId: workspace.id,
    name: "Second",
  });
  const store = createDocumentStore(db);
  const service = createDocumentService({
    workspace,
    store,
    projects: () => projects.listProjects(workspace.id),
  });
  workspaceId = workspace.id;
  semantic = () =>
    createSemanticSearch({
      documents: store,
      embeddings: createEmbeddingStore(db),
      setting,
    });
  api = createDocumentApi({
    config,
    owners: () => owners,
    projects: () => projects,
    store: () => store,
    context: () => createContextStore(db),
    workspace: () => Promise.resolve(workspace),
    documents: () => ({
      service,
      semantic: semantic(),
      watcher: () => ({ watching: false, failed: false }),
    }),
  });
});

afterAll(async () => {
  await teardown?.();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function request(
  method: string,
  project: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(`${config.origin}/api/documents?project=${project}`, {
    method,
    headers: {
      host: config.host,
      origin: config.origin,
      cookie,
      ...(method !== "GET" && { [csrfHeader]: "1" }),
      ...(body !== undefined && { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const params = <P extends Record<string, string>>(value: P) => ({
  params: Promise.resolve(value),
});

async function made(
  content: string,
  path: string,
  project = first,
  scope: "owner" | "project" = "project",
) {
  const response = await api.create(
    request("POST", project, { scope, path, content }),
  );
  expect(response.status).toBe(201);
  return (
    (await response.json()) as { document: { id: string; revision: string } }
  ).document;
}

type Found = {
  mode: string;
  reason: string | null;
  embeddings: { embedded: number; total: number } | null;
  total: number;
  index: { pending: number; failed: number };
  results: { documentId: string; revision: string; snippet: string }[];
};

async function search(project: string, q: string, more = "") {
  const url = `${config.origin}/api/search?project=${project}&q=${encodeURIComponent(q)}${more}`;
  const response = await api.search(
    new Request(url, { headers: { host: config.host, cookie } }),
    params({}),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Found;
}

async function read(project: string, id: string, revision?: string) {
  const query = revision ? `&revision=${revision}` : "";
  const url = `${config.origin}/api/documents/${id}?project=${project}${query}`;
  const response = await api.get(
    new Request(url, { headers: { host: config.host, cookie } }),
    params({ documentId: id }),
  );
  return { status: response.status, text: await response.text() };
}

const ids = (found: Found) => found.results.map((r) => r.documentId).sort();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const file = (project: string, path: string) =>
  join(dir, `projects/${project}/${path}`);

describe("search and reads", () => {
  it("keeps projects apart in results, totals, snippets and reads", async () => {
    const mine = await made("shared words alpha", "knowledge/same.md");
    const theirs = await made(
      "shared words bravo",
      "knowledge/same.md",
      second,
    );
    for (let n = 0; n < 25; n += 1) {
      await made(`shared shared words ${n}`, `knowledge/${n}.md`, second);
    }
    const owner = await made(
      "shared words founder",
      "brain/founder.md",
      first,
      "owner",
    );

    const found = await search(first, "shared words");
    expect(found.total).toBe(1);
    expect(ids(found)).toEqual([mine.id]);
    expect(found.results[0]!.snippet).toBe("shared words alpha");
    expect((await search(first, "bravo")).total).toBe(0);
    expect(ids(await search(first, "shared", "&owner=1"))).toEqual(
      [mine.id, owner.id].sort(),
    );
    const paged = await search(first, "shared", "&offset=20");
    expect(paged).toMatchObject({ total: 1, results: [] });
    expect((await search(second, "shared")).total).toBe(26);

    const unknown = await read(first, randomUUID());
    expect(unknown.status).toBe(404);
    for (const answer of [
      await read(first, theirs.id),
      await read(first, theirs.id, theirs.revision),
      await read(first, mine.id, theirs.revision),
      await read(first, mine.id, "nonsense"),
    ]) {
      expect(answer).toEqual(unknown);
    }
    expect((await read(first, mine.id, mine.revision)).text).toContain("alpha");
    // It creates 28 documents one by one, which takes long on a busy machine.
  }, 90_000);

  it("follows edits and keeps old revisions readable only here", async () => {
    const made1 = await made("olden", "knowledge/edit.md");
    await writeFile(file(first, "knowledge/edit.md"), "newer");
    await api.reindex(request("POST", first));
    expect((await search(first, "olden")).total).toBe(0);
    expect((await search(first, "newer")).results[0]!.revision).toBe(
      sha("newer"),
    );
    expect((await read(first, made1.id, made1.revision)).text).toContain(
      "olden",
    );
    expect((await read(second, made1.id, made1.revision)).status).toBe(404);
  });

  it("never returns a chunk of a revision that is not current", async () => {
    const { id } = await made("stalemarker", "knowledge/stale.md");
    await pool.query(
      "UPDATE documents SET current_revision = $1 WHERE id = $2",
      [sha("something else"), id],
    );
    expect((await search(first, "stalemarker")).total).toBe(0);
  });

  it("hides conflicting, missing, excluded and unassigned files at once", async () => {
    const clash = "---\nid: twin\n---\nhiddenword";
    const a = await made(clash, "knowledge/twin.md");
    const gone = await made("hiddenword", "knowledge/gone.md");
    const out = await made("hiddenword too", "knowledge/out.md");
    expect((await search(first, "hiddenword")).total).toBe(3);

    await writeFile(file(first, "knowledge/copy.md"), clash);
    await unlink(file(first, "knowledge/gone.md"));
    await mkdir(join(dir, "knowledge"), { recursive: true });
    await writeFile(join(dir, "knowledge/loose.md"), "hiddenword loose");
    await api.reindex(request("POST", first));
    const at = params({ documentId: out.id });
    expect((await api.exclude(request("POST", second), at)).status).toBe(404);
    expect((await api.exclude(request("POST", first), at)).status).toBe(200);

    expect((await search(first, "hiddenword")).total).toBe(0);
    for (const { id, revision } of [a, gone, out]) {
      expect((await read(first, id, revision)).status).toBe(404);
    }
    for (const { id } of [a, out]) {
      expect((await read(first, id)).status).toBe(404);
    }
    // A missing document keeps its history listing, without any text.
    const lost = await read(first, gone.id);
    expect(JSON.parse(lost.text)).toMatchObject({ content: null });
    expect(lost.text).not.toContain("hiddenword");
    expect((await read(second, gone.id)).status).toBe(404);

    // The exclusion survives a reconcile and ends only on request.
    await api.reindex(request("POST", first));
    expect((await search(first, "too")).total).toBe(0);
    expect((await api.include(request("POST", second), at)).status).toBe(404);
    expect((await api.include(request("POST", first), at)).status).toBe(200);
    expect(ids(await search(first, "hiddenword"))).toEqual([out.id]);
  });

  it("never returns a held document, even before it is marked", async () => {
    const { id, revision } = await made("heldmarker", "knowledge/held.md");
    await pool.query(
      `INSERT INTO document_problems (workspace_id, path, reason)
       VALUES ($1, $2, $3)`,
      [workspaceId, `projects/${first}/knowledge/held.md`, `h:${id}`],
    );
    expect((await search(first, "heldmarker")).total).toBe(0);
    expect((await read(first, id, revision)).status).toBe(404);
  });

  it("answers malformed and unbounded queries plainly", async () => {
    expect((await search(first, '"(((&|!:*')).total).toBe(0);
    for (const q of ["", "x".repeat(201), "a\0b"]) {
      const url = `${config.origin}/api/search?project=${first}&q=${encodeURIComponent(q)}`;
      const response = await api.search(
        new Request(url, { headers: { host: config.host, cookie } }),
        params({}),
      );
      expect(response.status).toBe(400);
    }
  });
});

describe("search by meaning", () => {
  const configured = (modelId?: string): EmbeddingSetting => ({
    status: "configured",
    embedder: fakeEmbedder(modelId),
  });

  it("falls back to text with a reason, then ranks within the project", async () => {
    const mine = await made("automobile notes", "knowledge/ride.md");
    const theirs = await made("car car car", "knowledge/ride.md", second);
    expect(await search(first, "car")).toMatchObject({
      mode: "text",
      reason: "not_configured",
      total: 0,
    });

    setting = configured();
    const partly = await search(first, "car");
    expect(partly).toMatchObject({ mode: "text", reason: "partly_indexed" });
    expect(partly.embeddings!.embedded).toBeLessThan(partly.embeddings!.total);

    // The search above started a run; wait for one that sees everything.
    await semantic().index(workspaceId);
    const hybrid = await search(first, "car");
    expect(hybrid).toMatchObject({ mode: "hybrid", reason: null });
    expect(hybrid.results[0]!.documentId).toBe(mine.id);
    expect(ids(hybrid)).not.toContain(theirs.id);
    expect(hybrid.total).toBe(hybrid.embeddings!.total);

    const at = params({ documentId: mine.id });
    await api.exclude(request("POST", first), at);
    expect(ids(await search(first, "car"))).not.toContain(mine.id);
  });

  it("never mixes profiles and reports a failing service", async () => {
    setting = configured("another");
    expect(await search(first, "car")).toMatchObject({
      reason: "partly_indexed",
      embeddings: { embedded: 0 },
    });
    await semantic().index(workspaceId);

    const broken = fakeEmbedder();
    broken.embed = () => Promise.reject(new Error("down"));
    setting = { status: "configured", embedder: broken };
    expect(await search(first, "car")).toMatchObject({
      mode: "text",
      reason: "unreachable",
    });
    broken.embed = (texts) => Promise.resolve(texts.map(() => [1]));
    expect((await search(first, "car")).reason).toBe("wrong_dimension");
    setting = { status: "not_configured" };
  });
});

describe("refused passages", () => {
  it("are skipped, counted and not retried", async () => {
    await made("unembeddable passage", "knowledge/refused.md");
    await made("fine passage", "knowledge/accepted.md");
    const picky = fakeEmbedder("picky");
    const sent: string[] = [];
    const embed = picky.embed.bind(picky);
    picky.embed = (texts) => {
      sent.push(...texts);
      return texts.some((text) => text.includes("unembeddable"))
        ? Promise.reject(new EmbeddingError("rejected"))
        : embed(texts);
    };
    setting = { status: "configured", embedder: picky };
    const instance = semantic();
    const request = {
      projectId: first,
      includeOwner: false,
      query: "passage",
      limit: 20,
      offset: 0,
    };

    await instance.index(workspaceId);
    const answer = await instance.search(workspaceId, request);
    expect(answer).toMatchObject({ mode: "hybrid", reason: null });
    const { embedded, total, refused } = answer.embeddings!;
    expect(refused).toBe(1);
    expect(embedded).toBe(total - 1);

    sent.length = 0;
    await instance.index(workspaceId);
    expect(sent).toEqual([]);
    setting = { status: "not_configured" };
  });

  it("are not recorded while the service refuses everything", async () => {
    await made("waiting passage", "knowledge/waiting.md");
    const embedder = fakeEmbedder("moody");
    const embed = embedder.embed.bind(embedder);
    embedder.embed = () => Promise.reject(new EmbeddingError("rejected"));
    setting = { status: "configured", embedder };
    const instance = semantic();
    await instance.index(workspaceId);

    embedder.embed = embed;
    await instance.index(workspaceId);
    const answer = await instance.search(workspaceId, {
      projectId: first,
      includeOwner: false,
      query: "waiting",
      limit: 20,
      offset: 0,
    });
    expect(answer).toMatchObject({ mode: "hybrid", reason: null });
    const { embedded, total, refused } = answer.embeddings!;
    expect(refused).toBe(0);
    expect(embedded).toBe(total);
    setting = { status: "not_configured" };
  });
});

describe("assigning onto an excluded path", () => {
  it("is refused with a reason and moves nothing", async () => {
    const { id } = await made("kept out", "knowledge/taken.md");
    await api.exclude(request("POST", first), params({ documentId: id }));
    await unlink(file(first, "knowledge/taken.md"));
    await mkdir(join(dir, "knowledge"), { recursive: true });
    await writeFile(join(dir, "knowledge/taken.md"), "newcomer");
    await api.reindex(request("POST", first));

    const response = await api.assign(
      request("POST", first, {
        path: "knowledge/taken.md",
        folder: "knowledge",
      }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "excluded" } });
    expect(await readFile(join(dir, "knowledge/taken.md"), "utf8")).toBe(
      "newcomer",
    );
  });
});

describe("another workspace", () => {
  it("is out of reach of search and reads", async () => {
    const other = {
      id: randomUUID(),
      dir: await realpath(await mkdtemp(join(tmpdir(), "search-other-"))),
    };
    try {
      await mkdir(join(other.dir, "brain"));
      const db = createDatabase(pool);
      const projects = createProjectStore(db);
      const registered = await projects.registerWorkspace(other.id);
      if (registered.status !== "registered")
        throw new Error("Not registered.");
      const projectId = registered.initialProject.id;
      const made = await createDocumentService({
        workspace: other,
        store: createDocumentStore(db),
        projects: () => projects.listProjects(other.id),
      }).create({
        projectId,
        scope: "project",
        path: "knowledge/far.md",
        content: "faraway automobile",
      });
      if (made.status !== "saved") throw new Error(made.status);

      setting = { status: "configured", embedder: fakeEmbedder() };
      await semantic().index(other.id);
      await semantic().index(workspaceId);
      expect(ids(await search(first, "faraway"))).not.toContain(
        made.document.id,
      );
      expect(
        await semantic().search(workspaceId, {
          projectId,
          includeOwner: false,
          query: "faraway",
          limit: 20,
          offset: 0,
        }),
      ).toMatchObject({ total: 0 });
      expect((await read(first, made.document.id)).status).toBe(404);
      expect((await read(projectId, made.document.id)).status).toBe(404);
    } finally {
      setting = { status: "not_configured" };
      await rm(other.dir, { recursive: true, force: true });
    }
  });
});
