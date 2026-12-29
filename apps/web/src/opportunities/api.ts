import type {
  OpportunityRejection,
  OpportunityStore,
  ProjectStore,
} from "@founderos/agents";
import type { LocalWebConfig, OwnerStore } from "@founderos/security";
import { createRouteGuard, failure, json, readBody } from "../route-guard";
import { requestedOrInitialProject } from "../project-scope";

/*
 * The opportunities API. Same request checks and error shape as the chat API.
 * The project comes from `?project=`, checked against the workspace; records
 * of another project answer not found. The store validates every input.
 */

export type OpportunityApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly projects: () => Pick<
    ProjectStore,
    "getProject" | "getInitialProject"
  >;
  readonly store: () => OpportunityStore;
  readonly workspace: () => Promise<{ id: string } | null>;
};

/** Room for every record field at its limit, with escaping. */
const MAX_BODY_BYTES = 512 * 1024;

const STATUS: Partial<Record<OpportunityRejection, number>> = {
  invalid_input: 400,
  not_found: 404,
};

type Outcome =
  { status: "ok" } | { status: "rejected"; reason: OpportunityRejection };

/** The response to a store outcome; a refusal keeps its extra fields. */
export function answer(outcome: Outcome, created = 200) {
  if (outcome.status === "ok") return json(created, outcome);
  const extra: Record<string, unknown> = { ...outcome };
  delete extra.status;
  delete extra.reason;
  return failure(STATUS[outcome.reason] ?? 409, outcome.reason, extra);
}

/** What a POST to one opportunity can do, by name. */
const ACTIONS = {
  decide: "decide",
  score: "score",
  add_hypothesis: "addHypothesis",
  set_hypothesis_status: "setHypothesisStatus",
  add_experiment: "addExperiment",
  edit_experiment: "editExperiment",
  move_experiment: "moveExperiment",
  observe: "observe",
  link: "link",
  unlink: "unlink",
} as const;

export function createOpportunityApi(options: OpportunityApiOptions) {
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
    list: scoped(false, async (projectId) => {
      const store = options.store();
      return json(200, {
        projectId,
        opportunities: await store.list(projectId),
        weights: await store.weights(projectId),
      });
    }),

    create: scoped(true, async (projectId, request) =>
      answer(await options.store().create(projectId, await body(request)), 201),
    ),

    get: scoped<{ opportunityId: string }>(
      false,
      async (projectId, _request, { opportunityId }) => {
        const found = await options.store().get(projectId, opportunityId);
        return found ? json(200, found) : failure(404, "not_found");
      },
    ),

    edit: scoped<{ opportunityId: string }>(
      true,
      async (projectId, request, { opportunityId }) =>
        answer(
          await options
            .store()
            .edit(projectId, opportunityId, await body(request)),
        ),
    ),

    act: scoped<{ opportunityId: string }>(
      true,
      async (projectId, request, { opportunityId }) => {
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
          await options.store()[method](projectId, opportunityId, input),
        );
      },
    ),

    links: scoped(false, async (projectId) =>
      json(200, await options.store().linkOverview(projectId)),
    ),

    createFromEvidence: scoped(true, async (projectId, request) =>
      answer(
        await options
          .store()
          .createFromEvidence(projectId, await body(request)),
        201,
      ),
    ),

    setWeights: scoped(true, async (projectId, request) =>
      answer(await options.store().setWeights(projectId, await body(request))),
    ),
  };
}
