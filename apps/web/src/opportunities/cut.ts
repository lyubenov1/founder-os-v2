/**
 * The start of a text within `max` UTF-16 units, the length the server counts,
 * without leaving half of a character.
 */
export const cut = (text: string, max: number) =>
  text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
