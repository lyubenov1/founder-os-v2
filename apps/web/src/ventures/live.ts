import { createProjectStore, createVentureStore } from "@founderos/agents";
import { localWebConfig } from "@founderos/security";
import { webDatabase, webOwnerStore } from "../live-auth";
import { webWorkspace } from "../web-workspace";
import { createVentureApi } from "./api";

export const ventureApi = createVentureApi({
  config: localWebConfig(),
  owners: webOwnerStore,
  projects: () => createProjectStore(webDatabase()),
  store: () => createVentureStore(webDatabase()),
  workspace: webWorkspace,
});
