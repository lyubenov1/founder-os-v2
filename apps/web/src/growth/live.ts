import { createGrowthStore, createProjectStore } from "@founderos/agents";
import { localWebConfig } from "@founderos/security";
import { webDatabase, webOwnerStore } from "../live-auth";
import { webWorkspace } from "../web-workspace";
import { createGrowthApi } from "./api";

export const growthApi = createGrowthApi({
  config: localWebConfig(),
  owners: webOwnerStore,
  projects: () => createProjectStore(webDatabase()),
  store: () => createGrowthStore(webDatabase()),
  workspace: webWorkspace,
});
