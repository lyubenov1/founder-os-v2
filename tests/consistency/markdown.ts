// Small Markdown readers for the repository consistency checks. They
// understand only what the checks need: ATX headings, inline and reference
// links, and HTML anchors, all outside fenced code blocks.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** Tracked and new, unignored Markdown files that exist in the working tree. */
export function markdownFiles(): string[] {
  const output = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "*.md"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const files = output.split("\0").filter(Boolean);
  return [...new Set(files)]
    .filter((path) => existsSync(join(repoRoot, path)))
    .sort();
}

/** Lines outside fenced code blocks, with their 1-based line numbers. */
export function proseLines(text: string): { line: number; text: string }[] {
  const result: { line: number; text: string }[] = [];
  let fence: string | null = null;
  text.split("\n").forEach((raw, index) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
      }
      return;
    }
    if (marker) {
      fence = marker;
      return;
    }
    result.push({ line: index + 1, text: raw });
  });
  return result;
}

function withoutCodeSpans(line: string): string {
  return line.replace(/(`+)[\s\S]*?\1/g, (span) => " ".repeat(span.length));
}

/** The rendered text of a heading, as GitHub feeds it to its slugger. */
function headingText(source: string): string {
  return source
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/`/g, "")
    .replace(/[*~]/g, "")
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, "$1");
}

/** GitHub's heading slug (github-slugger), without the duplicate suffix. */
export function slug(text: string): string {
  return headingText(text)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

function headings(text: string): string[] {
  return proseLines(text).flatMap(({ text: raw }) => {
    const heading = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(raw)?.[1];
    return heading === undefined ? [] : [heading];
  });
}

/** Every anchor a file exposes: heading slugs with GitHub's -1, -2 suffixes, plus HTML ids. */
export function anchors(text: string): Set<string> {
  const result = new Set<string>();
  const seen = new Map<string, number>();
  for (const heading of headings(text)) {
    const base = slug(heading);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    result.add(count === 0 ? base : `${base}-${count}`);
  }
  for (const { text: raw } of proseLines(text)) {
    for (const match of raw.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) {
      if (match[1]) result.add(match[1]);
    }
  }
  return result;
}

export type Link = { target: string; line: number };

/** Inline links and images, reference definitions, and HTML href and src values. */
export function links(text: string): Link[] {
  const result: Link[] = [];
  for (const { line, text: raw } of proseLines(text)) {
    // Footnote definitions ([^1]: text) are not links.
    const definition = /^\s{0,3}\[(?!\^)[^\]]+\]:\s*<?([^\s>]+)>?/.exec(raw);
    if (definition?.[1]) {
      result.push({ target: definition[1], line });
      continue;
    }
    const prose = withoutCodeSpans(raw);
    const inline =
      /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
    for (const match of prose.matchAll(inline)) {
      const target = match[1]?.replace(/^<|>$/g, "");
      if (target) result.push({ target, line });
    }
    for (const match of prose.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
      if (match[1]) result.push({ target: match[1], line });
    }
  }
  return result;
}
