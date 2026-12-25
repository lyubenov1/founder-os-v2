import { MAX_CHUNKS } from "./chunks.js";
import { schema, type Database } from "@founderos/database/connection";
import { MAX_PATH_BYTES } from "@founderos/knowledge";
import { and, asc, desc, eq, or, sql } from "drizzle-orm";

/*
 * Records of the Markdown documents in a workspace: identity, scope, state and
 * revisions. The files are the source of truth and content is never stored
 * here. Every read is limited to one workspace.
 */

const { documents, documentRevisions, documentProblems, documentChunks } =
  schema;

/** Joins a chunk to its document only at the document's current revision. */
export const currentChunk = () =>
  and(
    eq(documents.id, documentChunks.documentId),
    eq(documents.currentRevision, documentChunks.revision),
  );

/** The conditions under which a document may be read or searched. */
export const readable = (
  workspaceId: string,
  projectId: string,
  includeOwner: boolean,
) =>
  and(
    eq(documents.workspaceId, workspaceId),
    eq(documents.status, "active"),
    // Held for a conflict, even if a scan stopped before marking it.
    sql`not exists (select 1 from ${documentProblems}
      where ${documentProblems.workspaceId} = ${documents.workspaceId}
      and ${documentProblems.reason} = 'h:' || ${documents.id})`,
    includeOwner
      ? or(eq(documents.projectId, projectId), eq(documents.scope, "owner"))
      : eq(documents.projectId, projectId),
  );

export type DocumentScope =
  { kind: "owner" } | { kind: "project"; projectId: string };
export type DocumentStatus = "active" | "missing" | "conflict" | "excluded";
export type RevisionOrigin = "app" | "external" | "initial";

export interface DocumentRecord {
  id: string;
  workspaceId: string;
  scope: DocumentScope;
  /** Workspace-relative path. */
  path: string;
  frontMatterId: string | null;
  kind: string;
  title: string;
  status: DocumentStatus;
  currentRevision: string;
  indexState: "indexed" | "pending" | "failed";
  updatedAt: string;
}

export interface Chunk {
  start: number;
  end: number;
  heading: string;
  text: string;
}

export interface SearchRequest {
  projectId: string;
  /** The owner profile is searched only when asked for. */
  includeOwner: boolean;
  query: string;
  limit: number;
  offset: number;
}

export interface SearchHit {
  documentId: string;
  title: string;
  path: string;
  revision: string;
  heading: string;
  start: number;
  end: number;
  text: string;
  score: number;
  ordinal: number;
}

export interface RevisionRecord {
  seq: number;
  sha256: string;
  size: number;
  gitObjectId: string;
  origin: RevisionOrigin;
  createdAt: string;
}

export type NewRevision = Omit<RevisionRecord, "seq" | "createdAt">;

/** What a document should look like now. A new revision is appended to it. */
export interface DocumentChange {
  id: string;
  scope: DocumentScope;
  path: string;
  pathKey: string;
  frontMatterId: string | null;
  kind: string;
  title: string;
  status: DocumentStatus;
  revisions: NewRevision[];
}

export interface DocumentProblem {
  path: string;
  reason: string;
}

/*
 * A location a conflicted document is known by is kept as a problem row whose
 * reason names the document. Such rows are records, not problems to show.
 */
const HOLD = "h:";

export const holdReason = (documentId: string) => `${HOLD}${documentId}`;

/** The document a row holds a location for, if it is such a row. */
export const heldDocument = ({ reason }: DocumentProblem) =>
  reason.startsWith(HOLD) ? reason.slice(HOLD.length) : undefined;

/**
 * A file outside every project can have a path too long for the index. The app
 * takes no path over this limit itself, so only what is shown is cut.
 */
function storablePath(path: string) {
  const bytes = Buffer.from(path);
  if (bytes.length <= MAX_PATH_BYTES) return path;
  // Not inside a character: skip back over its continuation bytes.
  let end = MAX_PATH_BYTES;
  while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString()}…`;
}

function toDocument(row: typeof documents.$inferSelect): DocumentRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    scope: row.projectId
      ? { kind: "project", projectId: row.projectId }
      : { kind: "owner" },
    path: row.path,
    frontMatterId: row.frontMatterId,
    kind: row.kind,
    title: row.title,
    status: row.status,
    currentRevision: row.currentRevision,
    indexState:
      row.indexedRevision === row.currentRevision
        ? "indexed"
        : row.failedRevision === row.currentRevision
          ? "failed"
          : "pending",
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Rows one statement inserts; PostgreSQL takes at most 65,535 parameters. */
const INSERT_ROWS = 1000;

export function createDocumentStore(db: Database) {
  return {
    async list(workspaceId: string): Promise<DocumentRecord[]> {
      const rows = await db
        .select()
        .from(documents)
        .where(eq(documents.workspaceId, workspaceId))
        .orderBy(asc(documents.path), asc(documents.id));
      return rows.map(toDocument);
    },

    async get(workspaceId: string, id: string): Promise<DocumentRecord | null> {
      const [row] = await db
        .select()
        .from(documents)
        .where(
          and(eq(documents.workspaceId, workspaceId), eq(documents.id, id)),
        );
      return row ? toDocument(row) : null;
    },

    /**
     * Documents searchable only in part, by the gap `replaceChunks` leaves.
     * A full index can also reach the limit, or pass it if it was made before
     * there was one.
     */
    async atChunkLimit(workspaceId: string): Promise<Set<string>> {
      const rows = await db
        .select({ id: documentChunks.documentId })
        .from(documentChunks)
        .innerJoin(documents, eq(documents.id, documentChunks.documentId))
        .where(
          and(
            eq(documents.workspaceId, workspaceId),
            eq(documentChunks.ordinal, MAX_CHUNKS),
            sql`not exists (select 1 from ${documentChunks} as before_gap
              where before_gap.document_id = ${documents.id}
              and before_gap.ordinal = ${MAX_CHUNKS - 1})`,
          ),
        );
      return new Set(rows.map((row) => row.id));
    },

    /** An active document of the owner or the project, or nothing. */
    async getReadable(
      workspaceId: string,
      projectId: string,
      id: string,
    ): Promise<DocumentRecord | null> {
      const [row] = await db
        .select()
        .from(documents)
        .where(
          and(readable(workspaceId, projectId, true), eq(documents.id, id)),
        );
      return row ? toDocument(row) : null;
    },

    /**
     * Replaces a document's chunks, unless it has meanwhile changed or stopped
     * being active. More chunks than the limit are cut there, and the last one
     * kept takes the next ordinal: the gap marks the index as partial.
     */
    async replaceChunks(
      document: Pick<DocumentRecord, "id" | "title" | "currentRevision">,
      chunks: readonly Chunk[],
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const [current] = await tx
          .select({ id: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.id, document.id),
              eq(documents.status, "active"),
              eq(documents.currentRevision, document.currentRevision),
              eq(documents.title, document.title),
            ),
          )
          .for("update");
        if (!current) return;
        await tx
          .delete(documentChunks)
          .where(eq(documentChunks.documentId, document.id));
        const cut = chunks.length > MAX_CHUNKS;
        const rows = chunks.slice(0, MAX_CHUNKS).map((chunk, index) => ({
          documentId: document.id,
          ordinal: cut && index === MAX_CHUNKS - 1 ? MAX_CHUNKS : index,
          revision: document.currentRevision,
          title: document.title,
          heading: chunk.heading,
          text: chunk.text,
          startOffset: chunk.start,
          endOffset: chunk.end,
        }));
        for (let from = 0; from < rows.length; from += INSERT_ROWS) {
          await tx
            .insert(documentChunks)
            .values(rows.slice(from, from + INSERT_ROWS));
        }
        await tx
          .update(documents)
          .set({
            indexedRevision: document.currentRevision,
            failedRevision: null,
          })
          .where(eq(documents.id, document.id));
      });
    },

    async indexFailed(id: string, revision: string): Promise<void> {
      await db
        .update(documents)
        .set({ failedRevision: revision })
        .where(eq(documents.id, id));
    },

    /**
     * Full-text search. Scope, status and current revision are conditions of
     * the query that ranks, so nothing else can take a place or be counted.
     */
    async search(
      workspaceId: string,
      request: SearchRequest,
    ): Promise<{ hits: SearchHit[]; total: number }> {
      const query = sql`websearch_to_tsquery('simple', ${request.query})`;
      const where = and(
        readable(workspaceId, request.projectId, request.includeOwner),
        sql`${documentChunks.search} @@ ${query}`,
      );
      const current = currentChunk();
      const score = sql<number>`ts_rank_cd(${documentChunks.search}, ${query})`;
      const hits = await db
        .select({
          documentId: documents.id,
          title: documents.title,
          path: documents.path,
          revision: documents.currentRevision,
          heading: documentChunks.heading,
          start: documentChunks.startOffset,
          end: documentChunks.endOffset,
          text: documentChunks.text,
          ordinal: documentChunks.ordinal,
          score: score.mapWith(Number),
        })
        .from(documentChunks)
        .innerJoin(documents, current)
        .where(where)
        .orderBy(desc(score), asc(documents.id), asc(documentChunks.ordinal))
        .limit(request.limit)
        .offset(request.offset);
      const [counted] = await db
        .select({ total: sql<number>`count(*)`.mapWith(Number) })
        .from(documentChunks)
        .innerJoin(documents, current)
        .where(where);
      return { hits, total: counted!.total };
    },

    /** Newest first. */
    async revisions(documentId: string): Promise<RevisionRecord[]> {
      const rows = await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, documentId))
        .orderBy(desc(documentRevisions.seq));
      return rows.map((row) => ({
        seq: row.seq,
        sha256: row.sha256,
        size: row.size,
        gitObjectId: row.gitObjectId,
        origin: row.origin,
        createdAt: row.createdAt.toISOString(),
      }));
    },

    /**
     * Creates or updates documents in one transaction. A revision equal to the
     * latest one is not appended again, so repeating a change adds nothing.
     */
    async apply(
      workspaceId: string,
      changes: readonly DocumentChange[],
    ): Promise<void> {
      if (changes.length === 0) return;
      await db.transaction(async (tx) => {
        // Release paths first, so documents can exchange them.
        for (const change of changes) {
          await tx
            .update(documents)
            .set({ status: "missing" })
            .where(
              and(
                eq(documents.workspaceId, workspaceId),
                eq(documents.id, change.id),
                eq(documents.status, "active"),
              ),
            );
        }
        for (const { revisions, scope, id, ...fields } of changes) {
          const [latest] = await tx
            .select()
            .from(documentRevisions)
            .where(eq(documentRevisions.documentId, id))
            .orderBy(desc(documentRevisions.seq))
            .limit(1);
          let seq = latest?.seq ?? 0;
          let sha256 = latest?.sha256;
          const added = revisions.filter((revision) => {
            if (revision.sha256 === sha256) return false;
            sha256 = revision.sha256;
            return true;
          });
          if (sha256 === undefined) throw new Error("A revision is required.");
          const values = {
            ...fields,
            currentRevision: sha256,
            updatedAt: new Date(),
          };
          await tx
            .insert(documents)
            .values({
              id,
              workspaceId,
              scope: scope.kind,
              projectId: scope.kind === "project" ? scope.projectId : null,
              ...values,
            })
            .onConflictDoUpdate({
              target: documents.id,
              set: values,
              setWhere: eq(documents.workspaceId, workspaceId),
            });
          for (const revision of added) {
            seq += 1;
            await tx
              .insert(documentRevisions)
              .values({ documentId: id, seq, ...revision });
          }
        }
      });
    },

    async listProblems(workspaceId: string): Promise<DocumentProblem[]> {
      return db
        .select({
          path: documentProblems.path,
          reason: documentProblems.reason,
        })
        .from(documentProblems)
        .where(eq(documentProblems.workspaceId, workspaceId))
        .orderBy(asc(documentProblems.path), asc(documentProblems.reason));
    },

    async replaceProblems(
      workspaceId: string,
      problems: readonly DocumentProblem[],
    ): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .delete(documentProblems)
          .where(eq(documentProblems.workspaceId, workspaceId));
        const unique = new Map(
          problems
            .map(({ path, reason }) => ({ path: storablePath(path), reason }))
            .map((p) => [`${p.path}\0${p.reason}`, p]),
        );
        const rows = [...unique.values()].map((p) => ({ workspaceId, ...p }));
        for (let from = 0; from < rows.length; from += INSERT_ROWS) {
          await tx
            .insert(documentProblems)
            .values(rows.slice(from, from + INSERT_ROWS));
        }
      });
    },
  };
}

export type DocumentStore = ReturnType<typeof createDocumentStore>;
