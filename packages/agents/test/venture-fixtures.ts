import { randomUUID } from "node:crypto";
import type pg from "pg";

/* Synthetic records for the venture tests. */

/** An opportunity with one revision, stored directly at a stage. */
export async function storedOpportunity(
  pool: pg.Pool,
  projectId: string,
  stage = "validated",
) {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO opportunities (id, project_id, stage, decision_seq) VALUES ($1, $2, $3, 1)",
    [id, projectId, stage],
  );
  await pool.query(
    "INSERT INTO opportunity_revisions (opportunity_id, seq, fields) VALUES ($1, 1, $2)",
    [id, { name: "Invoices", businessModel: "Subscription" }],
  );
  return id;
}
