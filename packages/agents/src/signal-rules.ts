import { z } from "zod";

/* The pure rules for signals: inputs, excerpts, links and scores. */

export const MAX_SIGNAL_BYTES = 200 * 1024;
export const SIGNAL_PAGE_SIZE = 20;
export const MAX_EXCERPT = 4000;

export const CLAIM_KINDS = [
  "fact",
  "anecdote",
  "forecast",
  "promotion",
  "opinion",
  "recommendation",
] as const;
export const CHECK_STATUSES = [
  "unverified",
  "supported",
  "contradicted",
  "mixed",
] as const;
export const VERDICTS = [
  "actionable",
  "worth_investigating",
  "already_known",
  "promotional",
  "insufficient_evidence",
] as const;
export const SIGNAL_STATES = ["inbox", "assessed", "archived"] as const;
export const STANCES = ["supports", "contradicts", "context"] as const;

/** Percent weights. Each stored assessment keeps the weights it was made with. */
export const SCORE_WEIGHTS = {
  evidenceQuality: 30,
  commercialRelevance: 25,
  actionability: 20,
  novelty: 15,
  intellectualHonesty: 10,
} as const;
export type Dimension = keyof typeof SCORE_WEIGHTS;
export const DIMENSIONS = Object.keys(SCORE_WEIGHTS) as Dimension[];

export type CheckStatus = (typeof CHECK_STATUSES)[number];
export type Scores = Partial<
  Record<Dimension, { score: number; reason: string }>
>;

/**
 * The weighted mean over scored dimensions only, and the share of the weight
 * that was scored. An unknown dimension is never counted as zero.
 */
export function weightedScore(
  scores: Scores,
  weights: Record<string, number> = SCORE_WEIGHTS,
) {
  let sum = 0;
  let scored = 0;
  let total = 0;
  for (const [dimension, weight] of Object.entries(weights)) {
    total += weight;
    const entry = scores[dimension as Dimension];
    if (!entry) continue;
    sum += entry.score * weight;
    scored += weight;
  }
  return {
    mean: scored === 0 ? null : Math.round((sum / scored) * 10) / 10,
    coverage: total === 0 ? 0 : Math.round((scored / total) * 100),
  };
}

/** Where the excerpt first occurs, in UTF-16 offsets, or null. Exact match only. */
export function findExcerpt(content: string, excerpt: string) {
  const start = excerpt === "" ? -1 : content.indexOf(excerpt);
  return start < 0 ? null : { start, end: start + excerpt.length };
}

/** An http or https address without credentials. It is stored, never fetched. */
export function isSourceUrl(value: string) {
  if (!/^https?:\/\/[^\s\\]+$/i.test(value) || /\p{Cc}/u.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** How well the claims linked to an insight are checked now. */
export function claimSupport(statuses: CheckStatus[]) {
  const supported = statuses.filter((status) => status === "supported").length;
  if (supported === 0) return "unsupported" as const;
  return supported === statuses.length
    ? ("supported" as const)
    : ("partly_supported" as const);
}

/**
 * What is known about where an insight's text comes from. `claims` holds the
 * versions of each claim shown with it, newest first.
 */
export function insightState(
  insight: { sourceRunId: string | null },
  claims: { status: CheckStatus; sourceRunId: string | null }[][],
) {
  const support = claimSupport(claims.map((versions) => versions[0]!.status));
  return {
    /** Its own text, or that of a claim, was accepted from a run. */
    model: [insight, ...claims.flat()].some((row) => row.sourceRunId !== null),
    support,
    /** From a captured signal, and its claims are not all supported now. */
    outside: support !== "supported",
  };
}

/** Text PostgreSQL can store unchanged. */
const stored = z
  .string()
  .refine((value) => !value.includes("\0") && !/\p{Surrogate}/u.test(value));
export const line = (max: number) => stored.pipe(z.string().trim().max(max));
export const required = (max: number) =>
  stored.pipe(z.string().trim().min(1).max(max));
const url = z.string().trim().max(2048).refine(isSourceUrl);
const optionalUrl = z.union([z.literal(""), url]).default("");

/** Made by the sender, so a repeated request records one entry. */
const sentId = z.uuid().transform((id) => id.toLowerCase());

/** The run whose reply the owner accepts this from, if any. */
const sourceRunId = sentId.nullable().default(null);

export const captureSchema = z.strictObject({
  // Kept exactly as given: it is the original.
  content: stored.refine(
    (value) =>
      value.trim() !== "" &&
      Buffer.byteLength(value, "utf8") <= MAX_SIGNAL_BYTES,
  ),
  title: line(200).default(""),
  sourceUrl: optionalUrl,
  author: line(200).default(""),
  // PostgreSQL has no year 0.
  publishedOn: z
    .union([
      z.literal(""),
      z.iso.date().refine((value) => !value.startsWith("0000")),
    ])
    .default(""),
  question: line(2000).default(""),
});

const claimFields = z.strictObject({
  statement: required(2000),
  /** Not trimmed: it must occur in the original as given. */
  excerpt: stored.pipe(z.string().max(MAX_EXCERPT)).default(""),
  kind: z.enum(CLAIM_KINDS),
  status: z.enum(CHECK_STATUSES).default("unverified"),
  evidence: z
    .array(
      z.strictObject({
        note: required(2000),
        url: optionalUrl,
        stance: z.union([z.literal(""), z.enum(STANCES)]).default(""),
      }),
    )
    .max(20)
    .default([]),
  sourceRunId,
});
/** What a model says is never a check; the owner checks it in a correction. */
const uncheckedFromRun = (claim: {
  sourceRunId: string | null;
  status: CheckStatus;
}) => claim.sourceRunId === null || claim.status === "unverified";
export const claimSchema = claimFields
  .extend({ id: sentId })
  .refine(uncheckedFromRun);
export type Evidence = z.output<typeof claimSchema>["evidence"][number];

export const correctionSchema = claimFields
  .extend({
    /** The version the owner corrected. */
    expectedVersion: z.number().int().min(1),
    reason: required(1000),
  })
  .refine(uncheckedFromRun);

const score = z.strictObject({
  score: z.number().int().min(0).max(10),
  reason: required(1000),
});

export const assessmentSchema = z.strictObject({
  /** The version it was made from; 0 for the first. */
  expectedVersion: z.number().int().min(0),
  verdict: z.enum(VERDICTS),
  summary: required(4000),
  limitations: line(4000).default(""),
  scores: z
    .strictObject({
      evidenceQuality: score.optional(),
      commercialRelevance: score.optional(),
      actionability: score.optional(),
      novelty: score.optional(),
      intellectualHonesty: score.optional(),
    })
    .default({}),
  sourceRunId,
});

export const insightSchema = z.strictObject({
  id: sentId,
  statement: required(2000),
  implications: required(4000),
  sourceRunId,
  tags: z
    .array(required(40))
    .max(10)
    .default([])
    .transform((tags) => [...new Set(tags)]),
  claimIds: z
    .array(z.uuid())
    .max(100)
    .default([])
    .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
});
