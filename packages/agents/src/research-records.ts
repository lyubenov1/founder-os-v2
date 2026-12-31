import { createHash } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import { foldName, frontMatterBlock } from "@founderos/knowledge";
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
  knowledgeProposalVersions: versions,
  knowledgeProposalEvents: events,
  runEvents,
  runs,
} = schema;

type Source = Database | Tx;

/**
 * The identity a create gives its new document. No other write uses it, so a
 * document that has it was made by this version.
 */
export function createdId(version: { proposalId: string; version: number }) {
  const hex = createHash("sha256")
    .update(`${version.proposalId}:${version.version}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A document without its front matter, which may be the owner's. */
export const documentBody = (content: string) =>
  content.slice(frontMatterBlock(content).length).replace(/^[\r\n]+/, "");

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
        // A later version is the owner's own work, wherever they put it.
        eq(events.version, 1),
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

/** How many finished runs planning looks back on. */
const MAX_PLANS = 5;

/**
 * What research asked whose assessment is in this document, newest first.
 * These lines were written before any search, so they hold no text from
 * outside.
 */
export async function researchedPlans(
  source: Source,
  projectId: string,
  documentId: string,
) {
  const plan = sql<string>`${runEvents.event}->'payload'->>'summary'`;
  const rows = await source
    .select({ plan, at: runs.createdAt })
    .from(runEvents)
    .innerJoin(runs, eq(runs.id, runEvents.runId))
    .innerJoin(proposals, eq(proposals.sourceRunId, runs.id))
    .innerJoin(events, eq(events.proposalId, proposals.id))
    .where(
      and(
        eq(runs.projectId, projectId),
        eq(proposals.automatic, true),
        eq(proposals.state, "applied"),
        eq(events.type, "applied"),
        eq(events.version, 1),
        eq(events.documentId, documentId),
        eq(runEvents.type, "tool.requested"),
        sql`${runEvents.event}->'payload'->>'toolName' = 'research_plan'`,
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runEvents.seq))
    .limit(MAX_PLANS);
  return rows.map((row) => ({
    date: row.at.toISOString().slice(0, 10),
    plan: row.plan,
  }));
}

/**
 * Whether the app made the document for research, also while the save is not
 * recorded yet, after a rename, and for one that is no longer the current one.
 */
export async function isResearchDocument(
  source: Source,
  projectId: string,
  document: { id: string; path: string },
) {
  const rows = await source
    .select({
      proposalId: versions.proposalId,
      version: versions.version,
      path: versions.path,
      mode: versions.mode,
      written: events.documentId,
    })
    .from(versions)
    .innerJoin(proposals, eq(proposals.id, versions.proposalId))
    .leftJoin(
      events,
      and(
        eq(events.proposalId, versions.proposalId),
        eq(events.version, versions.version),
        eq(events.type, "applied"),
      ),
    )
    .where(
      and(
        eq(proposals.projectId, projectId),
        eq(proposals.automatic, true),
        eq(versions.version, 1),
      ),
    );
  return rows.some(
    (row) =>
      row.written === document.id ||
      (row.mode === "create" &&
        (createdId(row) === document.id ||
          foldName(row.path) === foldName(document.path))),
  );
}

export type ResearchSave = {
  proposalId: string;
  state: string;
  /** The research document, once the app's own version was written to it. */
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
      and(
        eq(events.proposalId, proposals.id),
        eq(events.type, "applied"),
        eq(events.version, 1),
      ),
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
 * have says nothing. A word of four letters or more also finds its plural in s,
 * and the other way. Scope is a condition of the query that ranks.
 */
export async function matchingDocuments(
  source: Source,
  workspaceId: string,
  projectId: string,
  message: string,
  /** Whether a document may be added; others do not set the bar for it. */
  isOpen: (id: string) => boolean = () => true,
): Promise<string[]> {
  const found = await source.execute<{ id: string; score: number }>(sql`
    with scope as materialized (
      select ${documents.id} as id, ${documents.currentRevision} as revision
      from ${documents} where ${readable(workspaceId, projectId, false)}
    ), words as (
      select word, case when length(word) >= 4 and word ~ '^[[:alpha:]]+$'
        then to_tsquery('simple',
          word || '|' || word || 's|' || regexp_replace(word, 's$', ''))
        else plainto_tsquery('simple', word) end as query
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
  const open = found.rows.filter((row) => isOpen(row.id));
  // Far behind the best match is no match.
  const best = Number(open[0]?.score ?? 0);
  return open
    .filter((row) => Number(row.score) >= best / 4)
    .map((row) => row.id);
}
