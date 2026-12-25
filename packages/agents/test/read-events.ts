import type { RunStore, StoredRunEvent } from "../src/runs.js";

/** Reads a run's stored events after `afterSeq` with the product's own reader. */
export async function readEvents(
  runs: Pick<RunStore, "eventReader">,
  runId: string,
  afterSeq = 0,
) {
  const reader = runs.eventReader(runId, afterSeq);
  const events: StoredRunEvent[] = [];
  for (;;) {
    const page = await reader.next();
    if (page.status !== "ok") return page;
    events.push(...page.events);
    if (page.caughtUp) {
      const { status, state, lastSeq } = page;
      return { status, state, events, lastSeq };
    }
  }
}
