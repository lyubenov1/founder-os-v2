import { schema, type Database } from "@founderos/database/connection";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "./conversations.js";
import { readable } from "./documents.js";

/*
 * The research document the app keeps in a project. Which document that is
 * follows from what the app itself wrote, never from a name or its text.
 */

const {
  documents,
  documentChunks,
  knowledgeProposals: proposals,
  knowledgeProposalEvents: events,
} = schema;

type Source = Database | Tx;

export type ResearchRecord = {
  documentId: string;
  /** Hashes of the texts the app wrote. Any other text has the owner's edits. */
  written: Set<string>;
};

/** The active document that research last wrote in the project, if any. */
export async function researchRecord(
  source: Source,
  projectId: string,
): Promise<ResearchRecord | null> {
  const rows = await source
    .select({ documentId: documents.id, sha256: events.resultSha256 })
    .from(events)
    .innerJoin(proposals, eq(proposals.id, events.proposalId))
    .innerJoin(documents, eq(documents.id, events.documentId))
    .where(
      and(
        eq(proposals.projectId, projectId),
        eq(proposals.automatic, true),
        eq(events.type, "applied"),
        eq(documents.projectId, projectId),
        eq(documents.status, "active"),
      ),
    )
    .orderBy(desc(events.id));
  const [latest] = rows;
  if (!latest) return null;
  return {
    documentId: latest.documentId,
    written: new Set(
      rows.flatMap((row) =>
        row.documentId === latest.documentId && row.sha256 ? [row.sha256] : [],
      ),
    ),
  };
}

export type ResearchSave = {
  proposalId: string;
  state: string;
  /** The document it was written to, once it was. */
  documentId: string | null;
};

/** What became of the assessments of these runs, by run. */
export async function researchSaves(
  source: Source,
  projectId: string,
  runIds: readonly string[],
) {
  if (runIds.length === 0) return new Map<string, ResearchSave>();
  const rows = await source
    .select({
      runId: proposals.sourceRunId,
      proposalId: proposals.id,
      state: proposals.state,
      documentId: events.documentId,
    })
    .from(proposals)
    .leftJoin(
      events,
      and(eq(events.proposalId, proposals.id), eq(events.type, "applied")),
    )
    .where(
      and(
        eq(proposals.projectId, projectId),
        eq(proposals.automatic, true),
        inArray(proposals.sourceRunId, [...runIds]),
      ),
    );
  return new Map(
    rows.map(({ runId, ...save }): [string, ResearchSave] => [runId!, save]),
  );
}

/** Words of a message that a search looks for, and how much text they come from. */
const MAX_WORDS = 200;
const MAX_MATCHED_CHARS = 8_000;

/**
 * The project's documents that share telling words with a message, best first.
 * A word counts for more the fewer documents have it, and one that nearly all
 * have says nothing. Scope is a condition of the query that ranks.
 */
export async function matchingDocuments(
  source: Source,
  workspaceId: string,
  projectId: string,
  message: string,
): Promise<string[]> {
  const found = await source.execute<{ id: string; score: number }>(sql`
    with scope as materialized (
      select ${documents.id} as id, ${documents.currentRevision} as revision
      from ${documents} where ${readable(workspaceId, projectId, false)}
    ), words as (
      select word, plainto_tsquery('simple', word) as query
      from (select distinct unnest(tsvector_to_array(
        to_tsvector('simple', ${message.slice(0, MAX_MATCHED_CHARS)}::text))) as word) as all_words
      where length(word) >= 3 order by length(word) desc, word limit ${MAX_WORDS}
    ), hits as (
      select distinct words.word, scope.id
      from words
      join ${documentChunks} on ${documentChunks.search} @@ words.query
      join scope on scope.id = ${documentChunks.documentId}
        and scope.revision = ${documentChunks.revision}
    ), known as (
      select hits.word, count(*) as having_it, (select count(*) from scope) as total
      from hits group by hits.word
    )
    select hits.id, sum(ln((known.total + 1.0) / known.having_it))::float8 as score
    from hits join known using (word)
    group by hits.id
    having bool_or(length(hits.word) >= 4
      and (known.total <= 3 or known.having_it <= 0.8 * known.total))
    order by score desc, hits.id
  `);
  // Far behind the best match is no match.
  const best = Number(found.rows[0]?.score ?? 0);
  return found.rows
    .filter((row) => Number(row.score) >= best / 4)
    .map((row) => row.id);
}
