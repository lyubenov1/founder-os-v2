/* Pure rules of leads and outreach: identifiers, stages, recipients, counts. */

/** The host and address someone typed, or null when it is not a public one. */
function webAddress(typed: string) {
  const text = typed.normalize("NFC");
  const url = URL.parse(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  if (!url || /\s/.test(text) || url.username || url.password || url.port) {
    return null;
  }
  const host = url.hostname.replace(/\.$/, "");
  // The last label starts with a letter, so an IP address is refused.
  return /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(host) ? { url, host } : null;
}

/** Without a leading `www.`, unless that would leave no domain. */
const withoutWww = (host: string) => host.replace(/^(www\.)+(?=[^.]+\.)/, "");

/** `https://www.Example.com/about` is `example.com`. */
export function normalizeDomain(typed: string) {
  const found = webAddress(typed);
  return found && withoutWww(found.host);
}

/** Parts of a query that name where a link was copied, not the page. */
const TRACKING =
  /^(utm_.*|fbclid|gclid|igsh|igshid|lipi|mibextid|miniProfileUrn|si|trackingId|trk|ref|originalSubdomain|hl|lang|locale)$/;

/**
 * A profile page without what differs between copies of its link. The rest of
 * a query stays, because some sites name the page there.
 */
export function normalizeProfile(typed: string) {
  const found = webAddress(typed);
  if (!found) return null;
  const path = found.url.pathname.replace(/\/+$/, "");
  if (!path) return null;
  const query = new URLSearchParams(
    [...found.url.searchParams].filter(([name]) => !TRACKING.test(name)),
  );
  query.sort();
  const page = query.size > 0 ? `?${query}` : "";
  return `${withoutWww(found.host)}${path}${page}`;
}

export function normalizeEmail(typed: string) {
  const parts = /^([\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+)@([^\s@/?#:]+)$/u.exec(
    typed.normalize("NFC"),
  );
  const host = parts && webAddress(parts[2]!)?.host;
  return host ? `${parts[1]!.toLowerCase()}@${host}` : null;
}

export const LEAD_STAGES = [
  "new",
  "qualified",
  "draft_ready",
  "contacted",
  "replied",
  "converted",
  "closed",
] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];

/**
 * One step forward, or closed. A draft that is not good enough goes back, and
 * a closed lead can be opened again. The database allows the same moves.
 */
export const LEAD_TARGETS: Record<LeadStage, readonly LeadStage[]> = {
  new: ["qualified", "closed"],
  qualified: ["draft_ready", "closed"],
  draft_ready: ["contacted", "qualified", "closed"],
  contacted: ["replied", "closed"],
  replied: ["converted", "closed"],
  converted: [],
  closed: ["qualified"],
};

/** A finished lead gets no new approval and no new message. */
export const isFinished = (stage: LeadStage) =>
  stage === "converted" || stage === "closed";

export const CHANNELS = ["email", "profile", "web_form"] as const;
export type Channel = (typeof CHANNELS)[number];

/** The address a channel reaches, from the records; null when not known. */
export function recipientOf(
  channel: Channel,
  company: { domain: string | null; profile: string | null },
  contact: { email: string | null; profile: string | null } | null,
) {
  if (channel === "web_form") return company.domain;
  if (channel === "email") return contact?.email ?? null;
  return (contact ?? company).profile;
}

export const INTERACTION_TYPES = [
  "sent",
  "reply",
  "positive_reply",
  "meeting",
  "conversion",
  "opt_out",
] as const;
export type InteractionType = (typeof INTERACTION_TYPES)[number];

type Dated = { type: InteractionType; occurredOn: string };

/**
 * How many leads were contacted and what followed. A lead counts once, however
 * often it replied. What followed counts only from the day of the first
 * message, so each number is a part of the contacted leads.
 */
export function countLeads(leads: readonly (readonly Dated[])[]) {
  const contacted = leads.flatMap((interactions) => {
    const sent = interactions
      .filter((item) => item.type === "sent")
      .map((item) => item.occurredOn)
      .sort();
    return sent[0]
      ? [interactions.filter((item) => item.occurredOn >= sent[0]!)]
      : [];
  });
  const having = (...types: InteractionType[]) =>
    contacted.filter((items) => items.some((item) => types.includes(item.type)))
      .length;
  const days = contacted.flat().map((item) => item.occurredOn);
  days.sort();
  return {
    leads: leads.length,
    contacted: contacted.length,
    replied: having("reply", "positive_reply"),
    positive: having("positive_reply"),
    meetings: having("meeting"),
    converted: having("conversion"),
    optedOut: having("opt_out"),
    /** The days of the first and the last interaction counted. */
    from: days[0] ?? null,
    to: days.at(-1) ?? null,
  };
}
