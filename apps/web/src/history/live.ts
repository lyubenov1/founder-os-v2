import {
  createApprovalStore,
  createContextStore,
  createProjectStore,
  createRunHistoryStore,
  createRunStore,
  type ApprovalStore,
  type ContextStore,
  type ProjectStore,
  type RunHistoryStore,
  type RunStore,
} from "@founderos/agents";
import { localWebConfig } from "@founderos/security";
import { createRedactor, sensitiveRoots } from "../chat/projection";
import { webDatabase, webOwnerStore } from "../live-auth";
import { webWorkspace } from "../web-workspace";
import { createHistoryApi } from "./api";

let history: RunHistoryStore | undefined;
let runs: RunStore | undefined;
let approvals: ApprovalStore | undefined;
let projects: ProjectStore | undefined;
let context: ContextStore | undefined;

export const historyApi = createHistoryApi({
  config: localWebConfig(),
  owners: webOwnerStore,
  history: () => (history ??= createRunHistoryStore(webDatabase())),
  runs: () => (runs ??= createRunStore(webDatabase())),
  approvals: () => (approvals ??= createApprovalStore(webDatabase())),
  projects: () => (projects ??= createProjectStore(webDatabase())),
  context: () => (context ??= createContextStore(webDatabase())),
  workspace: webWorkspace,
  redact: createRedactor(sensitiveRoots()),
  checkout: process.env.FOUNDEROS_CHECKOUT_DIR,
});
