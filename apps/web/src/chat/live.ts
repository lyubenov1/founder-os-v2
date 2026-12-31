import {
  createApprovalStore,
  createContextStore,
  createConversationStore,
  createProjectStore,
  createRunStore,
  type ApprovalStore,
  type ContextStore,
  type ConversationStore,
  type EnqueueRun,
  type ProjectStore,
  type RunStore,
} from "@founderos/agents";
import { ensureProjectFolders } from "@founderos/knowledge";
import { loadDatabaseConfig } from "@founderos/database/connection";
import { localWebConfig } from "@founderos/security";
import { fixtureProviderEnabled } from "@founderos/worker/fixture-provider";
import { liveProvidersEnabled } from "./run-spec";
import { createQueueClient } from "@founderos/worker/queue";
import { ensureRunQueue, runEnqueuer } from "@founderos/worker/runs";
import { webDatabase, webOwnerStore } from "../live-auth";
import { documentsFor } from "../documents/live";
import { logFailure } from "../log-failure";
import { webWorkspace } from "../web-workspace";
import { createChatApi, type ChatApiOptions } from "./api";
import { createRedactor, sensitiveRoots } from "./projection";

let conversations: ConversationStore | undefined;
let runs: RunStore | undefined;
let projects: ProjectStore | undefined;
let approvals: ApprovalStore | undefined;
let context: ContextStore | undefined;
let enqueuer: Promise<EnqueueRun> | undefined;

/** A queue producer for the web process. Jobs are sent inside the turn's transaction. */
function webEnqueuer() {
  enqueuer ??= (async () => {
    const boss = createQueueClient(loadDatabaseConfig(), "producer");
    await boss.start();
    await ensureRunQueue(boss);
    return runEnqueuer(boss);
  })().catch((error: unknown) => {
    enqueuer = undefined;
    throw error;
  });
  return enqueuer;
}

/** Also used where a page other than the chat starts a turn. */
export const chatOptions: ChatApiOptions = {
  config: localWebConfig(),
  owners: webOwnerStore,
  conversations: () =>
    (conversations ??= createConversationStore(webDatabase())),
  runs: () => (runs ??= createRunStore(webDatabase())),
  approvals: () => (approvals ??= createApprovalStore(webDatabase())),
  projects: () => (projects ??= createProjectStore(webDatabase())),
  context: () => (context ??= createContextStore(webDatabase())),
  enqueue: webEnqueuer,
  workspace: webWorkspace,
  prepareProject: ensureProjectFolders,
  inheritContext: async (workspace, projectId) => {
    const store = chatOptions.context();
    await store.setOwnerProfile(projectId, true);
    const { service } = documentsFor(workspace);
    for (const { documentId, fresh } of await service.copyPreferences(
      projectId,
    ))
      if (fresh)
        await store.setRole(workspace.id, projectId, documentId, "preference");
  },
  nearDocuments: async (workspace, projectId, text) => {
    try {
      const { semantic } = documentsFor(workspace);
      return await semantic.near(workspace.id, projectId, text);
    } catch (error) {
      // Words alone still find documents.
      logFailure("near_documents", error);
      return [];
    }
  },
  fixtureEnabled: fixtureProviderEnabled(),
  liveProvidersEnabled: liveProvidersEnabled(),
  redact: createRedactor(sensitiveRoots()),
};

export const chatApi = createChatApi(chatOptions);

// Open event streams would keep a stopping server waiting until their runs end.
// Development reloads evaluate this module again, so the listeners are added once.
const shutdown = globalThis as { founderosChatShutdown?: () => void };
if (!shutdown.founderosChatShutdown) {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => shutdown.founderosChatShutdown?.());
  }
}
shutdown.founderosChatShutdown = () => chatApi.closeStreams();
