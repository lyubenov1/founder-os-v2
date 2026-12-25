/*
 * Removes local paths that could name the home folder or a Codex home. Used
 * for everything sent to the browser and for approval previews.
 */

const redacted = "[path]";

/** A stretch of text without spaces or quotes, in which an unquoted path lies. */
const wordPattern = /[^\s"'`]+/g;
const codexHomeSegment = /\/(?:\.codex|codex-home)/y;

/**
 * Replaces unquoted paths with a Codex-home segment in one word: from `~`
 * directly before the segment, or from the first slash before the last
 * segment, and on to the end of the word if a slash follows. Scans by hand:
 * a pattern for this takes quadratic time on a long run of slashes.
 */
function redactWord(word: string): string {
  const last = Math.max(
    word.lastIndexOf("/.codex"),
    word.lastIndexOf("/codex-home"),
  );
  let result = "";
  let position = 0;
  for (;;) {
    const slash = word.indexOf("/", position);
    if (slash < 0 || slash > last) break;
    codexHomeSegment.lastIndex = slash;
    const tilde =
      slash > position &&
      word[slash - 1] === "~" &&
      codexHomeSegment.test(word);
    if (!tilde && slash === last) break;
    result += word.slice(position, tilde ? slash - 1 : slash) + redacted;
    codexHomeSegment.lastIndex = tilde ? slash : last;
    codexHomeSegment.test(word);
    position = codexHomeSegment.lastIndex;
    if (word[position] === "/") return result;
  }
  return result + word.slice(position);
}

/**
 * A quoted path may contain spaces, so a quoted path with a Codex-home
 * segment is replaced whole, quotes kept. Only its own quote character
 * closes it, so a folder name may hold other quotes. It never spans a line. A quote
 * left open (a run that ended mid-path) is redacted to the end of its line.
 */
const quotedCodexHomePattern =
  /(["'`])((?:~|\/)(?:(?!\1)[^\n])*\/(?:\.codex|codex-home)(?:\/(?:(?!\1)[^\n])*)?)(\1|(?=\n)|$)/g;

export type Redact = ((text: string) => string) & {
  /** The folders this redactor removes, longest first. */
  readonly roots: readonly string[];
};

export function createRedactor(roots: readonly string[]): Redact {
  const sorted = [...roots].sort((a, b) => b.length - a.length);
  const redact = (text: string) => {
    let result = text;
    for (const root of sorted) result = result.split(root).join(redacted);
    return result
      .replace(quotedCodexHomePattern, `$1${redacted}$3`)
      .replace(wordPattern, redactWord);
  };
  return Object.assign(redact, { roots: sorted });
}
