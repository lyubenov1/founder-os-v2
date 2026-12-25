import {
  createContextStore,
  createProjectStore,
  type ContextStore,
  type ProjectStore,
} from "@founderos/agents";
import { localWebConfig } from "@founderos/security";
import { webDatabase, webOwnerStore } from "../live-auth";
import { webWorkspace } from "../web-workspace";
import { createContextApi } from "./api";

let context: ContextStore | undefined;
let projects: ProjectStore | undefined;

export const contextApi = createContextApi({
  config: localWebConfig(),
  owners: webOwnerStore,
  projects: () => (projects ??= createProjectStore(webDatabase())),
  context: () => (context ??= createContextStore(webDatabase())),
  workspace: webWorkspace,
});
