import type { ApprovalPreview, IncompleteFileReason } from "./events.js";

/*
 * The exact action an approval is bound to, and the preview the owner reads.
 * An adapter captures one `CapturedAction` value: the action hash covers all
 * of it, unredacted, and the preview is derived from that same value. No
 * preview (null) means the action must not be approved.
 *
 * A preview changes the captured text in two reversible ways only: a known
 * folder at the start of a path becomes a fixed marker, and misleading
 * characters, and in paths and commands look-alike letters, are escaped.
 * Nothing that is run or written is dropped.
 */

export type CapturedFile = {
  readonly path: string;
  readonly change: "add" | "update" | "delete" | "move";
  readonly movePath: string | null;
  /** The whole change: new or removed content, or a unified diff. */
  readonly diff: string;
  /** Fields the provider sent beside `path`, `kind` and `diff`; absent when none. */
  readonly unknownFields?: Readonly<Record<string, unknown>>;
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
 * anything is missing, unknown or contradictory. Other fields are kept, so
 * the action hash covers them and the change can only be denied.
 */
export function captureFileChanges(changes: unknown): CapturedFile[] | null {
  if (!Array.isArray(changes) || changes.length === 0) return null;
  const files: CapturedFile[] = [];
  const paths = new Set<string>();
  for (const raw of changes) {
    const { path, kind: rawKind, diff, ...unknownFields } = record(raw) ?? {};
    const kind = record(rawKind);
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
      ...(Object.keys(unknownFields).length > 0 ? { unknownFields } : {}),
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

/** Letter scripts told apart; any other script counts as one more. */
const scripts = [
  /\p{Script=Latin}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Cherokee}/u,
  // Written together in Chinese, Japanese and Korean names.
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u,
];
/** Letters of other scripts that pass for Latin ones. Not a complete list. */
const latinLookAlikes = new Set(
  "АВЕКМНОРСТХЅІЈавекмнорстухѕіјһԁԛԝӏүΑΒΕΖΗΙΚΜΝΟΡΤΥΧαικνορτυօսցհո",
);
const word = /[\p{L}\p{M}\p{N}]+/gu;

/**
 * Marks look-alike letters in a path or command, in the style of `visible`:
 * every letter outside ASCII in a word that mixes scripts, and a whole word
 * of look-alikes where the text also holds an ASCII letter elsewhere. Words
 * in one script, accented ones included, stay readable.
 */
function markLookAlikes(text: string) {
  return text.replace(word, (part, offset: number) => {
    const letters = [...part].filter((char) => /\p{L}/u.test(char));
    const found = new Set(
      letters.map((char) => {
        const index = scripts.findIndex((script) => script.test(char));
        return index === -1 ? scripts.length : index;
      }),
    );
    const disguised =
      letters.length > 0 &&
      letters.every((char) => latinLookAlikes.has(char)) &&
      /[A-Za-z]/.test(text.slice(0, offset) + text.slice(offset + part.length));
    if (found.size < 2 && !disguised) return part;
    return part.replace(
      /[^\p{ASCII}]/gu,
      (char) => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`,
    );
  });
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
  // Limited before marking, so a mark never pushes a field over its limit.
  // Marks still count toward the total byte limit: a preview that then does
  // not fit is no preview, and can only be denied.
  return text.length > 0 && text.length <= MAX_PREVIEW_PATH
    ? markLookAlikes(text)
    : null;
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

/** Why an action may only be denied, or null when it may also be approved. */
export type ApprovalDenyOnlyReason =
  | IncompleteFileReason
  | "no_preview"
  /** Stored before completeness was recorded, so it cannot be judged. */
  | "unjudged";

/**
 * The one rule for whether the owner was shown the whole action. Server and
 * page follow it, and migration 0017 repeats it in the database.
 */
export function approvalDenyOnlyReason(
  preview: ApprovalPreview | null,
): ApprovalDenyOnlyReason | null {
  if (preview === null) return "no_preview";
  if (preview.kind === "command") return null;
  for (const file of preview.files) {
    if (file.incomplete === undefined) return "unjudged";
    if (file.incomplete !== null) return file.incomplete;
  }
  return preview.truncated ? "cut" : null;
}

/** Why a file cannot be shown completely, judged on the captured change. */
function incompleteReason(
  file: CapturedFile,
  shown: string,
): IncompleteFileReason | null {
  if (file.unknownFields) return "unknown_field";
  if (
    file.diff.includes("\0") ||
    /^(?:Binary files .* differ|GIT binary patch)$/m.test(file.diff)
  )
    return "binary";
  // A move can replace an existing file at its target, which is not shown.
  if (file.change === "move") return "move";
  if (file.diff === "") return "empty";
  if (
    file.change === "update" &&
    /^(?:old mode|new mode|new file mode|deleted file mode) /m.test(file.diff)
  )
    return "mode";
  return shown.length > MAX_PREVIEW_EXCERPT ? "cut" : null;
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
      ? { kind: "command", command: markLookAlikes(command), cwd }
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
      incomplete: incompleteReason(file, text),
    });
  }
  return { kind: "file_change", files, truncated };
}
