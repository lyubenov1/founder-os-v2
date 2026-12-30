import { quotedJson } from "@founderos/agents";
import type { SearchAction, SearchResult } from "./web-search.js";

/*
 * The pure rules of a research run: what may leave in a search plan, how
 * findings are handed on, and which addresses may become links.
 */

export const MAX_QUESTIONS = 8;
const MAX_TOPIC_CHARS = 300;
const MAX_QUESTION_CHARS = 200;
/** This many words in a row from a private document count as quoting it. */
const QUOTED_WORDS = 8;

export type SearchPlan = { topic: string; questions: string[] };

const words = (text: string) =>
  text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Addresses, long numbers and key-like strings never belong in a search. */
const personal =
  /[^\s@]+@[^\s@]+\.[^\s@]+|(?:\d[\s().-]?){9,}|\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}\b/i;

/**
 * Reads the plan a model wrote. Parts that hold a secret, contact details or
 * a passage or exact figure of a private document are dropped, not repaired.
 * This narrows what can leave; it cannot recognize a private fact in new words.
 */
export function readSearchPlan(
  reply: string,
  privateTexts: readonly string[],
  redact: (text: string) => string,
): { plan: SearchPlan | null; dropped: number } {
  const from = reply.indexOf("{");
  const to = reply.lastIndexOf("}");
  let value: unknown;
  try {
    value = JSON.parse(reply.slice(from, to + 1));
  } catch {
    return { plan: null, dropped: 0 };
  }
  const { topic, questions } = (value ?? {}) as Record<string, unknown>;
  if (typeof topic !== "string" || !Array.isArray(questions))
    return { plan: null, dropped: 0 };

  const passages = new Set<string>();
  const figures = new Set<string>();
  for (const text of privateTexts) {
    const all = words(text);
    for (let i = 0; i + QUOTED_WORDS <= all.length; i++)
      passages.add(all.slice(i, i + QUOTED_WORDS).join(" "));
    for (const figure of text.match(/\d[\d.,' ]*\d/g) ?? []) {
      const digits = figure.replace(/\D/g, "");
      // Years are too common to say anything.
      if (digits.length >= 4 && !/^(19|20)\d\d$/.test(digits))
        figures.add(digits);
    }
  }
  const allowed = (text: string, max: number) => {
    const all = words(text);
    return (
      all.length > 0 &&
      text.length <= max &&
      redact(text) === text &&
      !personal.test(text) &&
      !all.some((_, i) =>
        passages.has(all.slice(i, i + QUOTED_WORDS).join(" ")),
      ) &&
      !(text.match(/\d[\d.,' ]*\d/g) ?? []).some((figure) =>
        figures.has(figure.replace(/\D/g, "")),
      )
    );
  };
  const given = questions
    .slice(0, MAX_QUESTIONS)
    .map((one) => (typeof one === "string" ? one.trim() : ""));
  const kept = given.filter((one) => allowed(one, MAX_QUESTION_CHARS));
  const dropped = given.length - kept.length;
  return allowed(topic.trim(), MAX_TOPIC_CHARS) && kept.length > 0
    ? { plan: { topic: topic.trim(), questions: kept }, dropped }
    : { plan: null, dropped };
}

/** The address without the tag the search service adds and without a fragment. */
export function plainAddress(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if (url.searchParams.get("utm_source") === "openai")
    url.searchParams.delete("utm_source");
  url.hash = "";
  return url.href;
}

export type Source = { number: number; url: string; title: string };

/** The addresses the search service returned, numbered as they are first cited. */
export function createSources() {
  const returned = new Set<string>();
  const cited = new Map<string, Source>();
  return {
    addAction(action: SearchAction) {
      if (action.type !== "search") return;
      for (const source of action.sources) {
        const url = plainAddress(source);
        if (url) returned.add(url);
      }
    },
    /** The text with each citation of the service as a number. */
    number({ text, citations }: Pick<SearchResult, "text" | "citations">) {
      let result = text;
      let before = text.length;
      const ordered = [...citations].sort((a, b) => a.start - b.start);
      const numbers = ordered.map((citation) => {
        const url = plainAddress(citation.url);
        if (!url) return null;
        // The service itself attached this address to the text.
        returned.add(url);
        const known = cited.get(url);
        if (known) return known.number;
        const number = cited.size + 1;
        cited.set(url, { number, url, title: citation.title.slice(0, 300) });
        return number;
      });
      for (let i = ordered.length - 1; i >= 0; i--) {
        const { start, end } = ordered[i]!;
        const number = numbers[i];
        if (number === null || start > end || end > before) continue;
        result = `${result.slice(0, start)}[${number}]${result.slice(end)}`;
        before = start;
      }
      return result;
    },
    has: (address: string) => {
      const url = plainAddress(address);
      return url !== null && returned.has(url);
    },
    get: (number: number) =>
      [...cited.values()].find((source) => source.number === number),
    list: () => [...cited.values()],
  };
}
export type Sources = ReturnType<typeof createSources>;

const linkLike =
  /!?\[([^\]\n]*)\]\(\s*<?([^\s)>]+)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)|^ {0,3}\[[^\]\n]+\]:.*$|<?\b((?:https?:\/\/|mailto:|www\.)[^\s<>`"')\]]+)>?|\[(\d{1,3})\]/gim;

/**
 * The text with a link only where the search service returned the address. A
 * number becomes the link of its source; any other address is plain text.
 */
export function linkSources(text: string, sources: Sources) {
  const plain = (address: string) => `\`${address.replaceAll("`", "")}\``;
  return text.replace(
    linkLike,
    (
      whole: string,
      label: string | undefined,
      target: string | undefined,
      bare: string | undefined,
      number: string | undefined,
    ) => {
      if (target !== undefined)
        return sources.has(target)
          ? `[${label}](<${plainAddress(target)}>)`
          : `${label} (${plain(target)})`;
      if (bare !== undefined) {
        const address = bare.replace(/[.,;:!?*_]+$/, "");
        const rest = bare.slice(address.length);
        return sources.has(address)
          ? `<${plainAddress(address)}>${rest}`
          : `${plain(address)}${rest}`;
      }
      if (number !== undefined) {
        const source = sources.get(Number(number));
        return source ? `[\\[${number}\\]](<${source.url}>)` : whole;
      }
      // A link definition, which would turn other text into links.
      return plain(whole.trim());
    },
  );
}

/** The list the app writes itself; with a text, only of the sources it names. */
export function sourceList(sources: Sources, text?: string) {
  const named = text && new Set(text.match(/\[\d{1,3}\]/g));
  const title = (text: string) => text.replace(/[\\`*_[\]<>\n\r]/g, " ").trim();
  return sources
    .list()
    .filter(({ number }) => !named || named.has(`[${number}]`))
    .map(
      ({ number, url, title: name }) =>
        `${number}. [${title(name) || "Untitled"}](<${url}>)`,
    )
    .join("\n");
}

/**
 * The findings within `max` characters. When they do not fit, each keeps an
 * equal share, so a later one is never lost to an earlier one.
 */
export function fitFindings(findings: readonly string[], max: number) {
  let left = max;
  const kept = new Map<number, string>();
  const shortFirst = findings
    .map((text, index) => ({ text, index }))
    .sort((a, b) => a.text.length - b.text.length);
  shortFirst.forEach(({ text, index }, done) => {
    const part = text.slice(0, Math.floor(left / (findings.length - done)));
    left -= part.length;
    kept.set(index, part);
  });
  return {
    findings: findings.map((_, index) => kept.get(index)!),
    cut: findings.some((text, index) => kept.get(index)!.length < text.length),
  };
}

/** Findings as quoted data, so their text cannot open a section of its own. */
export function quoteFindings(findings: readonly string[], sources: Sources) {
  return [
    ...findings.map((text) => quotedJson({ findings: text })),
    quotedJson({ sources: sources.list() }),
  ].join("\n");
}
