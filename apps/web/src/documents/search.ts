/* Turns a matched chunk into what the browser shows. Plain text only. */

export const SEARCH_PAGE_SIZE = 20;
export const MAX_SEARCH_OFFSET = 500;
const SNIPPET_CHARS = 240;

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The words the query asks for. Excluded words and `or` are not among them. */
function queryTerms(query: string) {
  const words = query
    .split(/\s+/)
    .filter((word) => !word.startsWith("-"))
    .flatMap((word) => word.match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((word) => word.toLowerCase())
    .filter((word) => word !== "or");
  return [...new Set(words)];
}

/** A snippet cut from the chunk, and where the query's words were found. */
export function describeMatch(
  query: string,
  chunk: { title: string; heading: string; text: string },
) {
  const terms = queryTerms(query);
  const has = (value: string, term: string) =>
    new RegExp(escape(term), "iu").test(value);
  const fields = (["title", "heading", "text"] as const).filter((field) =>
    terms.some((term) => has(chunk[field], term)),
  );
  const first = terms.length
    ? chunk.text.search(new RegExp(terms.map(escape).join("|"), "iu"))
    : -1;
  const from = Math.max(0, first - SNIPPET_CHARS / 3);
  const to = from + SNIPPET_CHARS;
  const cut = chunk.text
    .slice(from, to)
    // Halves of a character pair left at an edge.
    .replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    snippet: `${from > 0 ? "…" : ""}${cut}${to < chunk.text.length ? "…" : ""}`,
    matched: {
      fields,
      terms: terms.filter((term) =>
        fields.some((field) => has(chunk[field], term)),
      ),
    },
  };
}
