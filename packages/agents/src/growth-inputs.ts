import { z } from "zod";
import {
  CHANNELS,
  INTERACTION_TYPES,
  LEAD_STAGES,
  normalizeDomain,
  normalizeEmail,
  normalizeProfile,
} from "./growth-rules.js";
import {
  clean,
  date,
  id,
  line,
  optional,
  required,
  revision,
} from "./text-inputs.js";

/* Validation of what the owner enters about leads and outreach. */

/** An identifier in the form that finds duplicates; empty text means unknown. */
const identifier = (normalize: (typed: string) => string | null) =>
  line(1000).transform((typed, context) => {
    if (!typed) return null;
    const value = normalize(typed);
    // A saved address is read again on every edit, so it must stay the same.
    // It grows when its letters are encoded.
    if (
      value === null ||
      normalize(value) !== value ||
      Buffer.byteLength(value) > 1000
    ) {
      context.addIssue("Not a valid address.");
    }
    return value;
  });

const name = line(200).min(1);
const source = clean(1000).min(1);

const companyFields = z
  .strictObject({
    name,
    domain: identifier(normalizeDomain),
    profile: identifier(normalizeProfile),
    source,
  })
  .refine((fields) => fields.domain !== null || fields.profile !== null);
const contactFields = z
  .strictObject({
    name,
    role: line(200),
    email: identifier(normalizeEmail),
    profile: identifier(normalizeProfile),
    source,
  })
  .refine((fields) => fields.email !== null || fields.profile !== null);

export const companyAddSchema = z.strictObject({ id, fields: companyFields });
export const companyEditSchema = z.strictObject({
  id,
  expectedRevision: revision,
  fields: companyFields,
});
export const contactAddSchema = z.strictObject({
  id,
  companyId: id,
  /** Contacts of the same name that the owner says are other people. */
  otherThan: z.array(id).max(1000),
  fields: contactFields,
});
export const contactEditSchema = z.strictObject({
  id,
  expectedRevision: revision,
  fields: contactFields,
});

/** A do-not-contact decision about a company or a contact. */
export const markSchema = z
  .strictObject({
    id,
    companyId: id.nullable(),
    contactId: id.nullable(),
    decision: z.enum(["marked", "lifted"]),
    /** Number of the last decision the owner saw, or 0. */
    expectedSeq: z.number().int().min(0),
    decidedOn: date,
    reason: required,
  })
  .refine((mark) => (mark.companyId === null) !== (mark.contactId === null));

const leadFields = z.strictObject({
  buyingSignal: optional,
  signalSource: optional,
  observedOn: date.nullable(),
  criteria: optional,
  confidence: z.enum(["low", "medium", "high"]).nullable(),
  fit: optional,
});
export type LeadFields = z.output<typeof leadFields>;

export const leadAddSchema = z.strictObject({
  id,
  companyId: id,
  contactId: id.nullable(),
  opportunityId: id,
  fields: leadFields,
});
export const leadEditSchema = z.strictObject({
  expectedRevision: revision,
  fields: leadFields,
});
export const leadContactSchema = z.strictObject({ contactId: id });
export const leadMoveSchema = z.strictObject({
  to: z.enum(LEAD_STAGES),
  expectedMove: z.number().int().min(0),
  note: optional,
});

const draftFields = z.strictObject({
  channel: z.enum(CHANNELS),
  subject: line(200),
  body: required,
});
export const draftAddSchema = z.strictObject({
  id,
  /** The version of the lead the owner saw while writing. */
  leadRevision: revision,
  fields: draftFields,
});
export const draftEditSchema = z.strictObject({
  id,
  expectedVersion: revision,
  leadRevision: revision,
  fields: draftFields,
});
/** Names exactly what the owner saw and approves. */
export const approveSchema = z.strictObject({
  draftId: id,
  version: revision,
  channel: z.enum(CHANNELS),
  recipient: z.string().min(1).max(1000),
});

export const interactionSchema = z
  .strictObject({
    id,
    type: z.enum(INTERACTION_TYPES),
    occurredOn: date,
    note: optional,
    /** For `sent`: the approved draft version that was sent. */
    draftId: id.nullable(),
    draftVersion: revision.nullable(),
    /** The lead's contact the owner saw; an opt-out marks it, or the company. */
    contactId: id.nullable(),
  })
  .refine(
    (sent) =>
      (sent.type === "sent") === (sent.draftId !== null) &&
      (sent.type === "sent") === (sent.draftVersion !== null),
  );

export const correctionSchema = z.strictObject({
  interactionId: id,
  /** Number of the last correction the owner saw, or 0. */
  expectedSeq: z.number().int().min(0),
  /** The lead's contact the owner saw, as for a new record. */
  contactId: id.nullable(),
  /** Null when it did not happen. */
  happened: z
    .strictObject({
      type: z.enum(INTERACTION_TYPES),
      occurredOn: date,
      note: optional,
    })
    .nullable(),
  reason: required,
});
