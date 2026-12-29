import type { OpenRunCounts, OpenRunState } from "@founderos/agents";

/* Overview count cards. Every number is a database count. */

type RunCount = OpenRunCounts | "unavailable";

type CountCard = {
  title: string;
  /** The count, or the reason there is none. */
  value: string;
  description: string;
};

const stateLabels = {
  running: "running",
  awaiting_approval: "awaiting approval",
  queued: "queued",
} satisfies Record<OpenRunState, string>;

const stateOrder: OpenRunState[] = ["running", "awaiting_approval", "queued"];

export function runCountCard(count: RunCount): CountCard {
  const title = "Active runs";
  if (count === "unavailable") {
    return {
      title,
      value: "Unavailable",
      description:
        "Runs could not be counted. Check the local database, then refresh.",
    };
  }
  if (count.total === 0) {
    return { title, value: "0", description: "No runs are in progress." };
  }
  const parts = stateOrder
    .filter((state) => count.byState[state] > 0)
    .map((state) => `${count.byState[state]} ${stateLabels[state]}`);
  return {
    title,
    value: String(count.total),
    description: `${parts.join(" · ")}.`,
  };
}

function recordCard(
  title: string,
  count: number | "unavailable",
  whenNone: string,
  description: string,
): CountCard {
  if (count === "unavailable") {
    return {
      title,
      value: "Unavailable",
      description: "Could not be counted. Check the local database.",
    };
  }
  return {
    title,
    value: String(count),
    description: count === 0 ? whenNone : description,
  };
}

export const signalCountCard = (count: number | "unavailable") =>
  recordCard(
    "Captured signals",
    count,
    "Nothing captured yet. Start by pasting a text on the Signals page.",
    "Signals that are not archived.",
  );

export const opportunityCountCard = (count: number | "unavailable") =>
  recordCard(
    "Active opportunities",
    count,
    "None active. Capture one on the Opportunities page, or create one from a signal or insight.",
    "Still before validation, and not parked or rejected.",
  );
