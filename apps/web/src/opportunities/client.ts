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
    "This experiment was already added and may have been edited since. Nothing was changed.",
  stale: "This changed since you loaded it. Nothing was saved.",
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
  sign_in_required:
    "Your session ended. Sign in again in another tab, then try again here.",
};

export const errorText = (code: string) =>
  ERRORS[code] ?? "FounderOS could not complete the request. Try again.";
