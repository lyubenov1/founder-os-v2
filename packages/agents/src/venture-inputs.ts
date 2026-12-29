import { z } from "zod";
import { clean, date, optional, required, revision } from "./text-inputs.js";

/* Validation of what the owner enters about a venture. */

/** Made by the sender, so a repeated request adds one record. */
const id = z.uuid().transform((value) => value.toLowerCase());
const title = clean(200).min(1);

const ventureFieldsSchema = z.strictObject({
  name: title,
  objective: optional,
  businessModel: optional,
  market: optional,
});
export type VentureFields = z.output<typeof ventureFieldsSchema>;

export const ventureEditSchema = z.strictObject({
  expectedRevision: revision,
  fields: ventureFieldsSchema,
});

export const taskSchema = z.strictObject({
  title,
  notes: optional,
  status: z.enum(["open", "in_progress", "done", "cancelled"]),
  priority: z.enum(["low", "normal", "high"]),
  dueOn: date.nullable(),
});

export const milestoneSchema = z.strictObject({
  title,
  targetOn: date.nullable(),
  status: z.enum(["planned", "reached", "dropped"]),
});

export const itemAddSchema = <T extends z.ZodType>(fields: T) =>
  z.strictObject({ id, fields });
export const itemEditSchema = <T extends z.ZodType>(fields: T) =>
  z.strictObject({ id, expectedRevision: revision, fields });

export const ventureDecisionSchema = z.strictObject({
  id,
  decidedOn: date,
  decision: required,
  rationale: required,
  alternatives: optional,
});

const line = (max: number) =>
  clean(max).refine((value) => !/\p{Cc}/u.test(value));

/** A metric is money in a currency, or a number with a unit. */
export const metricSchema = z
  .strictObject({
    name: line(200).min(1),
    meaning: optional,
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
    unit: line(50),
  })
  .refine((metric) => (metric.currency === null) === (metric.unit !== ""));

const valueFields = z.strictObject({
  metricId: id,
  periodStart: date,
  periodEnd: date,
  kind: z.enum(["actual", "forecast"]),
  /** Decimal text, checked against the metric's currency. Null is unknown. */
  amount: z.string().max(40).nullable(),
  source: clean(1000).min(1),
});
const ordered = (value: { periodStart: string; periodEnd: string }) =>
  value.periodStart <= value.periodEnd;

export const valueSchema = valueFields.refine(ordered);
export const valueRecordSchema = valueFields
  .extend({
    /** The version this one corrects, or 0 for the first value. */
    expectedVersion: z.number().int().min(0),
  })
  .refine(ordered);

export const importPreviewSchema = z.strictObject({ csv: z.string() });
export const importApplySchema = z.strictObject({
  csv: z.string(),
  /** Names the preview the owner saw. */
  plan: z.string().max(64),
});
