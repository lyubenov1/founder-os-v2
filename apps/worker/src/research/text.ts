import { quotedJson } from "@founderos/agents";
import type { SearchAction, SearchResult } from "./web-search.js";

/*
 * The pure rules of a research run: what may leave in a search plan, how
 * findings are handed on, and which addresses may become links.
 */

export const MAX_QUESTIONS = 8;
const MAX_TOPIC_CHARS = 300;
const MAX_QUESTION_CHARS = 200;
/** This many words in a row count as quoting a document, or a message. */
const DOCUMENT_WORDS = 8;
/** More, because a neutral description of the idea shares words with it. */
const MESSAGE_WORDS = 12;
/** From here on a text that is shorter still counts as quoted whole. */
const WHOLE_TEXT_WORDS = 2;
/** Titles often just name the subject, which a search must be able to say. */
const WHOLE_TITLE_WORDS = 4;

/** What the plan was written from, and must not quote. */
export type OwnTexts = {
  /** The message that asks for the research. */
  request: string;
  earlierMessages: readonly string[];
  titles: readonly string[];
  documents: readonly string[];
};

export type SearchPlan = { topic: string; questions: string[] };

/** The words of a text; in a script without spaces, each character is one. */
const words = (text: string) =>
  text
    .toLowerCase()
    .match(
      /(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}])[\p{L}\p{N}])+|\p{L}/gu,
    ) ?? [];

/**
 * The numbers of a text that say something: three digits or more, no year.
 * "48 500" can be one number or two, so it counts as both.
 */
const figuresOf = (text: string) =>
  (text.match(/\d(?:\d|[.,' \u00A0\u202F](?=\d))*/g) ?? [])
    .flatMap((run) => [run.replace(/\D/g, ""), ...run.split(/\D/)])
    .filter((digits) => digits.length >= 3 && !/^(19|20)\d\d$/.test(digits));

/** The first `max` characters, never with half a character at the end. */
export function cutAt(text: string, max: number) {
  const half = /[\uD800-\uDBFF]/.test(text[max - 1] ?? "");
  return text.slice(0, half && max > 1 && text.length > max ? max - 1 : max);
}

/** Addresses, long numbers and key-like strings never belong in a search. */
const localPath =
  /(?:^|[\s("'`=:,[])(?:~|\.{1,2}|[A-Za-z]:)?[\\/]+[^\s\\/]|[^\s\\/][\\/][^\s\\/]*\.[a-z]|[^\s\\/][\\/][^\s\\/]+[\\/]/iu;
const personal =
  /[^\s@]+@[^\s@]+\.[^\s@]+|(?:\d[\s().-]?){9,}|\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}\b/i;

/**
 * Reads the plan a model wrote. Parts that hold a secret, contact details, a
 * local path, or a passage or exact figure of the owner's documents or
 * messages are dropped, not repaired. This narrows what can leave; it cannot
 * recognize a private fact in new words.
 */
export function readSearchPlan(
  reply: string,
  own: OwnTexts,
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
  /** Its passages of `length` words; a shorter text whole, from `whole` words. */
  const add = (text: string, length: number, whole: number) => {
    const all = words(text);
    const size = Math.min(length, all.length);
    if (size >= whole)
      for (let i = 0; i + size <= all.length; i++)
        passages.add(all.slice(i, i + size).join(" "));
    for (const figure of figuresOf(text)) figures.add(figure);
  };
  for (const text of own.documents) add(text, DOCUMENT_WORDS, WHOLE_TEXT_WORDS);
  for (const text of own.titles) add(text, DOCUMENT_WORDS, WHOLE_TITLE_WORDS);
  for (const text of own.earlierMessages)
    add(text, MESSAGE_WORDS, WHOLE_TEXT_WORDS);
  // A short request is the subject itself, so only its passages count.
  add(own.request, MESSAGE_WORDS, MESSAGE_WORDS);
  const quotes = (text: string) => {
    const all = words(text);
    for (let size = WHOLE_TEXT_WORDS; size <= MESSAGE_WORDS; size++)
      for (let i = 0; i + size <= all.length; i++)
        if (passages.has(all.slice(i, i + size).join(" "))) return true;
    return false;
  };
  const allowed = (text: string, max: number) =>
    words(text).length > 0 &&
    text.length <= max &&
    !localPath.test(text) &&
    !personal.test(text) &&
    !quotes(text) &&
    !figuresOf(text).some((figure) => figures.has(figure));
  const given = questions
    .slice(0, MAX_QUESTIONS)
    .map((one) => (typeof one === "string" ? one.trim() : ""));
  const kept = given.filter((one) => allowed(one, MAX_QUESTION_CHARS));
  const subject = allowed(topic.trim(), MAX_TOPIC_CHARS) ? topic.trim() : "";
  const dropped = given.length - kept.length + (subject ? 0 : 1);
  // Without its topic a plan still says what to look for.
  return kept.length > 0
    ? { plan: { topic: subject, questions: kept }, dropped }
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
        cited.set(url, { number, url, title: cutAt(citation.title, 300) });
        return number;
      });
      for (let i = ordered.length - 1; i >= 0; i--) {
        const { start, end } = ordered[i]!;
        const number = numbers[i];
        if (number === null || start > end || end > before) continue;
        // An offset inside a character would leave half of it behind.
        if (
          /[\uD800-\uDBFF]/.test(text.charAt(start - 1) + text.charAt(end - 1))
        )
          continue;
        result = `${result.slice(0, start)}[${number}]${result.slice(end)}`;
        before = start;
      }
      return result;
    },
    /**
     * An assessment that the app wrote in an earlier run, with its sources
     * under numbers of this run, so what still holds keeps its source. When
     * the owner has changed the text, nothing in it counts as returned by a
     * search, and it comes without its source numbers.
     */
    recall(text: string, unchanged: boolean) {
      const heading = "\n## Sources\n";
      const at = text.lastIndexOf(heading);
      const body = at < 0 ? text : text.slice(0, at);
      const list = at < 0 ? "" : text.slice(at + heading.length);
      const titles = new Map(
        [...list.matchAll(builtLink)].map(([, label, address]) => [
          plainAddress(written(address!)),
          written(label!),
        ]),
      );
      return body.replace(
        builtLink,
        (_link, label: string, address: string) => {
          const url = unchanged ? plainAddress(written(address)) : null;
          const isNumber = /^\[\d{1,3}\]$/.test(written(label));
          if (!url) return isNumber ? "" : written(label);
          returned.add(url);
          let known = cited.get(url);
          if (!known) {
            known = {
              number: cited.size + 1,
              url,
              title: cutAt(titles.get(url) ?? "", 300),
            };
            cited.set(url, known);
          }
          return isNumber
            ? `[${known.number}]`
            : `${written(label)} [${known.number}]`;
        },
      );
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

/** Text that Markdown shows as it is, also as the address of a link. */
const literal = (text: string) =>
  text.replace(
    /[&[\]<>*_`\\]/g,
    (character) => `&#${character.codePointAt(0)!};`,
  );
const linkTo = (label: string, url: string) => `[${label}](<${literal(url)}>)`;

/** A link as `linkTo` writes it, and the text its entities stand for. */
const builtLink = /\[([^[\]\n]{1,2000})\]\(<([^<>\s]{1,4000})>\)/g;
const written = (text: string) =>
  text.replace(/&#(\d{1,6});/g, (_entity, code) =>
    String.fromCodePoint(Math.min(Number(code), 0x10ffff)),
  );

/** What may become a link: a link, a plain address, or the number of a source. */
const linkLike =
  /\[([^[\]\n]*)\]\(<?(https?:\/\/[^\s()<>]+)>?\)|<?(https?:\/\/[^\s<>`"'()[\]]+)>?|\[(\d{1,3})\](?!\()/gi;

/** Where the run of these characters at the end of the text begins. */
function trailing(text: string, marks: string) {
  let at = text.length;
  while (at > 0 && marks.includes(text[at - 1]!)) at -= 1;
  return at;
}

/**
 * The text with a link only where the search service returned the address. A
 * number becomes the link of its source. Everywhere else the characters that
 * can start a link are written as entities, which Markdown shows and never
 * acts on, so no other way of writing a link has to be recognized.
 */
export function linkSources(text: string, sources: Sources) {
  const inert = (part: string) =>
    part.replace(/[[\]<]/g, (character) => `&#${character.codePointAt(0)!};`);
  const written: string[] = [];
  // Marks at the end so far. Before a link they would make an image of it or
  // undo it, so they are held back until it is known what follows.
  let marks = "";
  const write = (part: string) => {
    const all = marks + part;
    const at = trailing(all, "!\\");
    written.push(all.slice(0, at));
    marks = all.slice(at);
  };
  let end = 0;
  for (const match of text.matchAll(linkLike)) {
    const [whole, label, target, bare, number] = match;
    write(inert(text.slice(end, match.index)));
    end = match.index + whole.length;
    let link: string | null = null;
    let rest = "";
    if (target !== undefined && sources.has(target)) {
      link = linkTo(literal(label!), plainAddress(target)!);
    } else if (bare !== undefined) {
      // Punctuation after an address, unless the address itself ends so.
      const address = sources.has(bare)
        ? bare
        : bare.slice(0, trailing(bare, ".,;:!?*_"));
      rest = bare.slice(address.length);
      if (sources.has(address))
        link = linkTo(literal(address), plainAddress(address)!);
    } else if (number !== undefined) {
      const source = sources.get(Number(number));
      if (source) link = linkTo(`&#91;${number}&#93;`, source.url);
    }
    if (link === null) {
      write(inert(whole));
      continue;
    }
    written.push(
      marks.replaceAll("!", "&#33;").replaceAll("\\", "&#92;"),
      link,
    );
    marks = "";
    write(inert(rest));
  }
  write(inert(text.slice(end)));
  return written.join("") + marks;
}

/** Text in parts that each fit one stored message, cut at a line where possible. */
export function messageParts(text: string, max = 60_000) {
  const parts: string[] = [];
  let left = text;
  while (left.length > max) {
    const line = left.lastIndexOf("\n", max);
    const at = line > max / 2 ? line : cutAt(left, max).length;
    parts.push(left.slice(0, at));
    left = left.slice(at);
  }
  return [...parts, left];
}

/** Items joined into as few texts of at most `max` characters as they need. */
export function joinWithin(items: readonly string[], max: number) {
  const lines: string[] = [];
  for (const item of items)
    for (let left = item; left.length > 0;) {
      const piece = cutAt(left, max);
      left = left.slice(piece.length);
      const last = lines.at(-1);
      if (last !== undefined && last.length + piece.length + 3 <= max)
        lines[lines.length - 1] = `${last} | ${piece}`;
      else lines.push(piece);
    }
  return lines;
}

/** The list the app writes itself; with a text, only of the sources it names. */
export function sourceList(sources: Sources, text?: string) {
  const named = text && new Set(text.match(/\[\d{1,3}\]/g));
  const title = (text: string) =>
    text.replace(/[\\`*_[\]<>&\n\r]/g, " ").trim();
  return sources
    .list()
    .filter(({ number }) => !named || named.has(`[${number}]`))
    .map(
      ({ number, url, title: name }) =>
        `${number}. ${linkTo(title(name) || "Untitled", url)}`,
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
    const part = cutAt(text, Math.floor(left / (findings.length - done)));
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
