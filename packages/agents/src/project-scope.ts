import { schema } from "@founderos/database/connection";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

export const isUuid = (value: string) => z.uuid().safeParse(value).success;

/**
 * Limits a query to one project. Anything that is not a project's ID, also a
 * missing one, matches nothing: it never means "no filter".
 */
export function inProject(
  column: typeof schema.conversations.projectId | typeof schema.runs.projectId,
  projectId: string,
) {
  return isUuid(projectId) ? eq(column, projectId) : sql`false`;
}
