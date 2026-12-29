import { schema, type Database } from "@founderos/database/connection";
import { and, eq, sql } from "drizzle-orm";
import { rejected, type Tx } from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";

/* Helpers shared by the venture stores. */

const { ventures } = schema;

/**
 * Runs a change under the lock of the project's venture and marks it updated.
 * A venture of another project is not found.
 */
export async function changeVenture<T extends { status: string }>(
  db: Database,
  projectId: string,
  id: string,
  run: (tx: Tx, venture: typeof ventures.$inferSelect) => Promise<T>,
) {
  if (!isUuid(projectId) || !isUuid(id)) return rejected("not_found");
  return db.transaction(async (tx) => {
    const [venture] = await tx
      .select()
      .from(ventures)
      .where(and(eq(ventures.id, id), eq(ventures.projectId, projectId)))
      .for("no key update");
    if (!venture) return rejected("not_found");
    const result = await run(tx, venture);
    if (result.status === "ok") {
      await tx
        .update(ventures)
        .set({ updatedAt: sql`now()` })
        .where(eq(ventures.id, venture.id));
    }
    return result;
  });
}

/** Whether a stored row still holds what was sent. */
export const holds = (row: object, sent: object) =>
  Object.entries(sent).every(
    ([key, value]) => (row as Record<string, unknown>)[key] === value,
  );
