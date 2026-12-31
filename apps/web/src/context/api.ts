import {
  MAX_CONTEXT_BYTES,
  MAX_CONTEXT_DOCUMENTS,
  type ContextStore,
  type ProjectStore,
} from "@founderos/agents";
import type { LocalWebConfig, OwnerStore } from "@founderos/security";
import { z } from "zod";
import { createRouteGuard, failure, json, readBody } from "../route-guard";
import { requestedProject } from "../project-scope";

/*
 * A project's context settings. The project comes from `?project=` and is
 * checked against the current workspace on every request.
 */

export type ContextApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly projects: () => Pick<ProjectStore, "getProject">;
  readonly context: () => ContextStore;
  readonly workspace: () => Promise<{ id: string } | null>;
};

const changeBody = z.union([
  z.strictObject({
    documentId: z.uuid(),
    role: z.enum(["constraint", "preference"]).nullable(),
  }),
  z.strictObject({ ownerProfile: z.boolean() }),
  z.strictObject({ research: z.boolean() }),
]);

export function createContextApi(options: ContextApiOptions) {
  const route = createRouteGuard(options.config, options.owners);

  async function view(workspaceId: string, projectId: string) {
    return json(200, {
      ...(await options.context().view(workspaceId, projectId)),
      limits: { documents: MAX_CONTEXT_DOCUMENTS, bytes: MAX_CONTEXT_BYTES },
    });
  }

  return {
    get: route(false, async (request) => {
      const current = await requestedProject(request, options);
      if (current instanceof Response) return current;
      return view(current.workspace.id, current.projectId);
    }),

    change: route(true, async (request) => {
      const input = changeBody.safeParse(await readBody(request));
      if (!input.success) return failure(400, "invalid_input");
      const current = await requestedProject(request, options);
      if (current instanceof Response) return current;
      const store = options.context();
      if ("ownerProfile" in input.data) {
        await store.setOwnerProfile(current.projectId, input.data.ownerProfile);
      } else if ("research" in input.data) {
        await store.setResearch(current.projectId, input.data.research);
      } else {
        const saved = await store.setRole(
          current.workspace.id,
          current.projectId,
          input.data.documentId,
          input.data.role,
        );
        if (saved.status === "research_record")
          return failure(409, "research_record", {
            message:
              "The research document holds text from outside and the app changes it, so it cannot be a constraint or preference. Put what you decide into a document of your own.",
          });
        if (saved.status !== "saved") return failure(404, "not_found");
      }
      return view(current.workspace.id, current.projectId);
    }),
  };
}
