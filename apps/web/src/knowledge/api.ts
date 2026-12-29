import {
  PROPOSAL_KINDS,
  PROPOSAL_STATES,
  RECORD_KINDS,
  type KnowledgeService,
  type ProjectStore,
  type ProposalOutcome,
} from "@founderos/agents";
import { isKnowledgeError } from "@founderos/knowledge";
import type { LocalWebConfig, OwnerStore } from "@founderos/security";
import { z } from "zod";
import { createRouteGuard, failure, json, readBody } from "../route-guard";
import { requestedProject } from "../project-scope";

/*
 * Reviewed changes to project knowledge. The project comes from `?project=`
 * and is checked on every request; another project's proposal answers not
 * found. No field asks for a change to be applied without an approval.
 */

export type KnowledgeApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly projects: () => Pick<ProjectStore, "getProject">;
  readonly workspace: () => Promise<{ id: string; dir: string } | null>;
  readonly knowledge: (workspace: {
    id: string;
    dir: string;
  }) => KnowledgeService;
};

/** A 1 MiB text and passage as JSON, with room for escaping. */
const MAX_BODY_BYTES = 7 * 1024 * 1024;

const uuid = z.uuid();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const text = z
  .string()
  .min(1)
  .max(1024 * 1024)
  .refine((value) => !value.includes("\0"));
const reason = z
  .string()
  .trim()
  .max(1000)
  .refine((value) => !value.includes("\0"));
const scope = z.enum(["project", "owner"]);
const target = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("create"),
    scope,
    path: z.string().max(900),
    title: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((value) => !value.includes("\0")),
  }),
  z.strictObject({ mode: z.literal("append"), scope, documentId: uuid }),
  z.strictObject({
    mode: z.literal("replace"),
    scope,
    documentId: uuid,
    passage: text,
  }),
]);
const draft = {
  text,
  kind: z.enum(PROPOSAL_KINDS),
  reason,
  target,
};
const recordRef = {
  record: z.enum(RECORD_KINDS),
  id: uuid,
  seq: z.int().positive().optional(),
};
/** Only a decision has a number. */
const numbered = (ref: { record: string; seq?: number | undefined }) =>
  (ref.seq !== undefined) === (ref.record === "decision");
const source = z.union([
  z.strictObject({ ...recordRef, sha256: hash }).refine(numbered),
  z.strictObject({ messageId: uuid }),
  z.strictObject({ documentId: uuid, sha256: hash }),
]);
const createBody = z.strictObject({ id: uuid, ...draft, source });
const versionBody = z.strictObject({
  ...draft,
  version: z.int().positive(),
});
const decisionBody = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("approve"),
    version: z.int().positive(),
    textSha256: hash,
    path: z.string().max(1024),
    expectedRevision: hash.nullable(),
    reason,
  }),
  z.strictObject({
    decision: z.literal("reject"),
    version: z.int().positive(),
    reason,
  }),
]);
const filter = z.object({
  state: z.enum(PROPOSAL_STATES).optional(),
  kind: z.enum(PROPOSAL_KINDS).optional(),
});

function answer(outcome: ProposalOutcome, created = false) {
  if (outcome.ok)
    return json(created ? 201 : 200, {
      id: outcome.id,
      state: outcome.state,
    });
  const status =
    outcome.code === "not_found"
      ? 404
      : outcome.code === "write_failed"
        ? 503
        : 409;
  return failure(status, outcome.code);
}

export function createKnowledgeApi(options: KnowledgeApiOptions) {
  const route = createRouteGuard(options.config, options.owners);

  type Params = { proposalId: string };

  function scoped<P extends Partial<Params> = Params>(
    mutation: boolean,
    handler: (
      service: KnowledgeService,
      projectId: string,
      request: Request,
      params: P,
    ) => Promise<Response>,
  ) {
    return route<P & Record<string, string>>(
      mutation,
      async (request, _owner, params) => {
        const found = await requestedProject(request, options);
        if (found instanceof Response) return found;
        if (
          params?.proposalId !== undefined &&
          !uuid.safeParse(params.proposalId).success
        )
          return failure(404, "not_found");
        try {
          return await handler(
            options.knowledge(found.workspace),
            found.projectId,
            request,
            params,
          );
        } catch (error) {
          if (!isKnowledgeError(error)) throw error;
          // The code only: messages and paths stay on the server.
          return failure(error.code === "busy" ? 503 : 400, error.code);
        }
      },
    );
  }

  async function body<T extends z.ZodType>(request: Request, schema: T) {
    const parsed = schema.safeParse(await readBody(request, MAX_BODY_BYTES));
    return parsed.success ? parsed.data : null;
  }

  return {
    list: scoped<Record<string, never>>(
      false,
      async (service, projectId, request) => {
        const input = filter.safeParse(
          Object.fromEntries(new URL(request.url).searchParams),
        );
        if (!input.success) return failure(400, "invalid_input");
        return json(200, {
          proposals: await service.list(projectId, input.data),
        });
      },
    ),

    source: scoped<Record<string, never>>(
      false,
      async (service, projectId, request) => {
        const params = new URL(request.url).searchParams;
        const seq = params.get("seq");
        const input = z
          .union([z.strictObject(recordRef).refine(numbered), source])
          .safeParse(
            params.has("record")
              ? {
                  record: params.get("record"),
                  id: params.get("id"),
                  ...(seq !== null && { seq: Number(seq) }),
                }
              : params.has("message")
                ? { messageId: params.get("message") }
                : {
                    documentId: params.get("document"),
                    sha256: params.get("revision"),
                  },
          );
        if (!input.success) return failure(400, "invalid_input");
        const found = await service.source(projectId, input.data);
        return found
          ? json(200, {
              text: found.text,
              author: found.author,
              label: found.label,
              ...("outside" in found && {
                outside: found.outside,
                sha256: found.sha256,
              }),
            })
          : failure(404, "not_found");
      },
    ),

    create: scoped<Record<string, never>>(
      true,
      async (service, projectId, request) => {
        const input = await body(request, createBody);
        if (!input) return failure(400, "invalid_input");
        return answer(await service.create(projectId, input), true);
      },
    ),

    get: scoped(false, async (service, projectId, _request, { proposalId }) => {
      const found = await service.detail(projectId, proposalId);
      return found ? json(200, found) : failure(404, "not_found");
    }),

    edit: scoped(true, async (service, projectId, request, { proposalId }) => {
      const input = await body(request, versionBody);
      if (!input) return failure(400, "invalid_input");
      const { version, ...next } = input;
      return answer(await service.edit(projectId, proposalId, version, next));
    }),

    decide: scoped(
      true,
      async (service, projectId, request, { proposalId }) => {
        const input = await body(request, decisionBody);
        if (!input) return failure(400, "invalid_input");
        return answer(
          input.decision === "approve"
            ? await service.approve(projectId, proposalId, input, input.reason)
            : await service.reject(
                projectId,
                proposalId,
                input.version,
                input.reason,
              ),
        );
      },
    ),

    apply: scoped(true, async (service, projectId, _request, { proposalId }) =>
      answer(await service.apply(projectId, proposalId)),
    ),

    undo: scoped(true, async (service, projectId, _request, { proposalId }) =>
      answer(await service.undo(projectId, proposalId)),
    ),
  };
}
