import { createHash } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import {
  currentChunk,
  readable,
  type DocumentStore,
  type SearchHit,
  type SearchRequest,
} from "./documents.js";
import {
  embedChecked,
  EmbeddingError,
  type EmbeddingProfile,
  type EmbeddingSetting,
} from "./embeddings.js";

/*
 * Ranking by words and by meaning, fused. Whenever meaning cannot be used for
 * the whole of what is searched, the answer is text search and says why.
 */

const { documents, documentChunks, embeddingProfiles, chunkEmbeddings } =
  schema;

const CANDIDATES = 100;
const RRF_K = 60;
const BATCH = 16;
/** How much of a text is compared, and how many documents that gives. */
const MAX_NEAR_CHARS = 2_000;
const MAX_NEAR = 3;

export type SemanticReason =
  | "not_configured"
  | "invalid_configuration"
  | "unreachable"
  | "rejected"
  | "invalid_response"
  | "wrong_dimension"
  | "partly_indexed";

export type Signal = "text" | "meaning";
export type RankedHit = SearchHit & { by: Signal[] };

export interface SearchAnswer {
  mode: "text" | "hybrid";
  reason: SemanticReason | null;
  /**
   * Chunks of the searched documents: how many have a vector, and how many the
   * service refused. The latter are found by words only.
   */
  embeddings: { embedded: number; total: number; refused: number } | null;
  hits: RankedHit[];
  total: number;
}

/** What is embedded: the words text search would match. */
const embeddedText = (chunk: {
  title: string;
  heading: string;
  text: string;
}) => [chunk.title, chunk.heading, chunk.text].filter(Boolean).join("\n");

export function createEmbeddingStore(db: Database) {
  const vectorOf = (profileId: string) =>
    and(
      eq(chunkEmbeddings.profileId, profileId),
      eq(chunkEmbeddings.documentId, documentChunks.documentId),
      eq(chunkEmbeddings.ordinal, documentChunks.ordinal),
    );

  const chunk = {
    documentId: documentChunks.documentId,
    ordinal: documentChunks.ordinal,
    title: documentChunks.title,
    heading: documentChunks.heading,
    text: documentChunks.text,
  };

  return {
    async profileId(profile: EmbeddingProfile): Promise<string> {
      await db
        .insert(embeddingProfiles)
        // Required columns that nothing reads.
        .values({ ...profile, licence: "unspecified", sizeBytes: 0 })
        .onConflictDoNothing();
      const [row] = await db
        .select({ id: embeddingProfiles.id })
        .from(embeddingProfiles)
        .where(
          and(
            eq(embeddingProfiles.providerKind, profile.providerKind),
            eq(embeddingProfiles.modelId, profile.modelId),
            eq(embeddingProfiles.version, profile.version),
            eq(embeddingProfiles.dimension, profile.dimension),
          ),
        );
      return row!.id;
    },

    /**
     * The next chunks, after `after`, of active documents that have no vector
     * of this profile.
     */
    async pending(
      workspaceId: string,
      profileId: string,
      after?: { documentId: string; ordinal: number },
    ) {
      return db
        .select(chunk)
        .from(documentChunks)
        .innerJoin(documents, currentChunk())
        .leftJoin(chunkEmbeddings, vectorOf(profileId))
        .where(
          and(
            eq(documents.workspaceId, workspaceId),
            eq(documents.status, "active"),
            isNull(chunkEmbeddings.profileId),
            after &&
              or(
                gt(documentChunks.documentId, after.documentId),
                and(
                  eq(documentChunks.documentId, after.documentId),
                  gt(documentChunks.ordinal, after.ordinal),
                ),
              ),
          ),
        )
        .orderBy(asc(documentChunks.documentId), asc(documentChunks.ordinal))
        .limit(BATCH);
    },

    /** Stores a vector only if the chunk still holds the embedded text. */
    async save(
      profileId: string,
      dimension: number,
      chunk: Awaited<ReturnType<typeof this.pending>>[number],
      vector: number[],
    ): Promise<void> {
      await db.execute(sql`
        INSERT INTO ${chunkEmbeddings}
          (profile_id, dimension, document_id, ordinal, embedding)
        SELECT ${profileId}, ${dimension}, document_id, ordinal,
          ${JSON.stringify(vector)}::vector
        FROM ${documentChunks}
        WHERE document_id = ${chunk.documentId} AND ordinal = ${chunk.ordinal}
          AND title = ${chunk.title} AND heading = ${chunk.heading}
          AND text = ${chunk.text}
        FOR KEY SHARE
        ON CONFLICT DO NOTHING
      `);
    },

    async progress(
      workspaceId: string,
      profileId: string,
      request: SearchRequest,
    ) {
      const [row] = await db
        .select({
          total: sql<number>`count(*)`.mapWith(Number),
          embedded: sql<number>`count(${chunkEmbeddings.profileId})`.mapWith(
            Number,
          ),
        })
        .from(documentChunks)
        .innerJoin(documents, currentChunk())
        .leftJoin(chunkEmbeddings, vectorOf(profileId))
        .where(readable(workspaceId, request.projectId, request.includeOwner));
      return row!;
    },

    /** The searched chunks that have no vector of this profile. */
    async missing(
      workspaceId: string,
      profileId: string,
      request: SearchRequest,
    ) {
      return db
        .select(chunk)
        .from(documentChunks)
        .innerJoin(documents, currentChunk())
        .leftJoin(chunkEmbeddings, vectorOf(profileId))
        .where(
          and(
            readable(workspaceId, request.projectId, request.includeOwner),
            isNull(chunkEmbeddings.profileId),
          ),
        );
    },

    /** The nearest chunks. Scope is a condition of the ranked query itself. */
    async nearest(
      workspaceId: string,
      profileId: string,
      request: SearchRequest,
      vector: number[],
    ): Promise<SearchHit[]> {
      const distance = sql<number>`${chunkEmbeddings.embedding} <=> ${JSON.stringify(vector)}::vector`;
      return db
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
          score: sql<number>`1 - (${distance})`.mapWith(Number),
        })
        .from(documentChunks)
        .innerJoin(documents, currentChunk())
        .innerJoin(chunkEmbeddings, vectorOf(profileId))
        .where(readable(workspaceId, request.projectId, request.includeOwner))
        .orderBy(distance, asc(documents.id), asc(documentChunks.ordinal))
        .limit(CANDIDATES);
    },
  };
}

export type EmbeddingStore = ReturnType<typeof createEmbeddingStore>;

/** Reciprocal rank fusion, then neighbouring chunks of a document as one. */
export function fuse(text: SearchHit[], meaning: SearchHit[]): RankedHit[] {
  const found = new Map<string, RankedHit>();
  for (const [signal, list] of [
    ["text", text],
    ["meaning", meaning],
  ] as const) {
    for (const [rank, hit] of list.entries()) {
      const key = `${hit.documentId}:${hit.ordinal}`;
      const entry = found.get(key) ?? { ...hit, score: 0, by: [] };
      entry.score += 1 / (RRF_K + rank + 1);
      entry.by.push(signal);
      found.set(key, entry);
    }
  }
  const ordered = [...found.values()].sort(
    (a, b) => a.documentId.localeCompare(b.documentId) || a.ordinal - b.ordinal,
  );
  const merged: RankedHit[] = [];
  let last = -2;
  for (const hit of ordered) {
    const open = merged.at(-1);
    if (open?.documentId === hit.documentId && hit.ordinal === last + 1) {
      open.text +=
        hit.start <= open.end
          ? hit.text.slice(open.end - hit.start)
          : `\n\n${hit.text}`;
      open.end = Math.max(open.end, hit.end);
      open.score = Math.max(open.score, hit.score);
      open.by = [...new Set([...open.by, ...hit.by])];
    } else {
      merged.push({ ...hit });
    }
    last = hit.ordinal;
  }
  return merged.sort(
    (a, b) =>
      b.score - a.score ||
      a.documentId.localeCompare(b.documentId) ||
      a.ordinal - b.ordinal,
  );
}

export function createSemanticSearch(options: {
  documents: Pick<DocumentStore, "search">;
  embeddings: EmbeddingStore;
  setting: EmbeddingSetting;
}) {
  const { embeddings, setting } = options;
  let running: Promise<void> | undefined;

  /*
   * Chunks the service would not embed. Kept in memory, so they are tried once
   * more after a restart, and again as soon as their text changes.
   */
  const refused = new Set<string>();
  type Chunk = Awaited<ReturnType<EmbeddingStore["pending"]>>[number];
  const keyOf = (profileId: string, chunk: Chunk) =>
    [
      profileId,
      chunk.documentId,
      chunk.ordinal,
      createHash("sha256").update(embeddedText(chunk)).digest("hex"),
    ].join(" ");

  const isRefusal = (error: unknown) =>
    error instanceof EmbeddingError &&
    (error.reason === "rejected" || error.reason === "invalid_response");

  async function indexAll(workspaceId: string) {
    if (setting.status !== "configured") return;
    const { embedder } = setting;
    const profileId = await embeddings.profileId(embedder.profile);
    const store = async (chunks: Chunk[]) => {
      const vectors = await embedChecked(embedder, chunks.map(embeddedText));
      for (const [index, chunk] of chunks.entries()) {
        await embeddings.save(
          profileId,
          embedder.profile.dimension,
          chunk,
          vectors[index]!,
        );
      }
    };
    // Moves forward only, so no batch comes round again in one run.
    let after: Chunk | undefined;
    for (;;) {
      const next = await embeddings.pending(workspaceId, profileId, after);
      if (next.length === 0) return;
      after = next.at(-1);
      const chunks = next.filter((c) => !refused.has(keyOf(profileId, c)));
      if (chunks.length === 0) continue;
      try {
        await store(chunks);
      } catch (error) {
        if (!isRefusal(error)) throw error;
        for (const chunk of chunks) {
          try {
            await store([chunk]);
          } catch (single) {
            if (!isRefusal(single)) throw single;
            // A service that refuses everything is broken, not picky.
            await embedChecked(embedder, ["test"]);
            refused.add(keyOf(profileId, chunk));
          }
        }
      }
    }
  }

  /** Embeds what is missing. One run at a time; a failure waits for the next. */
  function index(workspaceId: string) {
    running ??= indexAll(workspaceId)
      .catch((error: unknown) => {
        if (!(error instanceof EmbeddingError)) throw error;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  }

  async function textOnly(
    workspaceId: string,
    request: SearchRequest,
    reason: SemanticReason,
    progress: SearchAnswer["embeddings"] = null,
  ): Promise<SearchAnswer> {
    const { hits, total } = await options.documents.search(
      workspaceId,
      request,
    );
    return {
      mode: "text",
      reason,
      embeddings: progress,
      hits: hits.map((hit) => ({ ...hit, by: ["text"] })),
      total,
    };
  }

  async function search(
    workspaceId: string,
    request: SearchRequest,
  ): Promise<SearchAnswer> {
    if (setting.status !== "configured") {
      return textOnly(workspaceId, request, setting.status);
    }
    const { embedder } = setting;
    const profileId = await embeddings.profileId(embedder.profile);
    const counted = await embeddings.progress(workspaceId, profileId, request);
    const skipped =
      refused.size > 0 && counted.embedded < counted.total
        ? (await embeddings.missing(workspaceId, profileId, request)).filter(
            (chunk) => refused.has(keyOf(profileId, chunk)),
          ).length
        : 0;
    const progress = { ...counted, refused: skipped };
    let vector: number[];
    try {
      [vector] = (await embedChecked(embedder, [request.query])) as [number[]];
    } catch (error) {
      if (!(error instanceof EmbeddingError)) throw error;
      return textOnly(workspaceId, request, error.reason, progress);
    }
    if (progress.embedded + progress.refused < progress.total) {
      void index(workspaceId).catch(() => {
        // The next search or scan tries again.
      });
      return textOnly(workspaceId, request, "partly_indexed", progress);
    }
    const { hits: text } = await options.documents.search(workspaceId, {
      ...request,
      limit: CANDIDATES,
      offset: 0,
    });
    const all = fuse(
      text,
      await embeddings.nearest(workspaceId, profileId, request, vector),
    );
    return {
      mode: "hybrid",
      reason: null,
      embeddings: progress,
      hits: all.slice(request.offset, request.offset + request.limit),
      total: all.length,
    };
  }

  /**
   * The documents of the project nearest to a text in meaning, or none when
   * meaning cannot be used for all of them.
   */
  async function near(workspaceId: string, projectId: string, text: string) {
    if (setting.status !== "configured") return [];
    const { hits, mode } = await search(workspaceId, {
      projectId,
      includeOwner: false,
      query: text.slice(0, MAX_NEAR_CHARS),
      limit: CANDIDATES,
      offset: 0,
    });
    if (mode !== "hybrid") return [];
    const found = hits.filter((hit) => hit.by.includes("meaning"));
    return [...new Set(found.map((hit) => hit.documentId))].slice(0, MAX_NEAR);
  }

  return { search, index, near };
}

export type SemanticSearch = ReturnType<typeof createSemanticSearch>;
