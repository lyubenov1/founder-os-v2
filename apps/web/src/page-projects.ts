import { createProjectStore } from "@founderos/agents";
import { webDatabase } from "./live-auth";
import { webWorkspace } from "./web-workspace";

/*
 * Apart from the chat API: pages are built with their own copy of a module, and
 * a second copy of the API would replace the first one's shutdown hook.
 */

/** The current workspace's projects for a page, or null when it has none registered. */
export async function pageProjects() {
  const workspace = await webWorkspace();
  if (!workspace) return null;
  const store = createProjectStore(webDatabase());
  const initial = await store.getInitialProject(workspace.id);
  if (!initial) return null;
  const open = (await store.listProjects(workspace.id)).filter(
    (project) => project.archivedAt === null,
  );
  return { initial, projects: open };
}
