import type { ApprovalPreview } from "./events.js";

/*
 * The exact action an approval is bound to, and the preview the owner reads.
 * An adapter captures one `CapturedAction` value: the action hash covers all
 * of it, unredacted, and the preview is derived from that same value. No
 * preview (null) means the action must not be approved.
 *
 * A preview changes the captured text in two reversible ways only: a known
 * folder at the start of a path becomes a fixed marker, and misleading
 * characters are escaped. Nothing that is run or written is dropped.
 */

export type CapturedFile = {
  readonly path: string;
  readonly change: "add" | "update" | "delete" | "move";
  readonly movePath: string | null;
  /** The whole change: new or removed content, or a unified diff. */
  readonly diff: string;
};

export type CapturedAction =
  | { readonly kind: "command"; readonly command: string; readonly cwd: string }
  | { readonly kind: "file_change"; readonly files: readonly CapturedFile[] };

export const MAX_PREVIEW_COMMAND = 8192;
export const MAX_PREVIEW_PATH = 1024;
export const MAX_PREVIEW_FILES = 50;
export const MAX_PREVIEW_EXCERPT = 2000;
/** The database holds 32768 bytes of preview; stay clearly below that. */
export const MAX_PREVIEW_BYTES = 32_000;

const utf8 = new TextEncoder();

/** Bytes of a value as PostgreSQL prints `jsonb`: a space after every `:` and `,`. */
function storedBytes(value: unknown): number {
  if (value === null || typeof value !== "object")
    return utf8.encode(JSON.stringify(value)).byteLength;
  const parts = Array.isArray(value)
    ? value.map(storedBytes)
    : Object.entries(value).map(
        ([key, entry]) => storedBytes(key) + 2 + storedBytes(entry),
      );
  return (
    parts.reduce((sum, size) => sum + size, 2) +
    2 * Math.max(0, parts.length - 1)
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Native file changes (`path`, `kind`, `diff`) as captured files. Null when
 * anything is missing, unknown or contradictory.
 */
export function captureFileChanges(changes: unknown): CapturedFile[] | null {
  if (!Array.isArray(changes) || changes.length === 0) return null;
  const files: CapturedFile[] = [];
  const paths = new Set<string>();
  for (const raw of changes) {
    const change = record(raw);
    const kind = record(change?.kind);
    const path = change?.path;
    const diff = change?.diff;
    if (!kind || typeof path !== "string" || !path || paths.has(path))
      return null;
    if (typeof diff !== "string") return null;
    paths.add(path);
    const { type, move_path: snake, movePath: camel, ...rest } = kind;
    if (Object.keys(rest).length > 0) return null;
    if (snake != null && camel != null && snake !== camel) return null;
    const movePath: unknown = snake ?? camel ?? null;
    if (movePath !== null && (typeof movePath !== "string" || !movePath))
      return null;
    if (type !== "add" && type !== "update" && type !== "delete") return null;
    if (movePath !== null && type !== "update") return null;
    files.push({
      path,
      change: movePath === null ? type : "move",
      movePath,
      diff,
    });
  }
  return files;
}

/**
 * Characters that are invisible, reorder text or pass for a plain space:
 * controls, format and bidirectional characters, unusual separators,
 * ignorable, private-use, unassigned and lone surrogate code points. Also the
 * backslash of a literal `\u{`, which would pass for one of them made visible.
 */
const misleading =
  /(?![\n\t ])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]|\\(?=u\{)/gu;

export function visible(text: string) {
  return text.replace(
    misleading,
    (char) => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`,
  );
}

/**
 * The folders a marker stands for. Each list names one folder, by its
 * configured and its resolved path, so a marker always means one place.
 */
export type PreviewRoots = {
  readonly home: readonly string[];
  readonly providerHome: readonly string[];
  /** The separate HOME of the provider process. */
  readonly processHome?: readonly string[];
  /** A CODEX_HOME set in the app's environment. */
  readonly environmentCodexHome?: readonly string[];
};

const markers = {
  home: "[home]",
  providerHome: "[provider home]",
  processHome: "[process home]",
  environmentCodexHome: "[environment Codex home]",
} as const;

/**
 * Replaces a root only where the folder name ends: `/a/bc` is not inside
 * `/a/b`. Null when the text already holds a marker, which would then be
 * mistaken for a hidden folder.
 */
function rootMarker(roots: PreviewRoots) {
  const byRoot = new Map<string, string>();
  for (const key of Object.keys(markers) as (keyof typeof markers)[]) {
    const names = (roots[key] ?? [])
      .map((root) => root.replace(/\/+$/, ""))
      .filter(Boolean);
    // A folder that is also an earlier root keeps that root's marker.
    const known = names.map((name) => byRoot.get(name)).find(Boolean);
    for (const name of names) byRoot.set(name, known ?? markers[key]);
  }
  // Longest first: a provider folder is usually inside the home folder.
  const alternatives = [...byRoot.keys()]
    .sort((a, b) => b.length - a.length)
    .map((root) => root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = alternatives.length
    ? new RegExp(
        `(?:${alternatives.join("|")})(?![\\p{L}\\p{M}\\p{N}_.~+@%-])`,
        "gu",
      )
    : null;
  return (text: string) => {
    if (Object.values(markers).some((marker) => text.includes(marker)))
      return null;
    return pattern ? text.replace(pattern, (root) => byRoot.get(root)!) : text;
  };
}

type Mark = ReturnType<typeof rootMarker>;

/** A field that holds one path. */
function pathField(path: string, mark: Mark): string | null {
  const shown = mark(path);
  if (shown === null) return null;
  // Line breaks and tabs in a path would pass for layout. They are shown like
  // other hidden characters, because a path may hold the text `\n` itself.
  const text = visible(shown)
    .replaceAll("\n", "\\u{A}")
    .replaceAll("\t", "\\u{9}");
  return text.length > 0 && text.length <= MAX_PREVIEW_PATH ? text : null;
}

function changedLines(file: CapturedFile) {
  const lines = file.diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (file.change === "add")
    return { addedLines: lines.length, removedLines: 0 };
  if (file.change === "delete")
    return { addedLines: 0, removedLines: lines.length };
  let addedLines = 0;
  let removedLines = 0;
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk && /^(\+\+\+|---) /.test(line)) continue;
    else if (line.startsWith("+")) addedLines++;
    else if (line.startsWith("-")) removedLines++;
  }
  return { addedLines, removedLines };
}

/** The preview of a captured action, or null when no safe one can be shown. */
export function buildApprovalPreview(
  action: CapturedAction,
  roots: PreviewRoots,
): ApprovalPreview | null {
  const preview = buildPreview(action, rootMarker(roots));
  // Too large to store is no preview: the request must still be recorded.
  return preview && storedBytes(preview) <= MAX_PREVIEW_BYTES ? preview : null;
}

function buildPreview(
  action: CapturedAction,
  mark: Mark,
): ApprovalPreview | null {
  if (action.kind === "command") {
    const marked = mark(action.command);
    if (marked === null) return null;
    const command = visible(marked);
    const cwd = pathField(action.cwd, mark);
    // A command is shown whole or not at all.
    return command.trim() && command.length <= MAX_PREVIEW_COMMAND && cwd
      ? { kind: "command", command, cwd }
      : null;
  }
  if (action.files.length === 0 || action.files.length > MAX_PREVIEW_FILES)
    return null;
  let truncated = false;
  const files: Extract<ApprovalPreview, { kind: "file_change" }>["files"] = [];
  // Shown path to real path: two different files must never look alike.
  const shown = new Map<string, string>();
  const named = (real: string) => {
    const path = pathField(real, mark);
    if (path === null || (shown.get(path) ?? real) !== real) return null;
    shown.set(path, real);
    return path;
  };
  for (const file of action.files) {
    const path = named(file.path);
    const movePath = file.movePath === null ? null : named(file.movePath);
    if (!path || (file.movePath !== null && !movePath)) return null;
    // Mark before cutting, so a cut never leaves part of a folder behind.
    const marked = mark(file.diff);
    if (marked === null) return null;
    const text = visible(marked);
    let excerpt = text.slice(0, MAX_PREVIEW_EXCERPT);
    if (excerpt.length < text.length) {
      truncated = true;
      // Never end on half of a surrogate pair.
      excerpt = excerpt.replace(/[\uD800-\uDBFF]$/, "");
    }
    files.push({
      path,
      change: file.change,
      movePath,
      ...changedLines(file),
      excerpt: excerpt || null,
    });
  }
  return { kind: "file_change", files, truncated };
}
