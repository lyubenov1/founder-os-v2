import { z } from "zod";
import {
  OPPORTUNITY_DIMENSIONS,
  STAGES,
  validWeights,
  type OpportunityDimension,
} from "./opportunity-rules.js";

/* Validation of what the owner enters. Empty text means unknown. */

export const RECORD_FIELDS = [
  "name",
  "customer",
  "decisionMaker",
  "problem",
  "alternatives",
  "solution",
  "businessModel",
  "pricingHypothesis",
  "distributionHypothesis",
  "firstVersionEstimate",
  "marketTrajectory",
  "expansion",
  "risks",
  "notes",
  "nextAction",
] as const;

const clean = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    // PostgreSQL stores neither NUL nor half of a surrogate pair.
    .refine((value) => !value.includes("\0") && !/\p{Surrogate}/u.test(value));
const optional = clean(5000);
const required = clean(5000).min(1);
const revision = z.number().int().min(1);
const id = z.uuid();

export const recordSchema = z.strictObject({
  ...(Object.fromEntries(
    RECORD_FIELDS.map((field) => [field, optional.default("")]),
  ) as Record<(typeof RECORD_FIELDS)[number], z.ZodDefault<typeof optional>>),
  name: clean(200).min(1),
});
export type OpportunityFields = z.output<typeof recordSchema>;

export const createSchema = z.strictObject({ id, fields: recordSchema });
export const editSchema = z.strictObject({
  expectedRevision: revision,
  fields: recordSchema,
});

export const decisionSchema = z.strictObject({
  to: z.enum(STAGES),
  expectedDecision: z.number().int().min(0),
  rationale: required,
  alternatives: optional.default(""),
  /** For `validated`: the experiments shown to and confirmed by the owner. */
  confirmedEvidence: z.array(id).max(1000).optional(),
});

const byDimension = <T extends z.ZodType>(value: T) =>
  z.strictObject(
    Object.fromEntries(OPPORTUNITY_DIMENSIONS.map((d) => [d, value])) as Record<
      OpportunityDimension,
      T
    >,
  );

export const scoreSchema = z.strictObject({
  expectedVersion: z.number().int().min(0),
  /** The weights version the owner saw. */
  expectedWeights: revision,
  dimensions: byDimension(
    z
      .strictObject({
        score: z.number().int().min(0).max(10).nullable(),
        reason: clean(1000),
      })
      .refine((entry) => entry.score === null || entry.reason !== ""),
  ),
});

export const weightsSchema = z.strictObject({
  expectedVersion: revision,
  weights: byDimension(z.number().int().min(0).max(100)).refine((weights) =>
    validWeights(weights),
  ),
});

export const hypothesisSchema = z.strictObject({
  /** Made by the sender, like an observation's. */
  id,
  statement: required,
});
export const hypothesisStatusSchema = z.strictObject({
  hypothesisId: id,
  status: z.enum(["open", "supported", "contradicted"]),
});

// PostgreSQL has no year 0.
const date = z.iso.date().refine((value) => !value.startsWith("0000"));
const day = date.nullable();
export const experimentFieldsSchema = z
  .strictObject({
    // Compared with the stored ID, which is lower case.
    hypothesisId: id.transform((value) => value.toLowerCase()),
    type: z.enum([
      "interview",
      "paid_pilot",
      "landing_page",
      "outreach",
      "usability",
      "pricing",
      "technical",
    ]),
    population: optional,
    method: optional,
    measure: optional,
    successThreshold: optional,
    plannedStart: day,
    plannedEnd: day,
    costCeilingMinor: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .nullable(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
  })
  .refine((f) => (f.costCeilingMinor === null) === (f.currency === null))
  .refine(
    (f) => !f.plannedStart || !f.plannedEnd || f.plannedStart <= f.plannedEnd,
  );

export const experimentAddSchema = z.strictObject({
  id,
  fields: experimentFieldsSchema,
});

export const experimentEditSchema = z.strictObject({
  experimentId: id,
  expectedRevision: revision,
  fields: experimentFieldsSchema,
  thresholdReason: optional.default(""),
});

export const experimentMoveSchema = z.strictObject({
  experimentId: id,
  expectedRevision: revision,
  to: z.enum(["planned", "running", "completed", "abandoned"]),
  outcome: z.enum(["met", "not_met", "inconclusive"]).optional(),
});

export const observationSchema = z.strictObject({
  /** Made by the sender, so a repeated request records one observation. */
  id,
  experimentId: id,
  observedOn: date,
  what: required,
  source: required,
  quantity: z.number().finite().nullable(),
  kind: z.enum(["said", "did"]),
});

const linkFields = {
  signalId: id,
  /** Null links the signal itself. */
  insightId: id.nullable(),
  role: z.enum(["supports", "contradicts", "background"]),
  note: clean(1000),
};
export const linkSchema = z.strictObject(linkFields);
export const unlinkSchema = z.strictObject({ linkId: id });
/** A new opportunity and its first link. */
export const fromEvidenceSchema = z.strictObject({
  id,
  fields: recordSchema,
  link: linkSchema,
});
