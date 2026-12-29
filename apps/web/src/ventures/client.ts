import type {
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
