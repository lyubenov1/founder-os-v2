import {
  createDocumentStore,
  createKnowledgeService,
  createProjectStore,
  type KnowledgeService,
} from "@founderos/agents";
import { localWebConfig } from "@founderos/security";
import { createRedactor, sensitiveRoots } from "../chat/projection";
import { documentsFor } from "../documents/live";
import { webDatabase, webOwnerStore } from "../live-auth";
import { webWorkspace } from "../web-workspace";
import { createKnowledgeApi } from "./api";

// One per process: it orders the operations on each proposal.
const shared = globalThis as {
  founderosKnowledge?: Map<string, KnowledgeService>;
};

function knowledgeFor(workspace: { id: string; dir: string }) {
  const running = (shared.founderosKnowledge ??= new Map<
    string,
    KnowledgeService
  >());
  const key = `${workspace.id}\0${workspace.dir}`;
  let service = running.get(key);
  if (!service) {
    service = createKnowledgeService({
      db: webDatabase(),
      workspaceId: workspace.id,
      workspaceDir: workspace.dir,
      documents: documentsFor(workspace).service,
      store: createDocumentStore(webDatabase()),
      redact: createRedactor(sensitiveRoots()),
    });
    running.set(key, service);
  }
  return service;
}

export const knowledgeApi = createKnowledgeApi({
  config: localWebConfig(),
  owners: webOwnerStore,
  projects: () => createProjectStore(webDatabase()),
  workspace: webWorkspace,
  knowledge: knowledgeFor,
});
