import type {
  ImportRow,
  ImportRowProblem,
  VentureDetail,
  VentureFields,
  VentureSummary,
} from "@founderos/agents";

/*
 * Browser side of the ventures API. Types only from the server package, so
 * none of its code reaches the browser.
 */

export type { VentureDetail, VentureSummary };

export type Task = VentureDetail["tasks"][number];
export type Milestone = VentureDetail["milestones"][number];

export const VENTURE_LABELS: Record<keyof VentureFields, string> = {
  name: "Name",
  objective: "Objective and goals",
  businessModel: "Business model",
  market: "Market",
};

export const TASK_STATUS_LABELS: Record<Task["status"], string> = {
  open: "Open",
  in_progress: "In progress",
  done: "Done",
  cancelled: "Cancelled",
};

export const PRIORITY_LABELS: Record<Task["priority"], string> = {
  high: "High",
  normal: "Normal",
  low: "Low",
};

export const MILESTONE_STATUS_LABELS: Record<Milestone["status"], string> = {
  planned: "Planned",
  reached: "Reached",
  dropped: "Dropped",
};

/** The query that names the page's project; without one it is the initial. */
export const projectQuery = (projectId: string | undefined) =>
  projectId ? `?project=${projectId}` : "";

const PRIORITIES = Object.keys(PRIORITY_LABELS);
const finished = (task: Task) =>
  task.status === "done" || task.status === "cancelled";

/** Unfinished first, then the nearest date, none last, then the priority. */
export const taskOrder = (a: Task, b: Task) =>
  Number(finished(a)) - Number(finished(b)) ||
  (a.dueOn ?? "9999-99-99").localeCompare(b.dueOn ?? "9999-99-99") ||
  PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);

export type Metric = VentureDetail["metrics"][number];
export type MetricPeriod = Metric["periods"][number];

export const KIND_LABELS = { actual: "Actual", forecast: "Forecast" } as const;

/** An amount with its currency or unit. Exact: the text is never a float. */
export function amountText(
  amount: string | null,
  metric: Pick<Metric, "currency" | "unit">,
) {
  if (amount === null) return "Unknown";
  const { currency, unit } = metric;
  const digits =
    currency === null
      ? 0
      : new Intl.NumberFormat("en", {
          style: "currency",
          currency,
        }).resolvedOptions().minimumFractionDigits!;
  const number = new Intl.NumberFormat(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: 6,
    // Decimal text is formatted exactly; the types here only know numbers.
  }).format(amount as unknown as number);
  return `${number} ${currency ?? unit}`;
}

export type ImportPreview = { rows: ImportRow[]; plan: string };

export const ROW_PROBLEMS: Record<ImportRowProblem, string> = {
  wrong_cell_count: "It does not have one cell for each column.",
  unknown_metric: "No metric has exactly this name. Define it first.",
  wrong_unit: "The unit is not the metric’s currency or unit.",
  invalid_period:
    "The period needs two dates like 2026-01-31, the start not after the end.",
  invalid_kind: "The kind must be actual or forecast.",
  invalid_amount:
    "The amount must be a plain number such as 1200.50, with no more decimals than its currency has, or the word unknown.",
  invalid_source: "The source is empty or longer than 1000 characters.",
  repeated_row: "An earlier row has the same metric, period and kind.",
  other_value_recorded:
    "Another value or source is recorded for this period. Correct it on this page.",
};
