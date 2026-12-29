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
