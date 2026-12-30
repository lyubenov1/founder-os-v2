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

/**
 * Whether two names may be the same person's: without regard to case, accents,
 * punctuation between the parts and their order.
 */
export function sameName(one: string, other: string) {
  const [a, b] = [one, other].map((name) =>
    name
      .replace(/['’‘ʼ`´]/g, "")
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .sort()
      .join(" "),
  );
  return a === b;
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
 * One step forward, or closed. A draft that is not good enough goes back, a
 * lead who wrote needs no new draft, and a closed lead can be opened again.
 * A converted lead closes only when its conversion was corrected. The database
 * allows the same moves.
 */
export const LEAD_TARGETS: Record<LeadStage, readonly LeadStage[]> = {
  new: ["qualified", "closed"],
  qualified: ["draft_ready", "replied", "closed"],
  draft_ready: ["contacted", "qualified", "closed"],
  contacted: ["replied", "closed"],
  replied: ["converted", "closed"],
  converted: ["closed"],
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
  /** They wrote first, without a message of the owner. */
  "inquiry",
  "reply",
  "positive_reply",
  "meeting",
  "conversion",
  "opt_out",
] as const;
export type InteractionType = (typeof INTERACTION_TYPES)[number];

type Dated = { type: InteractionType; occurredOn: string };

/**
 * How many leads were contacted or wrote first, and what followed. A lead
 * counts once, however often it replied, and in one of the two groups: by what
 * came first, and as having written first on the same day. What followed counts
 * only from that day, so each number is a part of its group.
 */
export function countLeads(leads: readonly (readonly Dated[])[]) {
  const contacted: (readonly Dated[])[] = [];
  const inbound: (readonly Dated[])[] = [];
  for (const interactions of leads) {
    const first = (type: InteractionType) =>
      interactions
        .filter((item) => item.type === type)
        .map((item) => item.occurredOn)
        .sort()[0];
    const [sent, inquiry] = [first("sent"), first("inquiry")];
    const start = [sent, inquiry].filter((day) => day !== undefined).sort()[0];
    if (start === undefined) continue;
    (inquiry === start ? inbound : contacted).push(
      interactions.filter((item) => item.occurredOn >= start),
    );
  }
  const having = (
    group: readonly (readonly Dated[])[],
    ...types: InteractionType[]
  ) =>
    group.filter((items) => items.some((item) => types.includes(item.type)))
      .length;
  const days = [...contacted, ...inbound]
    .flat()
    .map((item) => item.occurredOn)
    .sort();
  return {
    leads: leads.length,
    contacted: contacted.length,
    replied: having(contacted, "reply", "positive_reply"),
    positive: having(contacted, "positive_reply"),
    meetings: having(contacted, "meeting"),
    converted: having(contacted, "conversion"),
    optedOut: having(contacted, "opt_out"),
    inbound: inbound.length,
    inboundConverted: having(inbound, "conversion"),
    /** The days of the first and the last interaction counted. */
    from: days[0] ?? null,
    to: days.at(-1) ?? null,
  };
}
