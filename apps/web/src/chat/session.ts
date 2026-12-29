import type { RunRecord } from "@founderos/agents";

type Run = Pick<RunRecord, "startedAt" | "providerSessionId">;

/**
 * The session the next turn on a branch may continue, after `run`. A turn that
 * never started is passed over, as when the run store chooses a session.
 */
export function sessionAfter(run: Run, before: string | null) {
  return run.startedAt === null ? before : run.providerSessionId;
}

/**
 * Whether the run continued the session `before` it, as recorded on the runs.
 * Null until the run has a session.
 */
export function sessionChoice(run: Run, before: string | null) {
  if (run.providerSessionId === null) return null;
  return run.providerSessionId === before ? "resumed" : "new";
}
