import type {
  OpportunityDetail,
  OpportunityStore,
  OpportunitySummary,
} from "@founderos/agents";
import { documentRequest, type ApiError } from "../documents/client";

/*
 * Browser side of the opportunities API. Types only from the server package, so
 * none of its code reaches the browser.
 */

export type { ApiError, OpportunityDetail, OpportunitySummary };

export type WeightsVersion = OpportunityDetail["weights"];
export type Dimension = keyof WeightsVersion["weights"];
export type Stage = OpportunityDetail["stage"];
export type Fields = OpportunityDetail["fields"];
export type FieldName = keyof Fields;

export type LinkOverview = Awaited<
  ReturnType<OpportunityStore["linkOverview"]>
>;

export const ROLE_LABELS: Record<string, string> = {
  supports: "Supports",
  contradicts: "Contradicts",
  background: "Background",
};

export const opportunityRequest = documentRequest;

export const STAGE_LABELS: Record<Stage, string> = {
  captured: "Captured",
  screening: "Screening",
  researching: "Researching",
  validating: "Validating",
  validated: "Validated",
  venture: "Venture",
  parked: "Parked",
  rejected: "Rejected",
};

export const DIMENSION_LABELS: Record<Dimension, string> = {
  pain: "Pain",
  willingness_to_pay: "Willingness to pay",
  reach: "Reach",
  feasibility: "Feasibility of a first version",
  structural_growth: "Structural growth",
  expansion: "Expansion",
  bootstrappability: "Bootstrappability",
};

export const FIELD_LABELS: Record<FieldName, string> = {
  name: "Name",
  customer: "Customer",
  decisionMaker: "Decision maker",
  problem: "Problem",
  alternatives: "Alternatives",
  solution: "Solution",
  businessModel: "Business model",
  pricingHypothesis: "Pricing hypothesis",
  distributionHypothesis: "Distribution hypothesis",
  firstVersionEstimate: "First-version estimate and assumptions",
  marketTrajectory: "Market trajectory",
  expansion: "Expansion",
  risks: "Risks",
  notes: "Notes",
  nextAction: "Next action",
};

export const TYPE_LABELS: Record<string, string> = {
  interview: "Interview",
  paid_pilot: "Paid pilot",
  landing_page: "Landing page",
  outreach: "Outreach",
  usability: "Usability",
  pricing: "Pricing",
  technical: "Technical",
};

export const OUTCOME_LABELS: Record<string, string> = {
  met: "Met",
  not_met: "Not met",
  inconclusive: "Inconclusive",
};

export const KIND_LABELS: Record<string, string> = {
  said: "What someone said",
  did: "What someone did",
};

export const UNKNOWN = "Unknown";

export const scoreText = (score: { mean: number; scoredWeight: number }) =>
  `${score.mean.toFixed(1)} of 10, ${score.scoredWeight}% of weight scored`;

export const dateTime = (value: string) => new Date(value).toLocaleString();

const ERRORS: Record<string, string> = {
  invalid_input: "Some entries are missing or not valid. Nothing was saved.",
  not_found: "This record is not available in this project.",
  conflict:
    "This is already saved with different content. Nothing was changed.",
  already_added:
    "This was already added and may have been edited since. Nothing was changed.",
  stale: "This changed since you loaded it. Nothing was saved.",
  converted:
    "This opportunity became a venture and no longer changes. Nothing was saved.",
  venture_exists:
    "This project already has a venture. A project can have one; nothing was changed.",
  not_allowed: "That change is not allowed from the current state.",
  evidence_required:
    "Validated needs a completed experiment with a recorded observation.",
  confirmation_required: "Confirm the evidence shown before validating.",
  measure_required: "Set the measure and the success threshold first.",
  measure_fixed: "The measure cannot change after planning.",
  hypothesis_fixed: "The hypothesis cannot change after planning.",
  reason_required: "Changing the success threshold needs a reason.",
  observation_required: "Record at least one observation before completing.",
  outcome_required: "Choose an outcome.",
  name_taken: "Another metric has this name. Nothing was saved.",
  unit_fixed:
    "The currency or unit cannot change, because recorded amounts are in it.",
  invalid_amount:
    "Enter the amount as a plain number with a point, such as 1200.50, with no more decimals than its currency has. Nothing was saved.",
  already_recorded:
    "A value is already recorded for this period. Use Correct in the table; nothing was saved.",
  import_refused: "Some rows are refused, so nothing was imported.",
  file_too_large: "The file is larger than 256 KiB. Split it.",
  not_csv: "This is not a readable CSV file: check its quotes.",
  wrong_columns:
    "The first line must name these columns, separated by commas: metric, unit, period_start, period_end, kind, amount, source.",
  no_rows: "The file has no rows.",
  too_many_rows: "The file has more than 1000 rows. Split it.",
  duplicate:
    "Another record has this web address, email or profile page already. Nothing was saved.",
  possible_duplicate:
    "The company has a contact of this name already. Nothing was saved.",
  identifier_fixed:
    "A saved web address, email or profile page cannot change. Nothing was saved.",
  do_not_contact:
    "This company or contact is marked do-not-contact. Nothing was saved.",
  recipient_missing:
    "No address is recorded for this channel. Nothing was approved.",
  signal_required:
    "Record the lead’s buying signal first; a draft is written for it.",
  approval_required: "This needs an approved draft first.",
  already_sent: "This version is recorded as sent already.",
  future_date: "The day is in the future. Nothing was recorded.",
  record_required:
    "This stage needs a recorded interaction first: a sent message, a reply, that they wrote first, or a conversion. After reopening, only what happened since then counts.",
  sign_in_required:
    "Your session ended. Sign in again in another tab, then try again here.",
};

export const errorText = (code: string) =>
  ERRORS[code] ?? "FounderOS could not complete the request. Try again.";

type Link = LinkOverview["links"][number];

/**
 * The links of a signal or an insight. For a signal, `through` holds the
 * opportunities linked only to one of its insights, each once.
 */
export function evidenceLinks(
  links: Link[],
  signalId: string,
  insightId: string | null,
) {
  const own = links.filter(
    (link) => link.signalId === signalId && link.insightId === insightId,
  );
  const through =
    insightId === null
      ? links.filter(
          (link, index) =>
            link.signalId === signalId &&
            link.insightId !== null &&
            !own.some((o) => o.opportunityId === link.opportunityId) &&
            links.findIndex(
              (other) =>
                other.signalId === signalId &&
                other.insightId !== null &&
                other.opportunityId === link.opportunityId,
            ) === index,
        )
      : [];
  return { own, through };
}

/** What a history entry records; on equal times, earlier kinds come first. */
export const HISTORY_KINDS = [
  "revision",
  "link",
  "score",
  "decision",
  "experiment",
  "unlink",
] as const;
export type HistoryEntry = {
  at: string;
  kind: (typeof HISTORY_KINDS)[number];
  /** Revision, version or decision number; 0 when there is none. */
  seq: number;
  key: string;
};

/** Oldest first; equal times by kind, then number, then key. */
export const historyOrder = (a: HistoryEntry, b: HistoryEntry) =>
  a.at.localeCompare(b.at) ||
  HISTORY_KINDS.indexOf(a.kind) - HISTORY_KINDS.indexOf(b.kind) ||
  a.seq - b.seq ||
  a.key.localeCompare(b.key);

/** The list filters an address asks for; anything not valid is left out. */
export function readListFilters(
  params: Record<string, string | string[] | undefined>,
) {
  const stage = typeof params.stage === "string" ? params.stage : "";
  const text = typeof params.text === "string" ? params.text : "";
  return {
    stage: stage === "open" || Object.hasOwn(STAGE_LABELS, stage) ? stage : "",
    text: text.length <= 200 ? text : "",
  };
}

/** Whether an opportunity holds the words of the list's text filter. */
export const matchesText = (
  item: Pick<
    OpportunitySummary,
    "name" | "customer" | "problem" | "nextAction"
  >,
  text: string,
) => {
  const words = text.trim().toLowerCase();
  return (
    !words ||
    [item.name, item.customer, item.problem, item.nextAction].some((value) =>
      value.toLowerCase().includes(words),
    )
  );
};

/** The address of the list with these filters; empty ones are left out. */
export function listAddress(
  project: string,
  filters: { stage: string; text: string },
) {
  const params = new URLSearchParams({ project });
  if (filters.stage) params.set("stage", filters.stage);
  if (filters.text) params.set("text", filters.text);
  return `/opportunities?${params}`;
}
