import type { ProjectStore, VentureStore } from "@founderos/agents";
import type { LocalWebConfig, OwnerStore } from "@founderos/security";
import { answer } from "../opportunities/api";
import { requestedOrInitialProject } from "../project-scope";
import { createRouteGuard, failure, json, readBody } from "../route-guard";

/*
 * The ventures API. Same request checks, project scope and error shape as the
 * opportunities API. A venture starts by a decision on an opportunity, so
 * nothing here creates one.
 */

export type VentureApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly projects: () => Pick<
    ProjectStore,
    "getProject" | "getInitialProject"
  >;
  readonly store: () => VentureStore;
  readonly workspace: () => Promise<{ id: string } | null>;
};

/** Room for the largest import, with escaping. */
const MAX_BODY_BYTES = 512 * 1024;

/** What a POST to one venture can do, by name. */
const ACTIONS = {
  decide: "decide",
  add_task: "addTask",
  edit_task: "editTask",
  add_milestone: "addMilestone",
  edit_milestone: "editMilestone",
  add_metric: "addMetric",
  edit_metric: "editMetric",
  record_value: "recordValue",
  preview_import: "previewImport",
  apply_import: "applyImport",
} as const;

export function createVentureApi(options: VentureApiOptions) {
  const route = createRouteGuard(options.config, options.owners);

  function scoped<P extends Record<string, string>>(
    mutation: boolean,
    handler: (
      projectId: string,
      request: Request,
      params: P,
    ) => Promise<Response>,
  ) {
    return route<P>(mutation, async (request, _owner, params) => {
      const found = await requestedOrInitialProject(request, options);
      if (found instanceof Response) return found;
      return handler(found.projectId, request, params);
    });
  }

  const body = (request: Request) => readBody(request, MAX_BODY_BYTES);

  return {
    list: scoped(false, async (projectId) =>
      json(200, {
        projectId,
        ventures: await options.store().list(projectId),
      }),
    ),

    get: scoped<{ ventureId: string }>(
      false,
      async (projectId, _request, { ventureId }) => {
        const found = await options.store().get(projectId, ventureId);
        return found ? json(200, found) : failure(404, "not_found");
      },
    ),

    export: scoped<{ ventureId: string }>(
      false,
      async (projectId, _request, { ventureId }) => {
        const csv = await options.store().exportValues(projectId, ventureId);
        if (csv === null) return failure(404, "not_found");
        return new Response(csv, {
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="metrics-${ventureId}.csv"`,
            "X-Content-Type-Options": "nosniff",
          },
        });
      },
    ),

    edit: scoped<{ ventureId: string }>(
      true,
      async (projectId, request, { ventureId }) =>
        answer(
          await options.store().edit(projectId, ventureId, await body(request)),
        ),
    ),

    act: scoped<{ ventureId: string }>(
      true,
      async (projectId, request, { ventureId }) => {
        const sent = await body(request);
        if (typeof sent !== "object" || sent === null) {
          return failure(400, "invalid_input");
        }
        const { action, ...input } = sent as Record<string, unknown>;
        if (typeof action !== "string" || !Object.hasOwn(ACTIONS, action)) {
          return failure(400, "invalid_input");
        }
        const method = ACTIONS[action as keyof typeof ACTIONS];
        return answer(
          await options.store()[method](projectId, ventureId, input),
        );
      },
    ),
  };
}
