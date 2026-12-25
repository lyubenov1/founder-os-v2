import type { Chunk } from "./documents.js";

/*
 * Cuts Markdown into searchable pieces by headings and paragraphs. The same
 * text always gives the same pieces, and each piece is exactly
 * `text.slice(start, end)` of the revision.
 */

export const MAX_CHUNK_CHARS = 1600;
export const CHUNK_OVERLAP_CHARS = 200;
/** The most pieces of one document that are searchable. */
export const MAX_CHUNKS = 2000;

interface Span {
  start: number;
  end: number;
}

/** Where the front matter block ends, or 0. */
function bodyStart(text: string) {
  const block = /^\uFEFF?---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/.exec(text);
  return block ? block[0].length : 0;
}

/** Paragraphs under their heading path. A heading belongs to what follows. */
function sections(text: string) {
  const result: { heading: string; blocks: Span[] }[] = [];
  const headings: string[] = [];
  let blocks: Span[] = [];
  let block: Span | undefined;
  let fence: string | undefined;
  const endBlock = () => {
    if (block) blocks.push(block);
    block = undefined;
  };
  const endSection = () => {
    endBlock();
    if (blocks.length > 0) {
      result.push({ heading: headings.filter(Boolean).join(" › "), blocks });
    }
    blocks = [];
  };
  const lines = /[^\n]*\n|[^\n]+$/g;
  lines.lastIndex = bodyStart(text);
  for (let match = lines.exec(text); match; match = lines.exec(text)) {
    const line = match[0].replace(/\r?\n$/, "");
    const marker = /^\s{0,3}(```|~~~)/.exec(line)?.[1];
    const heading = fence ? null : /^(#{1,6})\s([^]*)$/.exec(line);
    if (marker && (!fence || marker === fence)) {
      fence = fence ? undefined : marker;
    }
    if (heading) {
      endSection();
      const level = heading[1]!.length;
      headings.length = level - 1;
      headings[level - 1] = heading[2]!.trim().slice(0, 200);
    }
    if (line.trim() === "" && !fence) {
      endBlock();
      continue;
    }
    block ??= { start: match.index, end: match.index };
    block.end = match.index + line.length;
  }
  endSection();
  return result;
}

/** A cut at or before `limit`, at whitespace if near, never inside a pair. */
function cut(text: string, from: number, limit: number) {
  // Only this window, so a long run without spaces is not searched again and again.
  const window = text.slice(from, limit + 1);
  const found = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\n"));
  const space = found === -1 ? -1 : from + found;
  if (space > from + (limit - from) / 2) return space;
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

/** The start of the overlap before `at`: a word boundary, not before `floor`. */
function overlap(text: string, at: number, floor: number) {
  const from = Math.max(floor, at - CHUNK_OVERLAP_CHARS);
  if (from === floor) return floor;
  const space = text.slice(from, at).search(/\s\S/);
  return space === -1 ? at : from + space + 1;
}

/** One piece past the limit is returned when the text goes on after it. */
export function chunkDocument(text: string): Chunk[] {
  const chunks: Chunk[] = [];
  const add = (heading: string, start: number, end: number) =>
    chunks.push({
      start,
      end,
      // PostgreSQL text cannot hold NUL; a space keeps the offsets.
      heading: heading.replaceAll("\0", " "),
      text: text.slice(start, end).replaceAll("\0", " "),
    });
  for (const { heading, blocks } of sections(text)) {
    if (chunks.length > MAX_CHUNKS) break;
    const pieces: Span[] = [];
    for (const { start: from, end } of blocks) {
      let start = from;
      while (end - start > MAX_CHUNK_CHARS - CHUNK_OVERLAP_CHARS) {
        const at = cut(
          text,
          start,
          start + MAX_CHUNK_CHARS - CHUNK_OVERLAP_CHARS,
        );
        pieces.push({ start, end: at });
        start = at;
      }
      if (end > start) pieces.push({ start, end });
    }
    const floor = pieces[0]!.start;
    let open: Span | undefined;
    for (const piece of pieces) {
      if (!open) {
        open = { ...piece };
      } else if (piece.end - open.start <= MAX_CHUNK_CHARS) {
        open.end = piece.end;
      } else {
        add(heading, open.start, open.end);
        const start = overlap(text, piece.start, floor);
        open = {
          start: piece.end - start <= MAX_CHUNK_CHARS ? start : piece.start,
          end: piece.end,
        };
      }
    }
    if (open) add(heading, open.start, open.end);
  }
  // A document without text is still found by its title.
  if (chunks.length === 0) add("", 0, 0);
  return chunks.slice(0, MAX_CHUNKS + 1);
}
