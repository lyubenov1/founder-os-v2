import type { ProjectStore } from "@founderos/agents";
import { z } from "zod";
import { failure } from "./route-guard";

/**
 * The project an owner API request names in `?project=`, checked against the
 * workspace, or the response that refuses it. The browser value is a choice,
 * not access. An empty or malformed value is refused, never read as none.
 */
export async function requestedProject<W extends { id: string }>(
  request: Request,
  options: {
    readonly workspace: () => Promise<W | null>;
    readonly projects: () => Pick<ProjectStore, "getProject">;
  },
): Promise<{ workspace: W; projectId: string } | Response> {
  const workspace = await options.workspace();
  if (!workspace) return failure(503, "workspace_unavailable");
  const id = z
    .uuid()
    .safeParse(new URL(request.url).searchParams.get("project"));
  if (!id.success) return failure(400, "invalid_input");
  const project = await options.projects().getProject(workspace.id, id.data);
  return project && project.archivedAt === null
    ? { workspace, projectId: project.id }
    : failure(404, "not_found");
}

/** Like `requestedProject`; a request that names no project means the initial one. */
export async function requestedOrInitialProject<W extends { id: string }>(
  request: Request,
  options: {
    readonly workspace: () => Promise<W | null>;
    readonly projects: () => Pick<
      ProjectStore,
      "getProject" | "getInitialProject"
    >;
  },
): Promise<{ workspace: W; projectId: string } | Response> {
  if (new URL(request.url).searchParams.has("project"))
    return requestedProject(request, options);
  const workspace = await options.workspace();
  if (!workspace) return failure(503, "workspace_unavailable");
  const project = await options.projects().getInitialProject(workspace.id);
  return project && project.archivedAt === null
    ? { workspace, projectId: project.id }
    : failure(503, "workspace_unregistered");
}
