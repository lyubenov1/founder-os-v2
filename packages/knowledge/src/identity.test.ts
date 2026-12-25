import { describe, expect, it } from "vitest";
import { type KnownDocument, matchIdentities } from "./identity.js";
import type { ScanEntry, ScanResult } from "./scan.js";
import type { Scope } from "./scope.js";
import { base, OTHER, scope } from "./test-helpers.js";

const other: Scope = { kind: "project", projectId: OTHER };
const at = (name: string) => `${base}/brain/${name}.md`;
const entry = (name: string, revision: string, id?: string): ScanEntry => ({
  path: at(name),
  revision,
  size: 1,
  ...(id ? { id } : {}),
});
const doc = (name: string, revision: string, id?: string): KnownDocument => ({
  scope,
  path: at(name),
  revision,
  ...(id ? { id } : {}),
});
const scan = (
  entries: ScanEntry[],
  extra: Partial<ScanResult> = {},
): ScanResult => ({
  scope,
  entries,
  problems: [],
  limitReached: false,
  ...extra,
});
const summary = (known: KnownDocument[], ...scans: ScanResult[]) => {
  const { documents, files } = matchIdentities(known, scans);
  const label = (m: { status: string; reason?: string }) =>
    m.reason ?? m.status;
  return [documents.map(label), files.map(label)];
};
const elsewhere = (entries: ScanEntry[]) => scan(entries, { scope: other });

describe("matchIdentities", () => {
  it.each<[string, KnownDocument[], ScanResult[], string[], string[]]>([
    [
      "unchanged",
      [doc("a", "1")],
      [scan([entry("a", "1")])],
      ["unchanged"],
      [],
    ],
    ["edited", [doc("a", "1")], [scan([entry("a", "2")])], ["edited"], []],
    [
      "id removed",
      [doc("a", "1", "x")],
      [scan([entry("a", "2")])],
      ["edited"],
      [],
    ],
    [
      "renamed by id",
      [doc("a", "1", "x")],
      [scan([entry("b", "2", "x")])],
      ["renamed"],
      [],
    ],
    [
      "renamed by content",
      [doc("a", "1")],
      [scan([entry("b", "1")])],
      ["renamed"],
      [],
    ],
    [
      "old bytes at the path another document left",
      [doc("a", "1", "x"), doc("b", "2")],
      [scan([entry("c", "1", "x"), entry("a", "2")])],
      ["renamed", "renamed"],
      [],
    ],
    ["missing", [doc("a", "1")], [scan([])], ["missing"], []],
    ["new", [], [scan([entry("a", "1")])], [], ["new"]],
    [
      "swapped names",
      [doc("a", "1", "x"), doc("b", "2", "y")],
      [scan([entry("a", "2", "y"), entry("b", "1", "x")])],
      ["renamed", "renamed"],
      [],
    ],
    [
      "duplicate id",
      [doc("a", "1", "x")],
      [scan([entry("a", "1", "x"), entry("b", "1", "x")])],
      ["duplicate_id"],
      ["duplicate_id", "duplicate_id"],
    ],
    [
      "duplicate new ids",
      [],
      [scan([entry("a", "1", "x")]), elsewhere([entry("b", "2", "x")])],
      [],
      ["duplicate_id", "duplicate_id"],
    ],
    [
      "moved to another scope",
      [doc("a", "1", "x")],
      [scan([]), elsewhere([entry("a", "1", "x")])],
      ["id_in_other_scope"],
      ["id_in_other_scope"],
    ],
    [
      "same bytes in another scope",
      [doc("a", "1")],
      [scan([]), elsewhere([entry("a", "1")])],
      ["missing"],
      ["new"],
    ],
    [
      "another id at the path",
      [doc("a", "1", "x")],
      [scan([entry("a", "1", "y")])],
      ["id_changed"],
      ["id_changed"],
    ],
    [
      "two candidates",
      [doc("a", "1")],
      [scan([entry("b", "1"), entry("c", "1")])],
      ["ambiguous_rename"],
      ["ambiguous_rename", "ambiguous_rename"],
    ],
    [
      "two lost, one found",
      [doc("a", "1"), doc("b", "1")],
      [scan([entry("c", "1")])],
      ["ambiguous_rename", "ambiguous_rename"],
      ["ambiguous_rename"],
    ],
    [
      "unreadable",
      [doc("a", "1")],
      [
        scan([], {
          problems: [{ path: at("a"), code: "invalid_utf8", message: "" }],
        }),
      ],
      ["unreadable"],
      [],
    ],
    [
      "folder above the document unreadable",
      [doc("a", "1"), doc("b", "2", "x")],
      [
        scan(
          [
            { path: `${base}/knowledge/a.md`, revision: "1", size: 1 },
            { path: `${base}/knowledge/b.md`, revision: "2", size: 1, id: "x" },
          ],
          {
            problems: [
              { path: `${base}/brain`, code: "unsafe_file", message: "" },
            ],
          },
        ),
      ],
      ["unreadable", "unreadable"],
      ["new", "unreadable"],
    ],
    [
      "incomplete scan",
      [doc("a", "1")],
      [scan([], { limitReached: true })],
      ["scan_incomplete"],
      [],
    ],
    ["scope not scanned", [doc("a", "1")], [], ["scan_incomplete"], []],
  ])("%s", (_name, known, scans, documents, files) => {
    expect(summary(known, ...scans)).toEqual([documents, files]);
  });
});

it("matches many missing documents and new files quickly", () => {
  const names = Array.from({ length: 30_000 }, (_, index) => String(index));
  const [documents, files] = summary(
    names.map((name) => doc(`old-${name}`, `old-${name}`)),
    scan(names.map((name) => entry(`new-${name}`, `new-${name}`))),
  );
  expect(new Set(documents)).toEqual(new Set(["missing"]));
  expect(files).toHaveLength(names.length);
});
