import type {
  DocumentProblem,
  DocumentRecord,
  DocumentStore,
  RevisionRecord,
} from "../src/documents.js";

/** An in-memory store, so the service's file behaviour runs without a database. */
export function memoryStore() {
  const documents = new Map<string, DocumentRecord>();
  const history = new Map<string, RevisionRecord[]>();
  let problems: DocumentProblem[] = [];
  const store: DocumentStore = {
    atChunkLimit: () => Promise.resolve(new Set<string>()),
    list: (workspaceId) =>
      Promise.resolve(
        [...documents.values()].filter((d) => d.workspaceId === workspaceId),
      ),
    get: (workspaceId, id) => {
      const found = documents.get(id);
      return Promise.resolve(found?.workspaceId === workspaceId ? found : null);
    },
    revisions: (id) => Promise.resolve([...(history.get(id) ?? [])].reverse()),
    apply: (workspaceId, changes) => {
      for (const { revisions, id, ...change } of changes) {
        const stored = history.get(id) ?? [];
        history.set(id, stored);
        for (const revision of revisions) {
          if (stored.at(-1)?.sha256 === revision.sha256) continue;
          stored.push({
            ...revision,
            seq: stored.length + 1,
            createdAt: new Date().toISOString(),
          });
        }
        documents.set(id, {
          ...change,
          id,
          workspaceId,
          currentRevision: stored.at(-1)!.sha256,
          indexState: "pending",
          updatedAt: new Date().toISOString(),
        });
      }
      return Promise.resolve();
    },
    getReadable: (workspaceId, projectId, id) => {
      const found = documents.get(id);
      return Promise.resolve(
        found?.workspaceId === workspaceId &&
          found.status === "active" &&
          (found.scope.kind === "owner" || found.scope.projectId === projectId)
          ? found
          : null,
      );
    },
    replaceChunks: ({ id }) => {
      documents.set(id, { ...documents.get(id)!, indexState: "indexed" });
      return Promise.resolve();
    },
    indexFailed: (id) => {
      documents.set(id, { ...documents.get(id)!, indexState: "failed" });
      return Promise.resolve();
    },
    search: () => Promise.resolve({ hits: [], total: 0 }),
    listProblems: () => Promise.resolve(problems),
    replaceProblems: (_workspaceId, next) => {
      problems = [...next];
      return Promise.resolve();
    },
  };
  return store;
}
