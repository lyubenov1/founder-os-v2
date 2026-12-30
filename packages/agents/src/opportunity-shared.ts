import { schema, type Database } from "@founderos/database/connection";
import { and, eq } from "drizzle-orm";
import { isUuid } from "./project-scope.js";
import type { ImportFileProblem } from "./venture-csv.js";

/* Helpers shared by the opportunity stores. */

export type Source = Pick<Database, "select" | "selectDistinctOn">;
export type Tx = Pick<Database, "select" | "insert" | "update">;

export type OpportunityRejection =
  | "invalid_input"
  | "not_found"
  | "conflict"
  /** The experiment exists with other content; it may have been edited. */
  | "already_added"
  /** The state changed since it was read. */
  | "stale"
  /** The opportunity became a venture and no longer changes. */
  | "converted"
  /** The project already has its one venture. */
  | "venture_exists"
  /** The rules do not allow this change from the current state. */
  | "not_allowed"
  | "evidence_required"
  | "confirmation_required"
  | "measure_required"
  | "measure_fixed"
  | "hypothesis_fixed"
  | "reason_required"
  | "observation_required"
  | "outcome_required"
  /** Another metric of the venture has this name. */
  | "name_taken"
  | "unit_fixed"
  | "invalid_amount"
  /** The period has a value already; it can only be corrected. */
  | "already_recorded"
  | "import_refused"
  /** Another company or contact has this identifier. */
  | "duplicate"
  | "identifier_fixed"
  | "do_not_contact"
  /** The lead has no address for the draft's channel. */
  | "recipient_missing"
  | "signal_required"
  | "approval_required"
  /** The approved version was recorded as sent before. */
  | "already_sent"
  /** The stage needs an interaction that is not recorded. */
  | "record_required"
  | "future_date"
  | "possible_duplicate"
  | ImportFileProblem;

export const rejected = (reason: OpportunityRejection) => ({
  status: "rejected" as const,
  reason,
});

/**
 * Locks the project's opportunity until the transaction ends, or says why it
 * cannot change.
 */
export async function lockOpportunity(
  tx: Source,
  projectId: string,
  id: string,
) {
  if (!isUuid(projectId) || !isUuid(id)) return rejected("not_found");
  const { opportunities } = schema;
  const [row] = await tx
    .select()
    .from(opportunities)
    .where(
      and(eq(opportunities.id, id), eq(opportunities.projectId, projectId)),
    )
    .for("no key update");
  if (!row) return rejected("not_found");
  if (row.stage === "venture") return rejected("converted");
  return { status: "locked" as const, row };
}
