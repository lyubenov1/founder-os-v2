import type { ScanEntry, ScanResult } from "./scan.js";
import { foldName, sameScope, type Scope } from "./scope.js";

export interface KnownDocument {
  scope: Scope;
  path: string;
  revision: string;
  /** The front-matter ID, if the document has one. */
  id?: string;
}

export type ConflictReason =
  | "duplicate_id"
  | "id_in_other_scope"
  | "id_changed"
  | "ambiguous_rename"
  | "unreadable"
  | "scan_incomplete";

export type DocumentMatch<K> = { known: K } & (
  | { status: "unchanged" | "edited" | "renamed"; entry: ScanEntry }
  | { status: "missing" }
  | { status: "conflict"; reason: ConflictReason }
);

export type FileMatch = { scope: Scope; entry: ScanEntry } & (
  { status: "new" } | { status: "conflict"; reason: ConflictReason }
);

interface Found {
  scope: Scope;
  entry: ScanEntry;
  claimed: boolean;
  reason?: ConflictReason;
}

const scopeKey = (scope: Scope) =>
  scope.kind === "owner" ? "owner" : scope.projectId;
/** A value within its scope, as a lookup key. */
const within = (scope: Scope, value: string) => `${scopeKey(scope)} ${value}`;

function groupBy<T>(
  items: readonly T[],
  keyOf: (item: T) => string | undefined,
) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === undefined) continue;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/**
 * Decides what happened to each known document. A match is only ever made
 * inside the document's own scope. Unassigned scan results are ignored.
 */
export function matchIdentities<K extends KnownDocument>(
  known: readonly K[],
  scanned: readonly ScanResult[],
): { documents: DocumentMatch<K>[]; files: FileMatch[] } {
  const found: Found[] = scanned.flatMap(({ scope, entries }) =>
    scope ? entries.map((entry) => ({ scope, entry, claimed: false })) : [],
  );
  const count = (ids: (string | undefined)[]) => {
    const counts = new Map<string, number>();
    for (const id of ids) {
      if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  };
  const foundIds = count([
    ...found.map((file) => file.entry.id),
    ...scanned.flatMap(({ scope, problems }) =>
      scope ? problems.map((problem) => problem.id) : [],
    ),
  ]);
  const knownById = groupBy(known, (document) => document.id);
  const foundById = groupBy(found, (file) => file.entry.id);
  const foundByPath = groupBy(found, (file) =>
    within(file.scope, foldName(file.entry.path)),
  );
  for (const file of found) {
    const id = file.entry.id;
    if (id === undefined) continue;
    if (foundIds.get(id)! > 1 || (knownById.get(id)?.length ?? 0) > 1) {
      file.reason = "duplicate_id";
    } else if (
      knownById.get(id)?.some((d) => !sameScope(d.scope, file.scope))
    ) {
      file.reason = "id_in_other_scope";
    }
  }

  const matches = new Map<K, DocumentMatch<K>>();
  const matched = (document: K, file: Found): DocumentMatch<K> => {
    file.claimed = true;
    const moved = foldName(file.entry.path) !== foldName(document.path);
    const edited = file.entry.revision !== document.revision;
    const status = moved ? "renamed" : edited ? "edited" : "unchanged";
    return { known: document, status, entry: file.entry };
  };
  const conflict = (document: K, reason: ConflictReason): DocumentMatch<K> => ({
    known: document,
    status: "conflict",
    reason,
  });

  const scansOf = groupBy(
    scanned.filter((scan) => scan.scope),
    (scan) => scopeKey(scan.scope!),
  );
  const problemPaths = new Set(
    scanned.flatMap(({ scope, problems }) =>
      scope
        ? problems.map((problem) => within(scope, foldName(problem.path)))
        : [],
    ),
  );

  // Below a folder that could not be read, nothing is known about a document.
  for (const document of known) {
    const parts = foldName(document.path).split("/");
    const hidden = parts.some(
      (_part, index) =>
        index > 0 &&
        problemPaths.has(
          within(document.scope, parts.slice(0, index).join("/")),
        ),
    );
    if (!hidden) continue;
    matches.set(document, conflict(document, "unreadable"));
    if (document.id === undefined) continue;
    for (const file of foundById.get(document.id) ?? []) {
      file.reason ??= "unreadable";
    }
  }

  // IDs first, so a path match cannot take a file that moved there.
  for (const document of known) {
    if (matches.has(document) || document.id === undefined) continue;
    const same = foundById.get(document.id) ?? [];
    if (same.length === 0) continue;
    const reason = same.find((file) => file.reason)?.reason;
    const own = same.find((file) => sameScope(file.scope, document.scope));
    if (reason === "duplicate_id" || knownById.get(document.id)!.length > 1) {
      matches.set(document, conflict(document, "duplicate_id"));
    } else if (!own) {
      matches.set(document, conflict(document, "id_in_other_scope"));
    } else {
      matches.set(document, matched(document, own));
    }
  }

  for (const document of known) {
    if (matches.has(document)) continue;
    const place = within(document.scope, foldName(document.path));
    const file = foundByPath.get(place)?.find((other) => !other.claimed);
    if (file) {
      const otherId =
        document.id !== undefined &&
        file.entry.id !== undefined &&
        document.id !== file.entry.id;
      if (file.reason || otherId) {
        file.claimed = true;
        file.reason ??= "id_changed";
        matches.set(document, conflict(document, file.reason));
        // The file stays listed as a conflict of its own.
        file.claimed = false;
      } else {
        matches.set(document, matched(document, file));
      }
    } else if (problemPaths.has(place)) {
      matches.set(document, conflict(document, "unreadable"));
    } else if (
      scansOf.get(scopeKey(document.scope))?.some((scan) => scan.limitReached)
    ) {
      matches.set(document, conflict(document, "scan_incomplete"));
    }
  }

  // What is left can only be matched by content.
  const missing = known.filter((document) => !matches.has(document));
  const lostByRevision = groupBy(missing, (document) =>
    within(document.scope, document.revision),
  );
  const candidates = groupBy(
    found.filter((file) => !file.claimed && !file.reason),
    (file) => within(file.scope, file.entry.revision),
  );
  for (const document of missing) {
    const content = within(document.scope, document.revision);
    const files = candidates.get(content) ?? [];
    const lost = lostByRevision.get(content)!;
    if (!scansOf.has(scopeKey(document.scope))) {
      matches.set(document, conflict(document, "scan_incomplete"));
    } else if (files.length === 0) {
      matches.set(document, { known: document, status: "missing" });
    } else if (files.length === 1 && lost.length === 1) {
      matches.set(document, matched(document, files[0]!));
    } else {
      for (const file of files) file.reason = "ambiguous_rename";
      matches.set(document, conflict(document, "ambiguous_rename"));
    }
  }

  return {
    documents: known.map((document) => matches.get(document)!),
    files: found
      .filter((file) => !file.claimed)
      .map(({ scope, entry, reason }) =>
        reason
          ? { scope, entry, status: "conflict", reason }
          : { scope, entry, status: "new" },
      ),
  };
}
