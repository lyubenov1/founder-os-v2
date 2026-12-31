import { createHash } from "node:crypto";
import { frontMatterBlock } from "@founderos/knowledge";
import { markdownBlock } from "./signal-export.js";

/*
 * How a reviewed change turns a document's text into the next one. Pure, so
 * what the owner is shown is exactly what gets written.
 */

export type ChangeMode = "create" | "append" | "replace";

export const UNVERIFIED_LABEL = "> May contain a model's words, unverified.";

export const OUTSIDE_LABEL = "> From outside, not verified by FounderOS.";
/** As documents written before web research have it. */
const EARLIER_OUTSIDE_LABEL =
  "> From a captured signal, not verified by FounderOS.";

export const RESEARCH_LABEL =
  "> Written by the app after web research. Its sources are not verified by FounderOS.";

const LABELS = [
  UNVERIFIED_LABEL,
  OUTSIDE_LABEL,
  EARLIER_OUTSIDE_LABEL,
  RESEARCH_LABEL,
];

/** A browser sends LF only; match and write with the text's own endings. */
export function matchEndings(content: string, text: string) {
  if (content.includes(text)) return text;
  const crlf = text.replace(/\r?\n/g, "\r\n");
  return content.includes(crlf) ? crlf : text;
}

export const textHash = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** 0, 1 or, for any more, 2 places where a passage starts in a text. They may overlap. */
export function countPassage(content: string, passage: string) {
  if (passage === "") return 0;
  let count = 0;
  for (
    let at = content.indexOf(passage);
    at !== -1 && count < 2;
    at = content.indexOf(passage, at + 1)
  )
    count += 1;
  return count;
}

const LINE_END = /\r\n?|\n/;
/** An opening fence; one of backticks has none after it. */
const OPENING = /^(`{3,})[^`]*$|^(~{3,})/;
const BREAK = /^([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const ITEM = /^(?:([-+*])|(\d{1,9})[.)])([ \t]+|$)/;

/** The second line of a table. */
const DELIMITERS = /^[-:|][-:| \t]*$/;

/** The columns of white space at the start of a text that starts at `from`. */
function columns(text: string, from = 0) {
  let at = from;
  for (const char of text) {
    if (char === "\t") at += 4 - (at % 4);
    else if (char === " ") at += 1;
    else break;
  }
  return at - from;
}

/** More readings of one line than any real document has. */
const MAX_READINGS = 16;

/**
 * The code fence that may be open before each line, and after the last one,
 * by the line rules of CommonMark; "" for certainly none. A fence in a list or
 * a quote ends with it, so only one outside them counts. Where it is unclear
 * whether a line belongs to a list, both readings are followed. A fence is
 * its character and length. Null when there are too many readings to follow.
 */
function openFences(text: string) {
  const open = [""];
  type Reading = { fence: string; item: number };
  let readings: Reading[] = [{ fence: "", item: 0 }];
  let afterBlank = true;
  const lines = text.split(LINE_END);
  for (const [index, line] of lines.entries()) {
    const rest = line.replace(/^[ \t]+/, "");
    const indent = columns(line);
    const next = new Map<string, Reading>();
    const add = (fence: string, item: number) =>
      next.set(`${fence} ${item}`, { fence, item });
    for (const { fence, item } of readings) {
      if (fence) {
        const run = rest.search(fence[0] === "`" ? /[^`]|$/ : /[^~]|$/);
        const length = Number(fence.slice(1));
        const closes =
          indent < 4 && run >= length && /^[ \t]*$/.test(rest.slice(run));
        add(closes ? "" : fence, 0);
        continue;
      }
      // Blank lines and lines indented far enough stay in the list item.
      if (!rest || (item > 0 && indent >= item)) {
        add("", item);
        continue;
      }
      const opening = indent < 4 ? OPENING.exec(rest) : null;
      if (opening) {
        const run = (opening[1] ?? opening[2])!;
        add(`${run[0]}${run.length}`, 0);
        // The renderer may read it as the head of a table instead.
        if (
          rest.includes("|") &&
          DELIMITERS.test(lines[index + 1]?.trim() ?? "")
        )
          add("", 0);
        continue;
      }
      const marker = indent < 4 && !BREAK.test(rest) ? ITEM.exec(rest) : null;
      if (marker) {
        const width = marker[0].length - marker[3]!.length;
        const gap = columns(marker[3]!, indent + width);
        const empty = marker[0].length === rest.length;
        add("", indent + width + (empty || gap > 4 ? 1 : gap));
        // These do not always start a list.
        if (empty || (!afterBlank && marker[2] && Number(marker[2]) !== 1))
          add("", item);
        if (empty) add("", 0);
        continue;
      }
      add("", 0);
      // The line may continue a paragraph of the item.
      if (item > 0 && !afterBlank) add("", item);
    }
    if (next.size > MAX_READINGS) return null;
    readings = [...next.values()];
    afterBlank = !rest;
    open.push([...new Set(readings.map(({ fence }) => fence))].sort().join());
  }
  return open;
}

/** Whether new unindented text after this one may land in a code fence. */
export const insideFence = (text: string) => openFences(text)?.at(-1) !== "";

const lineCount = (text: string) => text.split(LINE_END).length;
const startsLine = (text: string) => /^$|[\r\n]$/.test(text);

/**
 * The rule for every change that brings a label, or is made to a document
 * that has one. Seen as the Documents page shows it, the front matter first
 * and the rest as Markdown: a label is visible text, captured text stays in
 * its fence, and all that stands outside the replaced passage keeps its
 * meaning. So the front matter ends where it did, no new label lands in an
 * open fence, each later line is as much inside a fence as before, and no
 * label becomes part of another line.
 */
function keepsMeaning(
  before: string,
  next: string,
  { head, tail, labelled }: { head: string; tail: string; labelled: boolean },
) {
  const front = frontMatterBlock(before);
  const nextFront = frontMatterBlock(next);
  // The owner may edit the front matter itself.
  if (!labelled && before.slice(front.length) === next.slice(nextFront.length))
    return true;
  if (
    head.length < front.length ||
    front.trimEnd() !== nextFront.trimEnd() ||
    (labelled && insideFence(head.slice(front.length)))
  )
    return false;
  const [first = ""] = tail.split(LINE_END);
  const last = head.split(LINE_END).at(-1)!;
  // A label is a quote line, so it also joins a quote directly before it.
  const joins = (text: string) =>
    !startsLine(text) || /^ {0,3}>/.test(text.split(LINE_END).at(-2) ?? "");
  const joined = (text: string) =>
    (LABELS.includes(first) &&
      joins(text.slice(0, text.length - tail.length))) ||
    (LABELS.includes(last) && !/^$|^[\r\n]/.test(text.slice(head.length)));
  if (joined(next) && !joined(before)) return false;
  if (!tail.trim()) return true;
  const later = (text: string, from: number) =>
    openFences(text.slice(from))
      ?.slice(-lineCount(tail) - (first.trim() ? 1 : 0), -1)
      .join("\n");
  const kept = later(before, front.length);
  return kept !== undefined && kept === later(next, nextFront.length);
}

export type Change = {
  mode: ChangeMode;
  text: string;
  title: string;
  passage: string | null;
  /** Model text is marked in the document it is written to. */
  unverified: boolean;
  /** So is text resting on unsupported claims of an outside source. */
  outside?: boolean;
  /**
   * An assessment the app itself saves. Its links were already limited to
   * addresses the search returned, so it stays readable Markdown.
   */
  research?: boolean;
};

/**
 * The text after the change, or null when the passage to replace is not in the
 * text exactly once, or the change breaks the rule of `keepsMeaning`. `before` is empty for a new document. Outside text is
 * fenced here, whatever it was copied from, so none of it becomes markup or a
 * link.
 */
export function applyChange(before: string, change: Change): string | null {
  const labels = [
    ...(change.unverified ? [UNVERIFIED_LABEL] : []),
    ...(change.research
      ? [RESEARCH_LABEL]
      : change.outside
        ? [OUTSIDE_LABEL]
        : []),
  ];
  const text =
    change.outside && !change.research
      ? markdownBlock(change.text)
      : change.text;
  const block = [...labels, text].join("\n\n");
  const line = (text: string) => (text.endsWith("\n") ? text : `${text}\n`);
  if (change.mode === "create") {
    // JSON keeps these two, but the parser of front matter refuses them.
    const title = JSON.stringify(change.title)
      .replaceAll("\u2028", "\\u2028")
      .replaceAll("\u2029", "\\u2029");
    return `---\ntitle: ${title}\n---\n\n${line(block)}`;
  }
  const labelled = labels.length > 0;
  const checked = (next: string, head: string, tail: string) =>
    (!labelled && !LABELS.some((label) => before.includes(label))) ||
    keepsMeaning(before, next, { head, tail, labelled })
      ? next
      : null;
  if (change.mode === "append") {
    const gap =
      before === "" || before.endsWith("\n\n")
        ? ""
        : before.endsWith("\n")
          ? "\n"
          : "\n\n";
    return checked(`${before}${gap}${line(block)}`, before, "");
  }
  const passage = change.passage ?? "";
  if (countPassage(before, passage) !== 1) return null;
  const at = before.indexOf(passage);
  const head = before.slice(0, at);
  const tail = before.slice(at + passage.length);
  if (labels.length === 0)
    return checked(`${head}${change.text}${tail}`, head, tail);
  // The label and the text stay paragraphs of their own.
  const open =
    head === "" || head.endsWith("\n\n")
      ? ""
      : head.endsWith("\n")
        ? "\n"
        : "\n\n";
  const close =
    tail === "" || tail.startsWith("\n\n") || block.endsWith("\n\n")
      ? ""
      : tail.startsWith("\n")
        ? "\n"
        : "\n\n";
  return checked(`${head}${open}${block}${close}${tail}`, head, tail);
}
