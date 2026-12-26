import {
  createContextStore,
  createDocumentService,
  createDocumentStore,
  createDocumentWatcher,
  createEmbeddingStore,
  createProjectStore,
  createSemanticSearch,
  embeddingSetting,
} from "@founderos/agents";
import { localWebConfig } from "@founderos/security";
import { webDatabase, webOwnerStore } from "../live-auth";
import { logFailure } from "../log-failure";
import { webWorkspace } from "../web-workspace";
import { createDocumentApi } from "./api";

type Workspace = { id: string; dir: string };

function start({ id, dir }: Workspace) {
  // One per workspace, so only one embedding run happens at a time.
  const semantic = createSemanticSearch({
    documents: createDocumentStore(webDatabase()),
    embeddings: createEmbeddingStore(webDatabase()),
    setting: embeddingSetting(process.env),
  });
  const projects = createProjectStore(webDatabase());
  const service = createDocumentService({
    workspace: { id, dir },
    store: createDocumentStore(webDatabase()),
    projects: () => projects.listProjects(id),
  });
  const watcher = createDocumentWatcher({
    dir,
    reconcile: async () => {
      await service.reconcile();
      // Embedding is slow and must not hold up the scan.
      void semantic.index(id).catch((error: unknown) => {
        logFailure("embedding", error);
      });
    },
  });
  void watcher.start();
  return { service, semantic, watcher: watcher.status };
}

// One per process: development reloads evaluate this module again.
const shared = globalThis as {
  founderosDocuments?: Map<string, ReturnType<typeof start>>;
};

export function documentsFor(workspace: Workspace) {
  const running = (shared.founderosDocuments ??= new Map<
    string,
    ReturnType<typeof start>
  >());
  const key = `${workspace.id}\0${workspace.dir}`;
  let entry = running.get(key);
  if (!entry) running.set(key, (entry = start(workspace)));
  return entry;
}

/** Starts indexing when the server starts. A failure is retried on first use. */
export async function startDocuments() {
  const workspace = await webWorkspace();
  if (workspace) documentsFor(workspace);
}

export const documentApi = createDocumentApi({
  config: localWebConfig(),
  owners: webOwnerStore,
  projects: () => createProjectStore(webDatabase()),
  store: () => createDocumentStore(webDatabase()),
  context: () => createContextStore(webDatabase()),
  workspace: webWorkspace,
  documents: documentsFor,
});
