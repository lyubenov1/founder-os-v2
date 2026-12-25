import { createOpportunityStore, createProjectStore } from "@founderos/agents";
import { localWebConfig } from "@founderos/security";
import { webDatabase, webOwnerStore } from "../live-auth";
import { webWorkspace } from "../web-workspace";
import { createOpportunityApi } from "./api";

export const opportunityApi = createOpportunityApi({
  config: localWebConfig(),
  owners: webOwnerStore,
  projects: () => createProjectStore(webDatabase()),
  store: () => createOpportunityStore(webDatabase()),
  workspace: webWorkspace,
});
