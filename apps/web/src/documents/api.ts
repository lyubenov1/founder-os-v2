import { createHash } from "node:crypto";
import { heldDocument } from "@founderos/agents";
import type {
  ContextStore,
  CreatedPreference,
  DocumentRecord,
  DocumentService,
  DocumentStore,
  EditOutcome,
  ProjectStore,
  SemanticSearch,
  WatcherStatus,
} from "@founderos/agents";
import { classifyPath, isKnowledgeError } from "@founderos/knowledge";
import type { LocalWebConfig, OwnerStore } from "@founderos/security";
import { z } from "zod";
import { createRouteGuard, failure, json, readBody } from "../route-guard";
import { requestedOrInitialProject } from "../project-scope";
import { describeMatch, MAX_SEARCH_OFFSET, SEARCH_PAGE_SIZE } from "./search";

/*
 * The documents API. Same request checks and error shape as the chat API. The
 * project comes from `?project=`, checked against the workspace; documents of
 * another project, and unavailable ones, answer not found. The one exception:
 * the conflict list shows the owner the paths, also in other projects, that
 * resolving would release. Responses are built from named fields.
 */

export type DocumentApiOptions = {
  readonly config: LocalWebConfig;
  readonly owners: () => Pick<OwnerStore, "getOwner">;
  readonly projects: () => Pick<
    ProjectStore,
    "getProject" | "getInitialProject" | "listProjects"
  >;
  readonly store: () => DocumentStore;
  /** Marks the starter files a request created. */
  readonly context: () => Pick<ContextStore, "setRole">;
  readonly workspace: () => Promise<{ id: string; dir: string } | null>;
  /** The service, search and watcher of the workspace, started on first use. */
  readonly documents: (workspace: { id: string; dir: string }) => {
    service: DocumentService;
    semantic: Pick<SemanticSearch, "search">;
    watcher: () => WatcherStatus;
  };
};

/** A 1 MiB file as JSON, with room for escaping. */
const MAX_BODY_BYTES = 7 * 1024 * 1024;

const content = z.string().max(1024 * 1024);
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const relativePath = z.string().min(1).max(900);
const createBody = z.strictObject({
  scope: z.enum(["owner", "project"]),
  path: relativePath,
  content,
});
const saveBody = z.strictObject({ content, expectedRevision: revision });
const renameBody = z.strictObject({
  to: relativePath,
  expectedRevision: revision,
});
const assignBody = z.strictObject({
  path: z.string().min(1).max(1024),
  folder: z.enum(["knowledge", "inbox"]),
});
const searchParams = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !value.includes("\0")),
  owner: z.enum(["0", "1"]).default("0"),
  offset: z.coerce.number().int().min(0).max(MAX_SEARCH_OFFSET).default(0),
});
/** Names the list of locations the owner was shown, however long it is. */
const releaseOf = (locations: readonly string[]) =>
  createHash("sha256").update(JSON.stringify(locations)).digest("hex");
const resolveBody = z.strictObject({ release: revision });
const completeBody = z.strictObject({ path: z.string().min(1).max(1024) });
const preferencesBody = z.strictObject({
  "brain/strategy.md": content.optional(),
  "brain/configuration.md": content.optional(),
});

/**
 * Marks each new starter file as a preference. A path that held a document
 * before keeps its mark or lack of one.
 */
async function marked(
  context: Pick<ContextStore, "setRole">,
  workspaceId: string,
  created: CreatedPreference[],
) {
  const unmarked = [];
  for (const { file, projectId, documentId, fresh } of created) {
    if (!fresh) continue;
    const outcome = await context
      .setRole(workspaceId, projectId, documentId, "preference")
      .catch(() => null);
    if (outcome?.status !== "saved") unmarked.push(file);
  }
  return json(200, { created: created.map(({ file }) => file), unmarked });
}

function browserDocument(document: DocumentRecord, partial = false) {
  return {
    /** Only its first part is searchable. */
    partial,
    id: document.id,
    scope: document.scope.kind,
    path: document.path,
    kind: document.kind,
    title: document.title,
    revision: document.currentRevision,
    indexState: document.indexState,
    updatedAt: document.updatedAt,
  };
}

function edited(outcome: EditOutcome, created = false) {
  switch (outcome.status) {
    case "saved":
      return json(created ? 201 : 200, {
        document: browserDocument(outcome.document),
      });
    case "stale":
      return failure(409, "stale", {
        currentRevision: outcome.currentRevision,
        currentContent: outcome.currentContent,
      });
    case "exists":
      return failure(409, "exists");
    case "conflict":
      return failure(409, "conflict");
    case "not_found":
      return failure(404, "not_found");
  }
}

async function resolveShown(
  service: DocumentService,
  input: { id: string; projectId: string; release: string },
) {
  const locations = (await service.conflictLocations()).get(input.id) ?? [];
  if (releaseOf(locations) !== input.release) {
    return { status: "changed" as const };
  }
  // The service compares the list again under its lock.
  return service.resolve({ ...input, locations });
}

export function createDocumentApi(options: DocumentApiOptions) {
  const route = createRouteGuard(options.config, options.owners);

  type Context = ReturnType<DocumentApiOptions["documents"]> & {
    workspaceId: string;
    projectId: string;
  };

  /** A route limited to the validated project. */
  function scoped<P extends Record<string, string>>(
    mutation: boolean,
    handler: (
      context: Context,
      request: Request,
      params: P,
    ) => Promise<Response>,
  ) {
    return route<P>(mutation, async (request, _owner, params) => {
      const found = await requestedOrInitialProject(request, options);
      if (found instanceof Response) return found;
      const { workspace, projectId } = found;
      try {
        return await handler(
          {
            workspaceId: workspace.id,
            projectId,
            ...options.documents(workspace),
          },
          request,
          params,
        );
      } catch (error) {
        if (!isKnowledgeError(error)) throw error;
        // The code only: messages and paths stay on the server.
        return failure(error.code === "busy" ? 503 : 400, error.code);
      }
    });
  }

  async function body<T extends z.ZodType>(request: Request, schema: T) {
    const parsed = schema.safeParse(await readBody(request, MAX_BODY_BYTES));
    return parsed.success ? parsed.data : null;
  }

  /** Paths of other projects are not shown. */
  async function visibleProblems({ workspaceId, projectId, service }: Context) {
    const interrupted = new Set(await service.interrupted());
    const others = new Set(
      (await options.projects().listProjects(workspaceId))
        .map((project) => project.id)
        .filter((id) => id !== projectId),
    );
    return (await options.store().listProblems(workspaceId))
      .filter((problem) => {
        if (heldDocument(problem)) return false;
        const [top, id] = problem.path.split("/");
        return top !== "projects" || !others.has(id ?? "");
      })
      .map(({ path, reason }) => ({
        path,
        reason,
        assignable:
          reason === "unassigned" && classifyPath(path) === "unassigned",
        completable: interrupted.has(path),
      }));
  }

  /** The owner profile and the selected project's documents. */
  const inProject = (document: DocumentRecord, projectId: string) =>
    document.scope.kind === "owner" || document.scope.projectId === projectId;

  return {
    list: scoped(false, async (context) => {
      const all = (await options.store().list(context.workspaceId)).filter(
        (document) =>
          document.scope.kind === "owner" ||
          document.scope.projectId === context.projectId,
      );
      const released = await context.service.conflictLocations();
      const limited = await options.store().atChunkLimit(context.workspaceId);
      const inState = (status: DocumentRecord["status"]) =>
        all
          .filter((document) => document.status === status)
          .map((document) =>
            browserDocument(document, limited.has(document.id)),
          );
      return json(200, {
        projectId: context.projectId,
        documents: inState("active"),
        // Named so the owner can act; their text is not readable.
        conflicts: inState("conflict").map((document) => ({
          ...document,
          // What resolving would release, in any project.
          locations: released.get(document.id) ?? [],
          release: releaseOf(released.get(document.id) ?? []),
        })),
        missing: inState("missing"),
        excluded: inState("excluded"),
        problems: await visibleProblems(context),
        watcher: context.watcher(),
      });
    }),

    create: scoped(true, async ({ service, projectId }, request) => {
      const input = await body(request, createBody);
      if (!input) return failure(400, "invalid_input");
      return edited(await service.create({ ...input, projectId }), true);
    }),

    get: scoped<{ documentId: string }>(
      false,
      async (context, request, { documentId }) => {
        const { service, projectId, workspaceId } = context;
        const sha = new URL(request.url).searchParams.get("revision");
        const valid =
          z.uuid().safeParse(documentId).success &&
          (sha === null || revision.safeParse(sha).success);
        let found: {
          document: DocumentRecord;
          content: string | null;
        } | null = !valid
          ? null
          : sha === null
            ? await service.open(documentId, projectId)
            : await service.read(documentId, projectId, sha);
        if (!found && valid && sha === null) {
          // A missing document has no text, only history.
          const document = await options.store().get(workspaceId, documentId);
          if (
            document?.status === "missing" &&
            inProject(document, projectId)
          ) {
            found = { document, content: null };
          }
        }
        if (!found) return failure(404, "not_found");
        const revisions = await options.store().revisions(documentId);
        return json(200, {
          document: browserDocument(found.document),
          content: found.content,
          revisions: revisions.map(
            ({ seq, sha256, origin, size, createdAt }) => ({
              seq,
              sha256,
              origin,
              size,
              createdAt,
            }),
          ),
        });
      },
    ),

    search: scoped(false, async (context, request) => {
      const { workspaceId, projectId, semantic } = context;
      const input = searchParams.safeParse(
        Object.fromEntries(new URL(request.url).searchParams),
      );
      if (!input.success) return failure(400, "invalid_input");
      const { q, owner, offset } = input.data;
      const includeOwner = owner === "1";
      const store = options.store();
      const answer = await semantic.search(workspaceId, {
        projectId,
        includeOwner,
        query: q,
        limit: SEARCH_PAGE_SIZE,
        offset,
      });
      const searched = (await store.list(workspaceId)).filter(
        (document) =>
          document.status === "active" &&
          (document.scope.kind === "project"
            ? document.scope.projectId === projectId
            : includeOwner),
      );
      const limited = await store.atChunkLimit(workspaceId);
      return json(200, {
        projectId,
        mode: answer.mode,
        reason: answer.reason,
        embeddings: answer.embeddings,
        total: answer.total,
        offset,
        index: {
          pending: searched.filter((d) => d.indexState === "pending").length,
          failed: searched.filter((d) => d.indexState === "failed").length,
          partial: searched.filter((d) => limited.has(d.id)).length,
        },
        results: answer.hits.map(({ text, ...hit }) => ({
          ...hit,
          ...describeMatch(q, { ...hit, text }),
          ordinal: undefined,
        })),
      });
    }),

    exclude: scoped<{ documentId: string }>(
      true,
      async ({ service, projectId }, _request, { documentId }) =>
        z.uuid().safeParse(documentId).success &&
        (await service.exclude(documentId, projectId))
          ? json(200, { status: "excluded" })
          : failure(404, "not_found"),
    ),

    include: scoped<{ documentId: string }>(
      true,
      async ({ service, projectId }, _request, { documentId }) =>
        z.uuid().safeParse(documentId).success &&
        (await service.include(documentId, projectId))
          ? json(200, { status: "included" })
          : failure(404, "not_found"),
    ),

    save: scoped<{ documentId: string }>(
      true,
      async ({ service, projectId }, request, { documentId }) => {
        const input = await body(request, saveBody);
        if (!input || !z.uuid().safeParse(documentId).success)
          return failure(400, "invalid_input");
        return edited(
          await service.save({ ...input, id: documentId, projectId }),
        );
      },
    ),

    rename: scoped<{ documentId: string }>(
      true,
      async ({ service, projectId }, request, { documentId }) => {
        const input = await body(request, renameBody);
        if (!input || !z.uuid().safeParse(documentId).success)
          return failure(400, "invalid_input");
        return edited(
          await service.rename({ ...input, id: documentId, projectId }),
        );
      },
    ),

    revision: scoped<{ documentId: string; seq: string }>(
      false,
      async ({ service, projectId }, _request, { documentId, seq }) => {
        const found =
          z.uuid().safeParse(documentId).success && /^\d{1,9}$/.test(seq)
            ? await service.revisionContent(documentId, projectId, Number(seq))
            : null;
        return found === null
          ? failure(404, "not_found")
          : json(200, { content: found });
      },
    ),

    resolve: scoped<{ documentId: string }>(
      true,
      async (context, request, { documentId }) => {
        const { service, projectId, workspaceId } = context;
        const input = await body(request, resolveBody);
        if (!input) return failure(400, "invalid_input");
        // Before the list is compared: a different answer would tell a document
        // of another project from an absent one.
        const conflicted = z.uuid().safeParse(documentId).success
          ? await options.store().get(workspaceId, documentId)
          : null;
        const outcome =
          conflicted?.status === "conflict" && inProject(conflicted, projectId)
            ? await resolveShown(service, {
                id: documentId,
                projectId,
                release: input.release,
              })
            : { status: "not_found" as const };
        if (outcome.status === "resolved") return json(200, outcome);
        if (outcome.status === "not_found") return failure(404, "not_found");
        if (outcome.status === "changed") return failure(409, "changed");
        const document = await options.store().get(workspaceId, documentId);
        const reasons = (await options.store().listProblems(workspaceId))
          .filter((row) => row.path === document?.path && !heldDocument(row))
          .map((row) => row.reason);
        return failure(409, "conflict", { reasons });
      },
    ),

    complete: scoped(true, async ({ service, projectId }, request) => {
      const input = await body(request, completeBody);
      if (!input) return failure(400, "invalid_input");
      const outcome = await service.complete({ ...input, projectId });
      return outcome.status === "completed"
        ? json(200, outcome)
        : failure(404, "not_found");
    }),

    reindex: scoped(true, async ({ service }) => {
      await service.reconcile();
      return json(200, { status: "reindexed" });
    }),

    assign: scoped(true, async (context, request) => {
      const input = await body(request, assignBody);
      if (!input) return failure(400, "invalid_input");
      // Only what this project's view lists as unassigned can be moved.
      const listed = (await visibleProblems(context)).some(
        (problem) => problem.assignable && problem.path === input.path,
      );
      if (!listed) return failure(404, "not_found");
      const outcome = await context.service.assign({
        ...input,
        projectId: context.projectId,
      });
      if (outcome.status === "assigned") return json(200, outcome);
      return failure(
        outcome.status === "not_found" ? 404 : 409,
        outcome.status,
      );
    }),

    preferences: scoped(false, async ({ service }) =>
      json(200, { preferences: await service.preferences() }),
    ),

    applyPreferences: scoped(
      true,
      async ({ service, workspaceId }, request) => {
        const input = await body(request, preferencesBody);
        if (!input) return failure(400, "invalid_input");
        const created = await service.applyPreferences(input);
        return marked(options.context(), workspaceId, created);
      },
    ),

    copyPreferences: scoped(true, async ({ service, workspaceId, projectId }) =>
      marked(
        options.context(),
        workspaceId,
        await service.copyPreferences(projectId),
      ),
    ),
  };
}

export type DocumentApi = ReturnType<typeof createDocumentApi>;
