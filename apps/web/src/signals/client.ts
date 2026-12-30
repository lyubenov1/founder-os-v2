import type {
  AnalysisDraft,
  Dimension,
  RunState,
  SignalDetail,
  SignalStore,
} from "@founderos/agents";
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

/** What an analysis would send, and the runs started from the signal so far. */
export type Analyses = {
  request: { text: string; size: number; limit: number };
  runs: Awaited<ReturnType<SignalStore["analyses"]>>;
};
export type Analysis = {
  state: RunState;
  ended: boolean;
  draft: AnalysisDraft | null;
};

/** Said of all text that may hold accepted model text. */
export const MODEL_WORDS = "May contain a model’s words";

/** The labels of a text by where it came from. */
export const originLabels = (
  origin: { model: boolean; outside: boolean } | null,
) => [
  ...(origin?.model ? [MODEL_WORDS] : []),
  ...(origin?.outside ? ["From a captured signal, not verified"] : []),
];

/** The labels of a linked insight as one sentence, or "". */
export const insightLabels = (
  labels: { model: boolean; outside: boolean } | null,
) => {
  const texts = originLabels(labels);
  return texts.length > 0
    ? `Labels of the insight: ${texts.join("; ").toLowerCase()}.`
    : "";
};

/** The label of a record that may hold accepted model text, or "". */
export const modelText = (item: {
  model: boolean;
  sourceRunId: string | null;
}) =>
  item.model
    ? `${MODEL_WORDS}.${item.sourceRunId ? " Accepted from an analysis." : ""}`
    : "";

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
  if (code === "run_not_from_signal")
    return "That reply does not belong to this signal. Nothing was saved.";
  if (code === "conflict")
    return "This is already saved with different content. Nothing was changed.";
  if (code === "stale")
    return "This claim was corrected since you loaded it. Reload and try again.";
  return documentErrorText(code);
}

/** The state filter's choices, in the order shown. */
export const STATE_FILTERS = {
  "": "All",
  active: "Not archived",
  inbox: "Inbox",
  assessed: "Assessed",
  archived: "Archived",
};
export type StateFilter = keyof typeof STATE_FILTERS;
export type ListView = {
  tab: "signals" | "insights";
  state: StateFilter;
  query: string;
  offset: number;
};

const one = (value: string | string[] | undefined) =>
  typeof value === "string" ? value : "";

/** The list view an address asks for; anything not valid is left out. */
export function readListView(
  params: Record<string, string | string[] | undefined>,
): ListView {
  const tab = one(params.tab) === "insights" ? "insights" : "signals";
  const state = one(params.state);
  const query = one(params.q).trim();
  const offset = one(params.offset);
  return {
    tab,
    state:
      tab === "signals" && Object.hasOwn(STATE_FILTERS, state)
        ? (state as StateFilter)
        : "",
    query: query.length <= 200 && !query.includes("\0") ? query : "",
    offset:
      /^\d{1,6}$/.test(offset) && Number(offset) <= 100_000
        ? Number(offset)
        : 0,
  };
}

/** The address of a list view; defaults are left out. */
export function listAddress(project: string, view: ListView) {
  const params = new URLSearchParams({ project });
  if (view.tab === "insights") params.set("tab", "insights");
  if (view.tab === "signals" && view.state) params.set("state", view.state);
  if (view.query) params.set("q", view.query);
  if (view.offset) params.set("offset", String(view.offset));
  return `/signals?${params}`;
}

/** Which part of the list is shown, for example "21–40 of 45 signals". */
export function rangeText(
  page: { offset: number; total: number },
  shown: number,
  noun: "signal" | "insight",
) {
  const nouns = page.total === 1 ? noun : `${noun}s`;
  if (shown === 0) return `None of ${page.total} ${nouns} on this page`;
  if (page.total === 1) return `1 ${noun}`;
  const first = page.offset + 1;
  const last = page.offset + shown;
  return `${first === last ? first : `${first}–${last}`} of ${page.total} ${nouns}`;
}
