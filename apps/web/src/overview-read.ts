import {
  countOpenRuns,
  countSignals,
  createOpportunityStore,
  recentSignals,
} from "@founderos/agents";
import type { Database } from "@founderos/database/connection";
import { logFailure } from "./log-failure";

/*
 * What the Overview reads. Each value is read on its own; a failed read is
 * "unavailable", never zero.
 */

export async function readOverview(
  db: Database,
  /** Null when the workspace cannot be read. */
  workspaceId: string | null,
  /** One project, or all of them without it. */
  projectId?: string,
) {
  const read = async <T>(value: () => Promise<T>) => {
    try {
      return await value();
    } catch (error) {
      logFailure("an Overview read", error);
      return "unavailable" as const;
    }
  };
  const scoped = <T>(value: (workspace: string) => Promise<T>) =>
    workspaceId === null
      ? Promise.resolve("unavailable" as const)
      : read(() => value(workspaceId));
  const [runs, signals, opportunities, recent] = await Promise.all([
    scoped((id) => countOpenRuns(db, id, projectId)),
    scoped((id) => countSignals(db, id, projectId)),
    scoped((id) =>
      createOpportunityStore(db).countOpenOpportunities(id, projectId),
    ),
    scoped((id) => recentSignals(db, id, projectId)),
  ]);
  return { runs, signals, opportunities, recent };
}

export type OverviewData = Awaited<ReturnType<typeof readOverview>>;
