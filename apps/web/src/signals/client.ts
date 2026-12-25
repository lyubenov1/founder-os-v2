import type { Dimension, SignalDetail, SignalStore } from "@founderos/agents";
import { documentErrorText } from "../documents/client";

/* Browser types and labels for the signals API. Types only from the server. */

export type SignalList = Awaited<ReturnType<SignalStore["list"]>> & {
  projectId: string;
};
export type InsightList = Awaited<ReturnType<SignalStore["listInsights"]>> & {
  projectId: string;
};
export type Detail = SignalDetail & {
  projectId: string;
  weights: Record<Dimension, number>;
};
export type Claim = Detail["claims"][number];
export type Insight = Detail["insights"][number];

export const label = (value: string) => value.replaceAll("_", " ");

export const DIMENSION_LABELS: Record<Dimension, string> = {
  evidenceQuality: "Evidence quality",
  commercialRelevance: "Commercial relevance",
  actionability: "Actionability",
  novelty: "Novelty",
  intellectualHonesty: "Intellectual honesty",
};

export const supportLabels = {
  supported: "Supported",
  partly_supported: "Partly supported",
  unsupported: "Unsupported",
};

export function signalErrorText(code: string) {
  if (code === "not_found") return "This signal does not exist here.";
  if (code === "invalid_input")
    return "Some input is missing, too long or not valid. Addresses must be http or https without a user name or password.";
  if (code === "excerpt_not_found")
    return "The excerpt does not occur in the original text. Copy it exactly.";
  if (code === "evidence_required")
    return "Add at least one evidence note, or leave the claim unverified.";
  if (code === "conflict")
    return "This is already saved with different content. Nothing was changed.";
  if (code === "stale")
    return "This claim was corrected since you loaded it. Reload and try again.";
  return documentErrorText(code);
}
