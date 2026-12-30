import { randomUUID } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";

/*
 * Workspaces and their projects. A workspace is the Markdown root, identified
 * by its manifest UUID; a project is a scope inside it. Every read is limited
 * to one workspace.
 */

const { workspaces, projects, runs } = schema;

export const INITIAL_PROJECT_NAME = "Default project";

export type Project = {
  id: string;
  workspaceId: string;
  name: string;
  isInitial: boolean;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
};

export const createProjectInputSchema = z.strictObject({
  id: z.uuid(),
  workspaceId: z.uuid(),
  name: z.string().trim().min(1).max(100),
});
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

export type ProjectRejection =
  | "invalid_input"
  /** The workspace is not registered. */
  | "not_found"
  /** The ID belongs to a project with another name or workspace. */
  | "conflict"
  /** A live provider is working now and could read the new project's files. */
  | "live_run_active";

export type ProjectRejected = {
  status: "rejected";
  reason: ProjectRejection;
  /** For `live_run_active`: the name of the project whose reply is running. */
  runningProject?: string;
};

export type RegisterWorkspaceOutcome =
  { status: "registered"; initialProject: Project } | ProjectRejected;

const uuidSchema = z.uuid();

function toProject(row: typeof projects.$inferSelect): Project {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    isInitial: row.isInitial,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archivedAt: row.archivedAt?.toISOString() ?? null,
  };
}

/**
 * Serializes, per workspace, creating a project with claiming live turns. Hold
 * it to the end of the transaction that relies on which live runs are active.
 */
export async function lockWorkspace(
  tx: Pick<Database, "select">,
  workspaceId: string,
) {
  const [row] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("no key update");
  return row !== undefined;
}

/**
 * The name of a project of the workspace, other than `exceptProjectId`, with a
 * live run that is running or awaiting approval, or null. Live runs of two
 * projects never overlap: a second barrier beside the provider's read rules.
 */
export async function projectWithLiveRun(
  source: Pick<Database, "select">,
  workspaceId: string,
  exceptProjectId?: string,
): Promise<string | null> {
  const [active] = await source
    .select({ name: projects.name })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .where(
      and(
        eq(projects.workspaceId, workspaceId),
        exceptProjectId === undefined
          ? undefined
          : ne(projects.id, exceptProjectId),
        ne(runs.providerId, "fixture"),
        inArray(runs.state, ["running", "awaiting_approval"]),
      ),
    )
    .limit(1);
  return active?.name ?? null;
}

export function createProjectStore(db: Database) {
  async function initialProjectRow(
    source: Pick<Database, "select">,
    workspaceId: string,
  ) {
    const [row] = await source
      .select()
      .from(projects)
      .where(and(eq(projects.workspaceId, workspaceId), projects.isInitial));
    return row;
  }

  return {
    /**
     * Registers the workspace and its initial project in one transaction.
     * Repeating it changes nothing.
     */
    async registerWorkspace(
      workspaceId: string,
    ): Promise<RegisterWorkspaceOutcome> {
      const parsed = uuidSchema.safeParse(workspaceId);
      if (!parsed.success) {
        return { status: "rejected", reason: "invalid_input" };
      }
      const id = parsed.data.toLowerCase();
      return db.transaction(async (tx) => {
        await tx.insert(workspaces).values({ id }).onConflictDoNothing();
        // Serializes registrations, so only one creates the initial project.
        await lockWorkspace(tx, id);
        let initial = await initialProjectRow(tx, id);
        if (!initial) {
          [initial] = await tx
            .insert(projects)
            .values({
              id: randomUUID(),
              workspaceId: id,
              name: INITIAL_PROJECT_NAME,
              isInitial: true,
            })
            .returning();
        }
        return {
          status: "registered" as const,
          initialProject: toProject(initial!),
        };
      });
    },

    /** The caller supplies the ID, so a repeated request creates nothing new. */
    async createProject(
      input: CreateProjectInput,
    ): Promise<
      { status: "created" | "existing"; project: Project } | ProjectRejected
    > {
      const parsed = createProjectInputSchema.safeParse(input);
      if (!parsed.success) {
        return { status: "rejected", reason: "invalid_input" };
      }
      const { name } = parsed.data;
      const id = parsed.data.id.toLowerCase();
      const workspaceId = parsed.data.workspaceId.toLowerCase();
      return db.transaction(async (tx) => {
        if (!(await lockWorkspace(tx, workspaceId))) {
          return { status: "rejected", reason: "not_found" } as const;
        }
        const repeated = async () => {
          const [existing] = await tx
            .select()
            .from(projects)
            .where(eq(projects.id, id));
          if (!existing) return null;
          return existing.workspaceId === workspaceId && existing.name === name
            ? ({ status: "existing", project: toProject(existing) } as const)
            : ({ status: "rejected", reason: "conflict" } as const);
        };
        const before = await repeated();
        if (before) return before;
        // A running live provider can read outside its folder.
        const runningProject = await projectWithLiveRun(tx, workspaceId);
        if (runningProject !== null) {
          return {
            status: "rejected",
            reason: "live_run_active",
            runningProject,
          } as const;
        }
        const [created] = await tx
          .insert(projects)
          .values({ id, workspaceId, name })
          .onConflictDoNothing({ target: projects.id })
          .returning();
        // Only another workspace can have taken the ID meanwhile.
        return created
          ? ({ status: "created", project: toProject(created) } as const)
          : (await repeated())!;
      });
    },

    /** The workspace's projects, oldest first. */
    async listProjects(workspaceId: string): Promise<Project[]> {
      if (!uuidSchema.safeParse(workspaceId).success) return [];
      const rows = await db
        .select()
        .from(projects)
        .where(eq(projects.workspaceId, workspaceId))
        .orderBy(asc(projects.createdAt), asc(projects.id));
      return rows.map(toProject);
    },

    async getProject(workspaceId: string, id: string): Promise<Project | null> {
      if (
        !uuidSchema.safeParse(workspaceId).success ||
        !uuidSchema.safeParse(id).success
      ) {
        return null;
      }
      const [row] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.workspaceId, workspaceId), eq(projects.id, id)));
      return row ? toProject(row) : null;
    },

    /** The other project whose live run a live turn of this one waits for. */
    async liveRunElsewhere(
      workspaceId: string,
      projectId: string,
    ): Promise<string | null> {
      return projectWithLiveRun(db, workspaceId, projectId);
    },

    /** Null when the workspace is not registered. */
    async getInitialProject(workspaceId: string): Promise<Project | null> {
      if (!uuidSchema.safeParse(workspaceId).success) return null;
      const row = await initialProjectRow(db, workspaceId);
      return row ? toProject(row) : null;
    },
  };
}

export type ProjectStore = ReturnType<typeof createProjectStore>;
