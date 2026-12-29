import type { GrowthLead, GrowthOverview, LeadFields } from "@founderos/agents";

/*
 * Browser side of the leads and outreach API. Types only from the server
 * package, so none of its code reaches the browser.
 */

export type { GrowthLead, GrowthOverview, LeadFields };

export type Company = GrowthOverview["companies"][number];
export type Contact = GrowthOverview["contacts"][number];
export type Subject = GrowthOverview["subjects"][number];
export type LeadStage = GrowthLead["stage"];
export type Draft = GrowthLead["drafts"][number];
export type InteractionType = GrowthLead["interactions"][number]["type"];

export const LEAD_STAGE_LABELS: Record<LeadStage, string> = {
  new: "New",
  qualified: "Qualified",
  draft_ready: "Draft ready",
  contacted: "Contacted",
  replied: "Replied",
  converted: "Converted",
  closed: "Closed",
};

export const CHANNEL_LABELS: Record<Draft["channel"], string> = {
  email: "Email",
  profile: "Message on the profile page",
  web_form: "Form on the company’s website",
};

export const INTERACTION_LABELS: Record<InteractionType, string> = {
  sent: "Message sent",
  reply: "Reply",
  positive_reply: "Positive reply",
  meeting: "Meeting",
  conversion: "Conversion",
  opt_out: "Opt-out",
};

export const CONFIDENCE_LABELS = {
  low: "Low",
  medium: "Medium",
  high: "High",
} as const;

export const LEAD_LABELS: Record<keyof LeadFields, string> = {
  buyingSignal: "Buying signal",
  signalSource: "Source of the signal",
  observedOn: "Observed on",
  criteria: "Criteria it meets",
  confidence: "Confidence",
  fit: "Why it fits",
};

/** The fields as text; an unknown one is empty. */
export const leadTexts = (fields: LeadFields): Record<string, string> => ({
  ...fields,
  observedOn: fields.observedOn ?? "",
  confidence: fields.confidence ? CONFIDENCE_LABELS[fields.confidence] : "",
});

export const leadName = (
  company: { name: string },
  contact: { name: string } | null | undefined,
) => (contact ? `${contact.name}, ${company.name}` : company.name);

/** Where the list page shows a company or a contact. */
export const recordAddress = (query: string, id: string) =>
  `/growth${query}${query ? "&" : "?"}tab=companies#record-${id}`;

/** A part of a total. Without a total there is no share, and no 0%. */
export const shareText = (part: number, total: number) =>
  total === 0
    ? "N/A"
    : `${part} of ${total} (${Math.round((100 * part) / total)}%)`;

/** Which mark stops contact with a lead: the contact's or the company's. */
export function markOn(
  company: Pick<Company, "doNotContact">,
  contact: Pick<Contact, "doNotContact"> | null | undefined,
) {
  return contact?.doNotContact.marked
    ? "contact"
    : company.doNotContact.marked
      ? "company"
      : null;
}

const STOPPED = {
  contact: "The contact is marked do-not-contact.",
  company: "The company is marked do-not-contact, which covers its contacts.",
};

/** Why the lead gets nothing outgoing, or empty. */
export function outgoingStopped(
  lead: Pick<GrowthLead, "company" | "contact" | "stage">,
) {
  const mark = markOn(lead.company, lead.contact);
  if (mark) return STOPPED[mark];
  return lead.stage === "closed" || lead.stage === "converted"
    ? `The lead is ${LEAD_STAGE_LABELS[lead.stage].toLowerCase()}.`
    : "";
}

/** Why the current version of a draft cannot be approved, or empty. */
export function approvalStopped(
  lead: Pick<GrowthLead, "company" | "contact" | "stage">,
  draft: Pick<Draft, "recipient" | "versions">,
) {
  const stopped = outgoingStopped(lead);
  if (stopped) return stopped;
  if (draft.recipient === null) {
    return "No address is recorded for this channel. Add it to the company or contact, or choose another channel.";
  }
  const approval = draft.versions.at(-1)?.approval;
  return approval
    ? `This version was approved for ${approval.recipient}, which is no longer the recipient. Save a new version to approve it.`
    : "";
}
