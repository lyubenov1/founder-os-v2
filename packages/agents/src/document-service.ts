import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  assertRecordable,
  assertStorableTitle,
  assignDocument,
  classifyPath,
  decodeUtf8,
  ensureProjectFolders,
  finishInterruptedMove,
  interruptedMoves,
  foldName,
  KnowledgeError,
  listHistory,
  matchIdentities,
  OWNER_PROFILE_PATH,
  parseFrontMatter,
  PROJECT_KNOWN_FILES,
  readDocument,
  readRecord,
  readRevision,
  recordRevision,
  renameDocument,
  sameScope,
  scanScope,
  scanUnassigned,
  withWriteLock,
  writeDocument,
  type HistoryRecord,
  type ScanEntry,
  type ScanResult,
} from "@founderos/knowledge";
import { chunkDocument } from "./chunks.js";
import { heldDocument, holdReason } from "./documents.js";
import { textHash } from "./knowledge-change.js";
import { causeCode } from "./sql-state.js";
import type {
  DocumentChange,
  DocumentProblem,
  DocumentRecord,
  DocumentScope,
  DocumentStore,
  NewRevision,
  RevisionOrigin,
} from "./documents.js";

/*
 * Keeps document records in step with the files and applies the owner's edits.
 * The files are the source of truth: each step writes the file first, then the
 * history, then the records, so the next reconcile completes anything that was
 * interrupted. All of it runs under the workspace write lock.
 *
 * Every owner write goes through `write`, which reconciles first, so it never
 * opens or checks anything that a change outside the app has made untrue.
 *
 * A document's project changes only when the owner assigns a file or resolves a
 * conflict. A conflicted document stays so, and every location it was seen at
 * stays held, until the owner resolves it: nothing else records a document
 * there. `guard` enforces this for every write of records.
 */

/**
 * Each restored revision takes about one Git read; this many keep the rebuild
 * of one document well within the write lock's 10 second wait.
 */
export const MAX_RESTORED_REVISIONS = 100;

export type ReconcileStep = "history" | "apply" | "problems";

export interface DocumentServiceOptions {
  workspace: { id: string; dir: string };
  store: DocumentStore;
  /** The workspace's projects. */
  projects: () => Promise<{ id: string; isInitial: boolean }[]>;
  /** Called before each step, so tests can interrupt. */
  onStep?: (step: ReconcileStep) => void;
}

export type EditOutcome =
  | { status: "saved"; document: DocumentRecord }
  | {
      status: "stale";
      currentRevision: string | null;
      currentContent: string | null;
    }
  | { status: "exists" }
  | { status: "conflict" }
  | { status: "not_found" };

/** Starter texts offered for the initial project. */
export const STARTER_PREFERENCES = {
  "brain/strategy.md":
    "# Strategy\n\n## What we are building\n\n## Who it is for\n\n## Current priorities\n",
  "brain/configuration.md":
    "# Working preferences\n\n- Answer briefly and say what is uncertain.\n- Ask before anything that costs money or leaves this computer.\n",
} satisfies Record<(typeof PROJECT_KNOWN_FILES)[number], string>;

export type PreferenceFile = keyof typeof STARTER_PREFERENCES;

/** A starter file a request created. `fresh`: its path never held a document. */
export type CreatedPreference = {
  file: PreferenceFile;
  projectId: string;
  documentId: string;
  fresh: boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function scopedPath(projectId: string, relative: string) {
  return `projects/${projectId}/${relative}`;
}

function describe(path: string, content: string) {
  const parsed = parseFrontMatter(content);
  const front = parsed.ok ? parsed.frontMatter : {};
  const parts = path.split("/");
  const name = parts.at(-1)!.replace(/\.md$/, "");
  let kind = "profile";
  if (path !== OWNER_PROFILE_PATH) {
    const relative = parts.slice(2).join("/");
    kind = (PROJECT_KNOWN_FILES as readonly string[]).includes(relative)
      ? name
      : parts[2]!;
  }
  return {
    path,
    pathKey: foldName(path),
    kind,
    title: (front.title || name).slice(0, 200),
    frontMatterId: front.id ?? null,
  };
}

/** Conflicts that end by themselves once the files can be read again. */
const TRANSIENT = new Set([
  "unreadable",
  "scan_incomplete",
  "refused_by_history",
]);

/** Held locations: folded path to the documents holding it. */
type Holds = Map<string, { path: string; ids: Set<string> }>;

function hold(holds: Holds, path: string, id: string) {
  const key = foldName(path);
  const entry = holds.get(key) ?? { path, ids: new Set<string>() };
  entry.ids.add(id);
  holds.set(key, entry);
}

const held = (holds: Holds) =>
  new Set([...holds.values()].flatMap((entry) => [...entry.ids]));

/**
 * The one place the rule is enforced: a held document can only be recorded as
 * conflicted where it was, and no new document can be recorded at a held path.
 */
function guard(
  changes: readonly DocumentChange[],
  holds: Holds,
  documents: readonly DocumentRecord[],
) {
  const conflicted = held(holds);
  const existing = new Map(documents.map((d) => [d.id, d]));
  return changes.filter((change) => {
    const before = existing.get(change.id);
    if (conflicted.has(change.id)) {
      // An excluded document stays excluded while it is held.
      const kept = before?.status === "excluded" ? "excluded" : "conflict";
      return change.status === kept && change.path === before?.path;
    }
    return before !== undefined || !holds.has(change.pathKey);
  });
}

/** The text without the front matter `id`, which names one document only. */
function withoutId(content: string) {
  const parsed = parseFrontMatter(content);
  if (!parsed.ok || parsed.frontMatter.id === undefined) return content;
  const end = /\r?\n---(\r?\n|$)/.exec(content)!.index;
  const block = content.slice(0, end).replace(/\r?\nid[ \t]*:[^\r\n]*/, "");
  return block + content.slice(end);
}

const unchanged = (document: DocumentRecord, change: DocumentChange) =>
  change.revisions.length === 0 &&
  document.status === change.status &&
  document.path === change.path &&
  document.title === change.title &&
  document.kind === change.kind &&
  document.frontMatterId === change.frontMatterId;

export function createDocumentService(options: DocumentServiceOptions) {
  const { store, onStep } = options;
  const { id: workspaceId, dir: root } = options.workspace;
  const locked = <T>(work: () => Promise<T>) => withWriteLock(root, work);

  /** The one entry for owner writes. */
  const write = <T>(work: () => Promise<T>) =>
    locked(async () => {
      await reconcileLocked();
      return following(work);
    });

  function current(document: DocumentRecord): DocumentChange {
    return {
      id: document.id,
      scope: document.scope,
      path: document.path,
      pathKey: foldName(document.path),
      frontMatterId: document.frontMatterId,
      kind: document.kind,
      title: document.title,
      status: document.status,
      revisions: [],
    };
  }

  /** Records the bytes in history and returns the revision to append. */
  async function remember(
    scope: DocumentScope,
    path: string,
    bytes: Uint8Array,
    documentKey: string,
    origin: RevisionOrigin,
  ): Promise<NewRevision> {
    onStep?.("history");
    const { revision, blob } = await recordRevision({
      root,
      scope,
      path,
      bytes,
      documentKey,
      message: origin,
    });
    return {
      sha256: revision,
      gitObjectId: blob,
      size: bytes.length,
      origin,
    };
  }

  /**
   * The change that makes a record match a file, or nothing if the file no
   * longer has the bytes that were matched.
   */
  async function follow(
    scope: DocumentScope,
    id: string,
    entry: ScanEntry,
    origin: RevisionOrigin,
    document?: DocumentRecord,
  ): Promise<DocumentChange | undefined> {
    const file = await readDocument(root, scope, entry.path);
    if (file.revision !== entry.revision) return undefined;
    const revisions: NewRevision[] = [];
    if (
      document?.currentRevision !== file.revision ||
      document.path !== entry.path
    ) {
      revisions.push(await remember(scope, entry.path, file.bytes, id, origin));
    }
    return {
      id,
      scope,
      status: "active",
      ...describe(entry.path, file.content),
      revisions,
    };
  }

  /**
   * Revisions kept in history for a document whose record was lost, oldest
   * first. A revision that cannot be read is left out, and so are the oldest
   * beyond `MAX_RESTORED_REVISIONS`.
   */
  async function earlier(records: HistoryRecord[]) {
    if (records.length > MAX_RESTORED_REVISIONS) {
      console.error(
        `History: ${records.length - MAX_RESTORED_REVISIONS} older revisions of a document are left out.`,
      );
    }
    const revisions: NewRevision[] = [];
    for (const record of records.slice(0, MAX_RESTORED_REVISIONS).reverse()) {
      const bytes = await readRecord(root, record);
      if (!bytes) {
        console.error(
          "History: a stored revision cannot be read and is left out.",
          record.blob,
        );
        continue;
      }
      revisions.push({
        sha256: record.revision,
        gitObjectId: record.blob,
        size: bytes.length,
        origin:
          record.message === "app" || record.message === "initial"
            ? record.message
            : "external",
      });
    }
    return revisions;
  }

  async function unknownProjects(known: Set<string>) {
    const names = await readdir(join(root, "projects")).catch(() => []);
    return names.filter((name) => UUID.test(name) && !known.has(name));
  }

  async function readHolds() {
    const holds: Holds = new Map();
    for (const row of await store.listProblems(workspaceId)) {
      const id = heldDocument(row);
      if (id) hold(holds, row.path, id);
    }
    return holds;
  }

  /** Whether a different document may not be put at this path. */
  async function blocked(path: string) {
    const key = foldName(path);
    return (
      (await readHolds()).has(key) ||
      (await store.list(workspaceId)).some(
        (d) => d.status === "conflict" && foldName(d.path) === key,
      )
    );
  }

  /**
   * For each conflicted document, the other locations held for it, which
   * resolving would release.
   */
  async function conflictLocations() {
    const documents = new Map(
      (await store.list(workspaceId)).map((d) => [d.id, foldName(d.path)]),
    );
    const locations = new Map<string, string[]>();
    for (const [key, { path, ids }] of await readHolds()) {
      for (const id of ids) {
        if (documents.get(id) === key) continue;
        locations.set(id, [...(locations.get(id) ?? []), path].sort());
      }
    }
    return locations;
  }

  /** Null if the history refuses this file's name; other files go on. */
  async function followUnlessRefused(...args: Parameters<typeof follow>) {
    try {
      return await follow(...args);
    } catch (error) {
      if (
        error instanceof KnowledgeError &&
        error.code === "refused_by_history"
      ) {
        return null;
      }
      throw error;
    }
  }

  /** `resolving` is a conflicted document the owner asks to settle now. */
  async function reconcileLocked(resolving?: string) {
    await following(() => scanLocked(resolving));
  }

  async function scanLocked(resolving?: string) {
    const projects = await options.projects();
    const registered = new Set(projects.map((project) => project.id));
    const scopes: DocumentScope[] = [
      { kind: "owner" },
      ...[...registered, ...(await unknownProjects(registered))].map(
        (projectId): DocumentScope => ({ kind: "project", projectId }),
      ),
    ];
    const scans: ScanResult[] = [];
    for (const scope of scopes) scans.push(await scanScope(root, scope));
    const unassigned = await scanUnassigned(root);

    // Excluded documents are followed too, so their files stay excluded.
    const documents = await store.list(workspaceId);
    const holds = await readHolds();
    if (resolving) {
      for (const [key, entry] of holds) {
        entry.ids.delete(resolving);
        if (entry.ids.size === 0) holds.delete(key);
      }
    }
    const sticky = held(holds);
    /** Conflicted documents, with why if the files still show it. */
    const conflicted = new Map<DocumentRecord, string | undefined>();
    const matches = matchIdentities(
      documents.map((document) => ({
        document,
        scope: document.scope,
        path: document.path,
        revision: document.currentRevision,
        ...(document.frontMatterId ? { id: document.frontMatterId } : {}),
      })),
      scans,
    );

    const problems: DocumentProblem[] = [];
    const report = (path: string, reason: string) =>
      problems.push({ path, reason });
    const changes: DocumentChange[] = [];
    const change = (document: DocumentRecord, next: DocumentChange) => {
      // Only the owner ends an exclusion.
      if (document.status === "excluded") next.status = "excluded";
      if (!unchanged(document, next)) changes.push(next);
    };
    const withdraw = (document: DocumentRecord, reason: string) => {
      change(document, { ...current(document), status: "conflict" });
      // A file already listed with its own plain reason gets no second row.
      const explained = scans.some((scan) =>
        scan.problems.some(
          (problem) =>
            problem.code === "unstorable_title" &&
            foldName(problem.path) === foldName(document.path),
        ),
      );
      if (TRANSIENT.has(reason)) {
        if (!explained) report(document.path, reason);
      } else conflicted.set(document, reason);
    };
    /** New files that may be a document moved here from another scope. */
    const moved = new Set<ScanEntry>();

    for (const match of matches.documents) {
      const { document } = match.known;
      if (match.status === "conflict") {
        withdraw(document, match.reason);
        if (sticky.has(document.id)) conflicted.set(document, match.reason);
      } else if (sticky.has(document.id)) {
        change(document, { ...current(document), status: "conflict" });
        conflicted.set(document, undefined);
      } else if (match.status === "missing") {
        // Identical bytes that turned up elsewhere are not followed.
        const elsewhere =
          document.status === "missing" || document.id === resolving
            ? []
            : [
                ...matches.files.filter(
                  (file) =>
                    file.status === "new" &&
                    !sameScope(file.scope, document.scope),
                ),
                ...unassigned.entries.map((entry) => ({ entry })),
              ].filter(
                ({ entry }) =>
                  entry.revision === document.currentRevision ||
                  (document.frontMatterId !== null &&
                    entry.id === document.frontMatterId),
              );
        if (elsewhere.length > 0) {
          for (const { entry } of elsewhere) moved.add(entry);
          withdraw(document, "moved_scope");
        } else {
          change(document, { ...current(document), status: "missing" });
        }
      } else {
        const next = await followUnlessRefused(
          document.scope,
          document.id,
          match.entry,
          "external",
          document,
        );
        if (next === null) {
          change(document, { ...current(document), status: "conflict" });
          for (const path of new Set([document.path, match.entry.path])) {
            report(path, "refused_by_history");
          }
        } else if (next) change(document, next);
      }
    }

    // Files that another document accounts for are not held.
    const claimed = new Map<string, string>();
    for (const match of matches.documents) {
      const { document } = match.known;
      if (conflicted.has(document)) continue;
      if ("entry" in match) {
        claimed.set(foldName(match.entry.path), document.id);
      }
    }
    const entries = [...scans, unassigned].flatMap((scan) => scan.entries);
    for (const [document, reason] of conflicted) {
      hold(holds, document.path, document.id);
      for (const entry of entries) {
        if (
          !claimed.has(foldName(entry.path)) &&
          (entry.revision === document.currentRevision ||
            (document.frontMatterId !== null &&
              entry.id === document.frontMatterId))
        ) {
          hold(holds, entry.path, document.id);
        }
      }
      const known = (await store.listProblems(workspaceId)).find(
        (row) => row.path === document.path && !heldDocument(row),
      );
      report(document.path, reason ?? known?.reason ?? "conflict");
    }
    for (const { path, ids } of holds.values()) {
      for (const id of ids) report(path, holdReason(id));
    }

    const taken = new Set(documents.map((document) => document.id));
    const histories = new Map<string, HistoryRecord[]>();
    for (const file of matches.files) {
      const { scope, entry } = file;
      if (scope.kind === "project" && !registered.has(scope.projectId)) {
        report(entry.path, "unknown_project");
      } else if (file.status === "conflict") {
        report(entry.path, file.reason);
      } else if (holds.has(foldName(entry.path))) {
        report(entry.path, "conflict");
      } else if (moved.has(entry)) {
        report(entry.path, "moved_scope");
      } else {
        const key = scope.kind === "owner" ? "owner" : scope.projectId;
        let history = histories.get(key);
        if (!history) {
          history = await listHistory(root, scope);
          histories.set(key, history);
        }
        // A lost record gets its identity back from history.
        const found = history.find((r) => r.path === entry.path)?.documentKey;
        // Not if the document was last recorded somewhere else.
        const reused =
          found &&
          UUID.test(found) &&
          !taken.has(found) &&
          history.find((r) => r.documentKey === found)?.path === entry.path
            ? found
            : undefined;
        const id = reused ?? randomUUID();
        taken.add(id);
        const before = reused
          ? await earlier(history.filter((r) => r.documentKey === reused))
          : [];
        const next = await followUnlessRefused(
          scope,
          id,
          entry,
          reused ? "external" : "initial",
        );
        if (next === null) report(entry.path, "refused_by_history");
        if (!next) continue;
        const last = before.at(-1)?.sha256;
        next.revisions = [
          ...before,
          ...next.revisions.filter((revision) => revision.sha256 !== last),
        ];
        changes.push(next);
      }
    }

    for (const scan of [...scans, unassigned]) {
      for (const { path, code } of scan.problems) report(path, code);
      if (scan.limitReached) {
        const { scope } = scan;
        report(
          scope?.kind === "project" ? `projects/${scope.projectId}` : "",
          "limit_reached",
        );
      }
    }
    for (const { path } of unassigned.entries) report(path, "unassigned");

    // Holds are stored first, so an interruption never loses a conflict.
    onStep?.("problems");
    await store.replaceProblems(workspaceId, problems);
    onStep?.("apply");
    await store.apply(workspaceId, guard(changes, holds, documents));
    await indexPending();
  }

  /** Makes chunks for every active document whose index is behind. */
  async function indexPending() {
    for (const document of await store.list(workspaceId)) {
      if (document.status !== "active" || document.indexState === "indexed") {
        continue;
      }
      try {
        const file = await readDocument(root, document.scope, document.path);
        // A newer file is indexed once reconcile has recorded it.
        if (file.revision !== document.currentRevision) continue;
        await store.replaceChunks(document, chunkDocument(file.content));
      } catch (error) {
        console.error("Indexing a document failed.", causeCode(error));
        await store.indexFailed(document.id, document.currentRevision);
      }
    }
  }

  const reconcile = () => locked(() => reconcileLocked());

  /**
   * Runs what may record a new text of a preference file, and then gives that
   * text to its copies, also if the rest of the step failed.
   */
  async function following<T>(step: () => Promise<T>) {
    const before = await originals();
    try {
      return await step();
    } finally {
      await followPreferences(before);
    }
  }

  /** The initial project's preference files as recorded now. */
  async function originals() {
    const project = await initialProject();
    if (!project) return [];
    const paths = new Set(
      PROJECT_KNOWN_FILES.map((file) => foldName(scopedPath(project.id, file))),
    );
    return (await store.list(workspaceId)).filter(
      (one) => one.status === "active" && paths.has(foldName(one.path)),
    );
  }

  /**
   * Gives a changed preference file to the projects whose copy had the same
   * text until now. A copy that differs is the project's own. A problem here
   * leaves the copy as it is and never fails the write that led here.
   */
  async function followPreferences(before: DocumentRecord[]) {
    const report = (error: unknown) =>
      console.error("Updating a preference copy failed.", causeCode(error));
    try {
      const now = await originals();
      for (const old of before) {
        const original = now.find((one) => one.id === old.id);
        if (
          !original ||
          foldName(original.path) !== foldName(old.path) ||
          original.currentRevision === old.currentRevision
        )
          continue;
        const revision = (await store.revisions(old.id)).find(
          (one) => one.sha256 === old.currentRevision,
        );
        if (!revision) continue;
        const bytes = await readRevision(root, old.scope, revision.gitObjectId);
        const had = textHash(withoutId(decodeUtf8(bytes)));
        const { content } = await readDocument(
          root,
          original.scope,
          original.path,
        );
        const file = PROJECT_KNOWN_FILES.find((one) =>
          foldName(original.path).endsWith(`/${foldName(one)}`),
        )!;
        for (const copy of await store.list(workspaceId)) {
          if (
            copy.status !== "active" ||
            copy.scope.kind !== "project" ||
            copy.id === original.id ||
            copy.currentRevision !== had ||
            foldName(copy.path) !==
              foldName(scopedPath(copy.scope.projectId, file))
          )
            continue;
          try {
            const written = await writeDocument({
              root,
              scope: copy.scope,
              path: copy.path,
              content: withoutId(content),
              expectedRevision: copy.currentRevision,
            });
            if (written.ok) await adopt(copy.scope, written.path, copy.id);
          } catch (error) {
            report(error);
          }
        }
      }
    } catch (error) {
      report(error);
    }
  }

  const inProject = (document: DocumentRecord, projectId: string) =>
    document.scope.kind === "owner" || document.scope.projectId === projectId;

  /** A document whose file is gone. Only its history can be read. */
  async function missing(id: string, projectId: string) {
    const document = await store.get(workspaceId, id);
    return document?.status === "missing" && inProject(document, projectId)
      ? document
      : null;
  }

  /**
   * An available document of the owner or the selected project, with its file
   * as it is now. A change made outside the app is recorded first.
   */
  function open(id: string, projectId: string) {
    return locked(async () => {
      const readable = () => store.getReadable(workspaceId, projectId, id);
      // An interrupted scan can leave a held document not yet marked.
      if (held(await readHolds()).has(id)) await reconcileLocked();
      const read = async ({ scope, path }: DocumentRecord) => {
        try {
          return await readDocument(root, scope, path);
        } catch (error) {
          if (error instanceof KnowledgeError) return null;
          throw error;
        }
      };
      let document = await readable();
      if (!document) return null;
      let file = await read(document);
      if (file?.revision !== document.currentRevision) {
        await reconcileLocked();
        document = await readable();
        if (!document) return null;
        file = await read(document);
      }
      return file ? { document, content: file.content } : null;
    });
  }

  /** Records a file the app just wrote. */
  async function adopt(
    scope: DocumentScope,
    path: string,
    id: string,
  ): Promise<DocumentRecord> {
    const file = await readDocument(root, scope, path);
    const revision = await remember(scope, file.path, file.bytes, id, "app");
    const change: DocumentChange = {
      id,
      scope,
      status: "active",
      ...describe(file.path, file.content),
      revisions: [revision],
    };
    await store.apply(
      workspaceId,
      guard([change], await readHolds(), await store.list(workspaceId)),
    );
    await indexPending();
    return (await store.get(workspaceId, id))!;
  }

  async function stale(
    document: DocumentRecord,
    currentRevision: string | null,
  ): Promise<EditOutcome> {
    const content = await readDocument(root, document.scope, document.path)
      .then((file) => file.content)
      .catch(() => null);
    return { status: "stale", currentRevision, currentContent: content };
  }

  /** Whether an excluded document holds this path, with or without a file. */
  async function excludedAt(path: string) {
    const key = foldName(path);
    return (await store.list(workspaceId)).some(
      (d) => d.status === "excluded" && foldName(d.path) === key,
    );
  }

  async function createLocked(
    scope: DocumentScope,
    path: string,
    content: string,
    id?: string,
  ): Promise<EditOutcome> {
    if (scope.kind === "project") {
      await ensureProjectFolders(root, scope.projectId);
    }
    if (await blocked(path)) return { status: "conflict" };
    if (await excludedAt(path)) return { status: "exists" };
    assertStorableTitle(content);
    await assertRecordable(root, scope, path);
    const written = await writeDocument({
      root,
      scope,
      path,
      content,
      expectedRevision: null,
    });
    if (!written.ok) return { status: "exists" };
    // A document that was removed from this path keeps its identity.
    const before = (await store.list(workspaceId)).find(
      (document) =>
        sameScope(document.scope, scope) &&
        foldName(document.path) === foldName(written.path),
    );
    return {
      status: "saved",
      document: await adopt(
        scope,
        written.path,
        before?.id ?? id ?? randomUUID(),
      ),
    };
  }

  async function initialProject() {
    return (await options.projects()).find((project) => project.isInitial);
  }

  /** Whether a path holds a file, or ever held a document. */
  async function used(scope: DocumentScope, path: string) {
    if (await lstat(join(root, path)).catch(() => undefined)) return true;
    const key = foldName(path);
    return (
      (await store.list(workspaceId)).some((d) => foldName(d.path) === key) ||
      (await listHistory(root, scope)).some((r) => foldName(r.path) === key)
    );
  }

  return {
    reconcile,
    /** Holds the workspace against every other writer during `work`. */
    exclusively: locked,
    open,
    conflictLocations,

    /** `path` is relative to the project folder, or the owner profile. */
    create(input: {
      projectId: string;
      scope: "owner" | "project";
      path: string;
      content: string;
      /** The identity of a new document, when the caller must recognise it. */
      id?: string;
    }): Promise<EditOutcome> {
      const scope: DocumentScope =
        input.scope === "owner"
          ? { kind: "owner" }
          : { kind: "project", projectId: input.projectId };
      const path =
        scope.kind === "owner"
          ? input.path
          : scopedPath(input.projectId, input.path);
      return write(() => createLocked(scope, path, input.content, input.id));
    },

    save(input: {
      id: string;
      projectId: string;
      content: string;
      expectedRevision: string;
      /** Writes only while the document is at this path. */
      expectedPath?: string;
    }): Promise<EditOutcome> {
      return write(async () => {
        const found = await open(input.id, input.projectId);
        if (!found) return { status: "not_found" };
        const { document } = found;
        if (
          input.expectedPath !== undefined &&
          document.path !== input.expectedPath
        )
          return { status: "conflict" };
        assertStorableTitle(input.content);
        await assertRecordable(root, document.scope, document.path);
        const written = await writeDocument({
          root,
          scope: document.scope,
          path: document.path,
          content: input.content,
          expectedRevision: input.expectedRevision,
        });
        if (!written.ok) return stale(document, written.currentRevision);
        return {
          status: "saved",
          document: await adopt(document.scope, written.path, document.id),
        };
      });
    },

    /** Takes a document out of use. Its file and history stay. */
    exclude(id: string, projectId: string, expectedRevision?: string) {
      return write(async () => {
        const document = await store.getReadable(workspaceId, projectId, id);
        if (!document) return false;
        if (
          expectedRevision !== undefined &&
          document.currentRevision !== expectedRevision
        )
          return false;
        await store.apply(workspaceId, [
          { ...current(document), status: "excluded" },
        ]);
        return true;
      });
    },

    include(id: string, projectId: string) {
      return write(async () => {
        const document = await store.get(workspaceId, id);
        if (
          document?.status !== "excluded" ||
          (document.scope.kind === "project" &&
            document.scope.projectId !== projectId)
        ) {
          return false;
        }
        // The reconcile decides whether the file makes it available again.
        await store.apply(workspaceId, [
          { ...current(document), status: "conflict" },
        ]);
        await reconcileLocked();
        return true;
      });
    },

    /** `to` is relative to the project folder. */
    rename(input: {
      id: string;
      projectId: string;
      to: string;
      expectedRevision: string;
    }): Promise<EditOutcome> {
      return write(async () => {
        const found = await open(input.id, input.projectId);
        if (!found || found.document.scope.kind !== "project") {
          return { status: "not_found" };
        }
        const { document } = found;
        const to = scopedPath(input.projectId, input.to);
        if (foldName(to) !== foldName(document.path) && (await blocked(to))) {
          return { status: "conflict" };
        }
        if (await excludedAt(to)) {
          return { status: "exists" };
        }
        await assertRecordable(root, document.scope, to);
        const moved = await renameDocument({
          root,
          scope: document.scope,
          from: document.path,
          to,
          expectedRevision: input.expectedRevision,
        });
        if (!moved.ok) {
          return moved.reason === "exists"
            ? { status: "exists" }
            : stale(document, moved.currentRevision);
        }
        return {
          status: "saved",
          document: await adopt(document.scope, moved.path, document.id),
        };
      });
    },

    /** Moves an unassigned file into a project. Only the owner asks for this. */
    assign(input: {
      projectId: string;
      path: string;
      folder: "knowledge" | "inbox";
    }): Promise<{
      status: "assigned" | "exists" | "excluded" | "conflict" | "not_found";
    }> {
      return write(async () => {
        if (classifyPath(input.path) !== "unassigned") {
          return { status: "not_found" };
        }
        await ensureProjectFolders(root, input.projectId);
        const name = input.path.slice(input.path.lastIndexOf("/") + 1);
        const to = scopedPath(input.projectId, `${input.folder}/${name}`);
        // A file held for a conflicted document is not the owner's to place
        // until that conflict is resolved.
        if ((await blocked(input.path)) || (await blocked(to))) {
          return { status: "conflict" };
        }
        // The file would be taken over by the exclusion without a word.
        if (await excludedAt(to)) return { status: "excluded" };
        const scope: DocumentScope = {
          kind: "project",
          projectId: input.projectId,
        };
        await assertRecordable(root, scope, to);
        const moved = await assignDocument({
          root,
          from: input.path,
          scope: { kind: "project", projectId: input.projectId },
          to,
        });
        if (!moved.ok) {
          return {
            status: moved.reason === "exists" ? "exists" : "not_found",
          };
        }
        await reconcileLocked();
        return { status: "assigned" };
      });
    },

    /**
     * The text of one recorded revision of a document that is readable now.
     * The hash must belong to that document.
     */
    async read(id: string, projectId: string, sha256: string) {
      const found = await open(id, projectId);
      if (!found) return null;
      const revision = (await store.revisions(id)).find(
        (r) => r.sha256 === sha256,
      );
      if (!revision) return null;
      const bytes = await readRevision(
        root,
        found.document.scope,
        revision.gitObjectId,
      );
      return { document: found.document, content: decodeUtf8(bytes) };
    },

    /**
     * The owner accepts the files as they are: the document stays where it is
     * recorded, and files elsewhere are no longer held for it.
     */
    resolve(input: {
      id: string;
      projectId: string;
      /** What the owner was shown would be released. */
      locations: readonly string[];
    }): Promise<{
      status: "resolved" | "changed" | "conflict" | "not_found";
    }> {
      return write(async () => {
        const document = await store.get(workspaceId, input.id);
        if (
          !document ||
          document.status !== "conflict" ||
          !inProject(document, input.projectId)
        ) {
          return { status: "not_found" };
        }
        const now = (await conflictLocations()).get(document.id) ?? [];
        const shown = new Set(input.locations);
        if (now.length !== shown.size || !now.every((p) => shown.has(p))) {
          return { status: "changed" };
        }
        await reconcileLocked(document.id);
        const after = await store.get(workspaceId, document.id);
        return {
          status: after?.status === "conflict" ? "conflict" : "resolved",
        };
      });
    },

    /** Names that are one file because a move was interrupted. */
    async interrupted() {
      const paths = (await store.listProblems(workspaceId))
        .filter((problem) => problem.reason === "unsafe_file")
        .map((problem) => problem.path);
      return (await interruptedMoves(root, paths)).flat().sort();
    },

    /**
     * Finishes an interrupted move, keeping the name the owner chose. Both
     * names must be of the selected project or unassigned.
     */
    complete(input: {
      projectId: string;
      path: string;
    }): Promise<{ status: "completed" | "not_found" }> {
      return write(async () => {
        const paths = (await store.listProblems(workspaceId))
          .filter((problem) => problem.reason === "unsafe_file")
          .map((problem) => problem.path);
        const pair = (await interruptedMoves(root, paths)).find((names) =>
          names.includes(input.path),
        );
        const own = (path: string) => {
          const scope = classifyPath(path);
          return (
            scope === "unassigned" ||
            scope.kind === "owner" ||
            scope.projectId === input.projectId
          );
        };
        if (!pair?.every(own)) return { status: "not_found" };
        const other = pair.find((path) => path !== input.path)!;
        const scope = classifyPath(input.path);
        if (scope !== "unassigned") {
          await assertRecordable(root, scope, input.path);
        }
        if (!(await finishInterruptedMove(root, other, input.path))) {
          return { status: "not_found" };
        }
        await reconcileLocked();
        return { status: "completed" };
      });
    },

    async revisionContent(id: string, projectId: string, seq: number) {
      const found =
        (await open(id, projectId))?.document ?? (await missing(id, projectId));
      if (!found) return null;
      const revision = (await store.revisions(id)).find((r) => r.seq === seq);
      if (!revision) return null;
      const bytes = await readRevision(root, found.scope, revision.gitObjectId);
      return decodeUtf8(bytes);
    },

    /** The starter texts, and which the initial project already has or had. */
    async preferences() {
      const project = await initialProject();
      if (!project) return [];
      const scope: DocumentScope = { kind: "project", projectId: project.id };
      return locked(async () => {
        const items = [];
        for (const [file, text] of Object.entries(STARTER_PREFERENCES)) {
          const path = scopedPath(project.id, file);
          items.push({
            file: file as PreferenceFile,
            text,
            used: await used(scope, path),
            conflict: await blocked(path),
          });
        }
        return items;
      });
    },

    /** Creates the given starter files where none exists or existed. */
    async applyPreferences(texts: Partial<Record<PreferenceFile, string>>) {
      const project = await initialProject();
      if (!project) return [];
      const scope: DocumentScope = { kind: "project", projectId: project.id };
      return write(async () => {
        const created: CreatedPreference[] = [];
        for (const file of PROJECT_KNOWN_FILES) {
          const text = texts[file];
          const path = scopedPath(project.id, file);
          if (!text || (await used(scope, path))) continue;
          const outcome = await createLocked(scope, path, text);
          if (outcome.status === "saved") {
            created.push({
              file,
              projectId: project.id,
              documentId: outcome.document.id,
              fresh: true,
            });
          }
        }
        return created;
      });
    },

    /** Copies the initial project's preference files where none exists. */
    async copyPreferences(projectId: string) {
      const project = await initialProject();
      if (!project || project.id === projectId) return [];
      return write(async () => {
        const created: CreatedPreference[] = [];
        const scope: DocumentScope = { kind: "project", projectId };
        for (const file of PROJECT_KNOWN_FILES) {
          const key = foldName(scopedPath(project.id, file));
          const record = (await store.list(workspaceId)).find(
            (d) => d.status === "active" && foldName(d.path) === key,
          );
          const source = record && (await open(record.id, project.id));
          if (!source) continue;
          const path = scopedPath(projectId, file);
          const fresh = !(await used(scope, path));
          const outcome = await createLocked(
            scope,
            path,
            withoutId(source.content),
          );
          if (outcome.status === "saved") {
            created.push({
              file,
              projectId,
              documentId: outcome.document.id,
              fresh,
            });
          }
        }
        return created;
      });
    },
  };
}

export type DocumentService = ReturnType<typeof createDocumentService>;
