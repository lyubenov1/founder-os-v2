import { KnowledgeError } from "./errors.js";

export interface FrontMatter {
  id?: string;
  title?: string;
}

export type ParsedFrontMatter =
  { ok: true; frontMatter: FrontMatter } | { ok: false; problem: string };

const MAX_BLOCK_CHARS = 16 * 1024;
/** The keys FounderOS reads. Any other key is the owner's and is skipped. */
const KNOWN = ["id", "title"] as const;
const NO_ID = /^(null|Null|NULL|~|""|'')(\s+#.*)?$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

class Malformed extends Error {}

/** A one-line string: plain, 'single' or "double" quoted. */
function scalar(text: string) {
  const value = text.trim();
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/.exec(value);
  if (quoted?.[1]?.startsWith("'")) {
    return quoted[1].slice(1, -1).replaceAll("''", "'");
  }
  if (quoted?.[1]) {
    try {
      return JSON.parse(quoted[1]) as string;
    } catch {
      throw new Malformed("A quoted value has an unsupported escape.");
    }
  }
  if (/^["'[\]{}&*!|>%@`]/.test(value)) {
    throw new Malformed("A value uses unsupported syntax.");
  }
  return value.replace(/(^|\s)#.*$/, "").trim();
}

function parseBlock(lines: string[]) {
  const result: FrontMatter = {};
  const seen = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    // Indented lines and list items belong to an unknown key.
    if (/^(\s|#|-(\s|$)|$)/.test(line)) continue;
    const match = /^([^:]+):(?:\s([^]*))?$/.exec(line);
    // A value on one line holds no other line separator either.
    if (!match || /[\r\u2028\u2029]/.test(match[2]?.trimStart() ?? ""))
      throw new Malformed("A line is not a `key: value` pair.");
    const key = KNOWN.find((known) => known === match[1]!.trimEnd());
    if (!key) continue;
    if (seen.has(key)) throw new Malformed(`${key} appears twice.`);
    seen.add(key);
    const text = (match[2] ?? "").trim();
    const value = text.startsWith("#") ? "" : text;
    while (/^(\s+|-(\s|$))/.test(lines[index + 1] ?? "")) {
      const next = lines[(index += 1)]!.trim();
      if (next === "" || next.startsWith("#")) continue;
      throw new Malformed(`${key} must be on one line.`);
    }
    if (value !== "" && !(key === "id" && NO_ID.test(value))) {
      result[key] = scalar(value);
    }
  }
  if (result.id !== undefined && !ID.test(result.id)) {
    throw new Malformed("id may hold letters, digits, `-` and `_` only.");
  }
  return result;
}

/** Whether the records can store this title. */
export function assertStorableTitle(content: string) {
  const parsed = parseFrontMatter(content);
  if (parsed.ok && parsed.frontMatter.title?.includes("\0")) {
    throw new KnowledgeError(
      "unstorable_title",
      "The title holds a NUL character.",
    );
  }
}

const BLOCK = /^\uFEFF?---\r?\n(?:(?!---\r?\n)[^\n]*\n)*?---(?:\r?\n|$)/;

/**
 * The leading `---` block with its last line end, or "" without a closed one.
 * The page that shows documents repeats this rule, as it cannot load this file.
 */
export const frontMatterBlock = (text: string) => BLOCK.exec(text)?.[0] ?? "";

/** Reads the leading `---` block. The document text is never rewritten. */
export function parseFrontMatter(content: string): ParsedFrontMatter {
  const text = content.replace(/^\uFEFF/, "");
  if (!/^---\r?\n/.test(text)) return { ok: true, frontMatter: {} };
  const block = frontMatterBlock(text.slice(0, MAX_BLOCK_CHARS));
  if (!block) {
    return { ok: false, problem: "The front matter is not closed." };
  }
  try {
    const lines = block.split(/\r?\n/);
    return {
      ok: true,
      frontMatter: parseBlock(lines.slice(1, lines.indexOf("---", 1))),
    };
  } catch (error) {
    if (!(error instanceof Malformed)) throw error;
    return { ok: false, problem: error.message };
  }
}
