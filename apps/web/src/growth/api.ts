import type { GrowthStore, ProjectStore } from "@founderos/agents";
import type { LocalWebConfig, OwnerStore } from "@founderos/security";
import { answer } from "../opportunities/api";
import { requestedOrInitialProject } from "../project-scope";
import { createRouteGuard, failure, json, readBody } from "../route-guard";

/*
 * The leads and outreach API. Same request checks, project scope and error
 * shape as the opportunities API. Nothing here sends a message.
 */

export type GrowthApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly projects: () => Pick<
    ProjectStore,
    "getProject" | "getInitialProject"
  >;
  readonly store: () => GrowthStore;
  readonly workspace: () => Promise<{ id: string } | null>;
};

/** Room for every field of a lead at its limit, with escaping. */
const MAX_BODY_BYTES = 512 * 1024;

/** What a POST to the project's records can do, by name. */
const ACTIONS = {
  add_company: "addCompany",
  edit_company: "editCompany",
  add_contact: "addContact",
  edit_contact: "editContact",
  mark: "mark",
  add_lead: "addLead",
} as const;

/** What a POST to one lead can do, by name. */
const LEAD_ACTIONS = {
  edit: "editLead",
  set_contact: "setContact",
  move: "moveLead",
  add_draft: "addDraft",
  edit_draft: "editDraft",
  approve: "approve",
  record: "record",
  correct: "correct",
} as const;

/** The method an action names and its input, or null when there is none. */
function named<T extends Record<string, string>>(actions: T, sent: unknown) {
  if (typeof sent !== "object" || sent === null) return null;
  const { action, ...input } = sent as Record<string, unknown>;
  if (typeof action !== "string" || !Object.hasOwn(actions, action)) {
    return null;
  }
  return { method: actions[action as keyof T], input };
}

export function createGrowthApi(options: GrowthApiOptions) {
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
    overview: scoped(false, async (projectId) =>
      json(200, {
        projectId,
        ...(await options.store().overview(projectId)),
      }),
    ),

    act: scoped(true, async (projectId, request) => {
      const sent = named(ACTIONS, await body(request));
      if (!sent) return failure(400, "invalid_input");
      return answer(await options.store()[sent.method](projectId, sent.input));
    }),

    getLead: scoped<{ leadId: string }>(
      false,
      async (projectId, _request, { leadId }) => {
        const found = await options.store().getLead(projectId, leadId);
        return found ? json(200, found) : failure(404, "not_found");
      },
    ),

    actOnLead: scoped<{ leadId: string }>(
      true,
      async (projectId, request, { leadId }) => {
        const sent = named(LEAD_ACTIONS, await body(request));
        if (!sent) return failure(400, "invalid_input");
        return answer(
          await options.store()[sent.method](projectId, leadId, sent.input),
        );
      },
    ),
  };
}
