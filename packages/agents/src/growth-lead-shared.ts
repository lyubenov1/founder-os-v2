import { schema, type Database } from "@founderos/database/connection";
import { and, eq, sql } from "drizzle-orm";
import { rejected, type Tx } from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";

const { growthLeads: leads } = schema;
export type Lead = typeof leads.$inferSelect;

/**
 * Runs a change under the lock of the project's lead and marks it updated. A
 * lead of another project is not found.
 */
export async function changeLead<T extends { status: string }>(
  db: Database,
  projectId: string,
  id: string,
  run: (tx: Tx, lead: Lead) => Promise<T>,
) {
  if (!isUuid(projectId) || !isUuid(id)) return rejected("not_found");
  return db.transaction(async (tx) => {
    const [lead] = await tx
      .select()
      .from(leads)
      .where(and(eq(leads.id, id), eq(leads.projectId, projectId)))
      .for("no key update");
    if (!lead) return rejected("not_found");
    const result = await run(tx, lead);
    if (result.status === "ok") {
      await tx
        .update(leads)
        .set({ updatedAt: sql`now()` })
        .where(eq(leads.id, lead.id));
    }
    return result;
  });
}
