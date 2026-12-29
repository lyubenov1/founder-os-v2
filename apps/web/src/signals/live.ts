import { createProjectStore, createSignalStore } from "@founderos/agents";
import { localWebConfig } from "@founderos/security";
import { chatOptions } from "../chat/live";
import { webDatabase, webOwnerStore } from "../live-auth";
import { webWorkspace } from "../web-workspace";
import { createSignalApi } from "./api";

export const signalApi = createSignalApi({
  config: localWebConfig(),
  owners: webOwnerStore,
  projects: () => createProjectStore(webDatabase()),
  store: () => createSignalStore(webDatabase()),
  workspace: webWorkspace,
  chat: chatOptions,
});
