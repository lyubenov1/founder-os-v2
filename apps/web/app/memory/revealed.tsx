import { visible } from "@founderos/providers/approval-preview";
import { memo, type ReactNode } from "react";

/*
 * Text the owner decides about, with its invisible and misleading characters
 * marked. Provider approvals use the same rule. Each one is an element of its
 * own, so it cannot be mistaken for the same code typed as text. What is
 * stored and written does not change.
 */

/**
 * Not marked, so that ordinary writing stays readable: line ends of Windows
 * files, no-break spaces, which look like the spaces they are, and complete
 * emoji, some of which are joined by invisible characters.
 */
const ordinary = new RegExp("\\r\\n|[\\u00A0\\u202F]|\\p{RGI_Emoji}", "gv");

/** The only places to look at; a digit or sign may start an emoji. */
const unusual = /[#*0-9]?[^\n\t -~]+\n?/g;

type Part = { text: string; hidden: number };

function parts(text: string) {
  const found: Part[] = [];
  const add = (text: string, hidden: number) => {
    const last = found.at(-1);
    if (last && last.hidden > 0 === hidden > 0) {
      last.text += text;
      last.hidden += hidden;
    } else found.push({ text, hidden });
  };
  const check = (text: string) => {
    for (const char of text) {
      const shown = visible(char);
      add(shown, shown === char ? 0 : 1);
    }
  };
  const look = (text: string) => {
    let at = 0;
    for (const match of text.matchAll(ordinary)) {
      if (match.index > at) check(text.slice(at, match.index));
      add(match[0] === "\r\n" ? "\n" : match[0], 0);
      at = match.index + match[0].length;
    }
    if (at < text.length) check(text.slice(at));
  };
  let at = 0;
  for (const match of text.matchAll(unusual)) {
    if (match.index > at) add(text.slice(at, match.index), 0);
    look(match[0]);
    at = match.index + match[0].length;
  }
  if (at < text.length) add(text.slice(at), 0);
  return found;
}

/** How many characters of a text are marked. */
export const hiddenCharacters = (text: string) =>
  parts(text).reduce((sum, part) => sum + part.hidden, 0);

/** Memoized: a long unchanged text is not read again. */
export const Revealed = memo(function Revealed({
  text,
}: {
  text: string;
}): ReactNode {
  return parts(text).map((part, key) =>
    part.hidden > 0 ? (
      <mark key={key}>
        <span className="visually-hidden">hidden character </span>
        <strong>{part.text}</strong>
      </mark>
    ) : (
      part.text
    ),
  );
});
