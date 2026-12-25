import { expect, it } from "vitest";
import { createRedactor } from "../src/redact.js";

const redact = createRedactor(["/srv/founder"]);

/** What the word scan must equal, as a pattern. Too slow for long input. */
const unquoted = /(?:~|\/[^\s"'`]*)\/(?:\.codex|codex-home)(?:\/[^\s"'`]*)?/g;
const quoted =
  /(["'`])((?:~|\/)(?:(?!\1)[^\n])*\/(?:\.codex|codex-home)(?:\/(?:(?!\1)[^\n])*)?)(\1|(?=\n)|$)/g;
const reference = (text: string) =>
  text
    .split("/srv/founder")
    .join("[path]")
    .replace(quoted, "$1[path]$3")
    .replace(unquoted, "[path]");

it.each([
  ["cat /srv/a/.codex/auth.json now", "cat [path] now"],
  ["cat ~/.codex/auth.json", "cat [path]"],
  ["x~/.codexfoo/.codex", "x[path]foo/.codex"],
  ["/a/.codex/b/codex-home", "[path]"],
  ["/a/.codexfoo", "[path]foo"],
  ["/.codex and /codex-home/x", "/.codex and /codex-home/x"],
  ["'/a b/.codex/c' '/a b/.codex/c", "'[path]' '[path]"],
  ["/srv/founder/x", "[path]/x"],
])("redacts %j", (text, expected) => {
  expect(redact(text)).toBe(expected);
});

it("matches the pattern on generated text", () => {
  const parts = [
    ..."/~'\"` \n.xé",
    "/.codex",
    "/codex-home",
    "/srv/founder",
    "~/.codex",
    ".codex",
    "codex-home",
    "//",
    "\u00a0",
  ];
  let seed = 1;
  const next = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
  for (let run = 0; run < 20_000; run++) {
    const text = Array.from(
      { length: 1 + next(14) },
      () => parts[next(parts.length)],
    ).join("");
    expect(redact(text), JSON.stringify(text)).toBe(reference(text));
  }
});

it.each([
  ["slashes", "/"],
  ["unquoted segments", "/.codexx"],
  ["home segments", "~/.codexx"],
  ["open quotes", "'/`/\"/"],
  ["quoted segments", "'/.codexx"],
])("takes no more than linear time on many %s", (_name, unit) => {
  // Quadratic time would take minutes here; linear time takes milliseconds.
  const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
  const start = performance.now();
  redact(text);
  expect(performance.now() - start).toBeLessThan(3_000);
});
