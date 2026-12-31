import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { schema, type Database } from "@founderos/database/connection";
import {
  classifyPath,
  foldName,
  isKnowledgeError,
  MAX_FILE_BYTES,
  OWNER_PROFILE_PATH,
  PROJECT_KNOWN_FILES,
} from "@founderos/knowledge";
import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { DocumentService, EditOutcome } from "./document-service.js";
import type { DocumentRecord, DocumentStore } from "./documents.js";
import {
  applyChange,
  countPassage,
  matchEndings,
  textHash,
  type ChangeMode,
} from "./knowledge-change.js";
import {
  createRecordReader,
  type RecordKind,
  type RecordRef,
} from "./knowledge-records.js";
import { RESEARCH_AGENT_VERSION } from "./conversations.js";
import { createdId, documentBody, researchRecord } from "./research-records.js";
import { causeCode } from "./sql-state.js";

/*
 * Reviewed changes to project documents and the owner profile. Nothing is
 * written without an approval bound to one version: its text, target and the
 * target's revision. Documents are written only through the document service,
 * so the file comes first and history is kept.
 */

const {
  knowledgeProposals: proposals,
  knowledgeProposalVersions: versions,
  knowledgeProposalEvents: events,
  messages,
  conversations,
  projects,
  runs,
} = schema;

export const PROPOSAL_STATES = [
  "proposed",
  "rejected",
  "approved",
  "applied",
  "conflicted",
  "undone",
] as const;
export const PROPOSAL_KINDS = [
  "fact",
  "research_note",
  "preference",
  "strategy",
] as const;

export type ProposalState = (typeof PROPOSAL_STATES)[number];
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export type ProposalSource =
  | { messageId: string }
  | { documentId: string; sha256: string }
  /** The hash is of the record's text as the owner was shown it. */
  | (RecordRef & { sha256: string });

export type ProposalTarget =
  | { scope: "project" | "owner"; mode: "create"; path: string; title: string }
  | { scope: "project" | "owner"; mode: "append"; documentId: string }
  | {
      scope: "project" | "owner";
      mode: "replace";
      documentId: string;
      passage: string;
    };

export type ProposalDraft = {
  text: string;
  kind: ProposalKind;
  reason: string;
  target: ProposalTarget;
};

/** What the owner was shown, sent back with a decision. */
export type ReviewBinding = {
  version: number;
  textSha256: string;
  path: string;
  expectedRevision: string | null;
};

export type ProposalRefusal =
  | "not_found"
  | "source_unavailable"
  | "text_not_in_source"
  | "invalid_target"
  | "target_unavailable"
  | "passage_not_unique"
  | "label_hidden"
  | "folder_missing"
  | "too_large"
  | "invalid_utf8"
  | "exists"
  | "review_outdated"
  | "conflicted"
  | "wrong_state"
  | "request_changed"
  | "changed_since"
  | "write_failed";

export type ProposalOutcome =
  | { ok: true; id: string; state: ProposalState }
  | { ok: false; code: ProposalRefusal };

/** Where research is saved; a number follows when the name is taken. */
const RESEARCH_TITLE = "Research assessment";
const researchPath = (number: number) =>
  `knowledge/research-assessment${number > 1 ? `-${number}` : ""}.md`;
const MAX_RESEARCH_PATHS = 20;

const refuse = (code: ProposalRefusal) => ({ ok: false as const, code });

/** The path in the workspace of a document to be created. */
const targetPath = (
  projectId: string,
  target: Extract<ProposalTarget, { mode: "create" }>,
) =>
  target.scope === "owner"
    ? OWNER_PROFILE_PATH
    : `projects/${projectId}/${target.path}`;

type ProposalRow = typeof proposals.$inferSelect;
type VersionRow = typeof versions.$inferSelect;
type EventType = (typeof events.$inferInsert)["type"];

export function createKnowledgeService(options: {
  db: Database;
  workspaceId: string;
  workspaceDir: string;
  documents: DocumentService;
  store: DocumentStore;
  /** What the chat applies to a reply before showing it. */
  redact: (text: string) => string;
}) {
  const { db, workspaceId, documents, store } = options;
  const readRecord = createRecordReader(db, workspaceId);

  const recordOf = (proposal: {
    sourceKind?: string | null;
    sourceRecordId?: string | null;
    sourceRecordSeq?: number | null;
  }): RecordRef | null =>
    proposal.sourceRecordId
      ? {
          record: proposal.sourceKind as RecordKind,
          id: proposal.sourceRecordId,
          seq: proposal.sourceRecordSeq ?? undefined,
        }
      : null;

  /**
   * One decision at a time, across the web app and the worker, so that neither
   * an edit nor a rejection can cross an approval and its write. Every write of
   * a document takes this lock too, and may do so inside `exclusively`. It has
   * to be the lock of this very service: the web build can hold the module of
   * the lock twice, and each copy would wait for the other.
   */
  const { exclusively } = documents;

  async function load(projectId: string, id: string) {
    const [row] = await db
      .select({ proposal: proposals, current: versions })
      .from(proposals)
      .innerJoin(
        versions,
        and(
          eq(versions.proposalId, proposals.id),
          eq(versions.version, proposals.version),
        ),
      )
      .where(and(eq(proposals.id, id), eq(proposals.projectId, projectId)));
    return row ?? null;
  }

  /** Whether research ran in a conversation, so its replies may hold its findings. */
  async function researched(conversationId: string) {
    const [run] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.conversationId, conversationId),
          eq(runs.agentVersionId, RESEARCH_AGENT_VERSION),
        ),
      )
      .limit(1);
    return run !== undefined;
  }

  /** The text a proposal may quote, and whose words it is. */
  async function source(
    projectId: string,
    from:
      | { messageId: string }
      | { documentId: string; sha256: string }
      | RecordRef,
  ) {
    if ("record" in from) {
      const found = await readRecord(projectId, from);
      return (
        found && {
          text: found.text,
          author: found.model ? "model" : "owner",
          runId: found.runId,
          label: found.label,
          outside: found.outside,
          sha256: found.sha256,
        }
      );
    }
    if ("messageId" in from) {
      const [row] = await db
        .select({ message: messages, signalId: conversations.signalId })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(
          and(
            eq(messages.id, from.messageId),
            eq(conversations.projectId, projectId),
            eq(messages.status, "completed"),
            inArray(messages.role, ["user", "assistant"]),
          ),
        );
      if (!row) return null;
      const model = row.message.role === "assistant";
      const [run] = await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          eq(
            model ? runs.assistantMessageId : runs.userMessageId,
            row.message.id,
          ),
        );
      return {
        // Only what the chat shows can be read or quoted.
        text: model ? options.redact(row.message.content) : row.message.content,
        author: model ? "model" : "owner",
        runId: run?.id ?? null,
        label: model ? "Assistant message" : "Your message",
        outside:
          row.signalId !== null ||
          (model && (await researched(row.message.conversationId))),
      };
    }
    const found = await documents.read(from.documentId, projectId, from.sha256);
    if (found?.document.scope.kind !== "project") return null;
    return {
      text: found.content,
      author: "owner",
      runId: null,
      label: found.document.title,
      outside: false,
    };
  }

  /**
   * The initial project's path a preference file may be a copy of. No copy is
   * recorded, so another project's preference file always counts as one.
   */
  async function copiedFrom({ scope, path }: DocumentRecord) {
    if (scope.kind !== "project") return undefined;
    const own = `projects/${scope.projectId}/`;
    const file = PROJECT_KNOWN_FILES.find(
      (name) => foldName(path) === foldName(own + name),
    );
    if (!file) return undefined;
    const [initial] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.workspaceId, workspaceId), projects.isInitial));
    if (!initial || initial.id === scope.projectId) return undefined;
    return `projects/${initial.id}/${file}`;
  }

  /**
   * The labels carried by approved or applied changes that ever targeted a
   * document, or one it may be a copy of. Approval counts, so a write that was
   * never recorded is covered.
   */
  async function received(
    documentId: string,
  ): Promise<{ model: boolean; outside: boolean }> {
    const document = await store.get(workspaceId, documentId);
    const path = document && (await copiedFrom(document));
    const source =
      path &&
      (await store.list(workspaceId)).find(
        (d) => foldName(d.path) === foldName(path),
      );
    const copied = source ? await received(source.id) : null;
    const hashes = (await store.revisions(documentId)).map((r) => r.sha256);
    const rows = await db
      .select({ author: versions.author, outside: versions.outside })
      .from(events)
      .innerJoin(
        versions,
        and(
          eq(versions.proposalId, events.proposalId),
          eq(versions.version, events.version),
        ),
      )
      .where(
        and(
          or(eq(versions.author, "model"), eq(versions.outside, true)),
          inArray(events.type, ["approved", "applied"]),
          or(
            eq(versions.documentId, documentId),
            eq(events.documentId, documentId),
            document ? eq(versions.path, document.path) : undefined,
            // The source may have moved since.
            path ? eq(versions.path, path) : undefined,
            hashes.length > 0
              ? inArray(events.resultSha256, hashes)
              : undefined,
          ),
        ),
      );
    return {
      model: !!copied?.model || rows.some((row) => row.author === "model"),
      outside: !!copied?.outside || rows.some((row) => row.outside),
    };
  }

  /**
   * Both labels of a proposal's text, as of now. It is the owner's only from
   * their own message, from a record that rests on no accepted reply, or from a
   * document that never received model text; a document keeps what it received
   * from a captured signal too. A chat message is judged by its role, and by
   * whether its conversation was started from a signal, or for a reply had web
   * research, so a reply elsewhere that quotes such text has the model label
   * but not the other. `earlier`
   * labels are never dropped.
   */
  async function classify(
    projectId: string,
    proposal: {
      sourceMessageId: string | null;
      sourceDocumentId: string | null;
      sourceRecordId?: string | null;
      sourceKind?: string | null;
      sourceRecordSeq?: number | null;
    },
    earlier?: { author: string; outside: boolean },
  ): Promise<{ author: "owner" | "model"; outside: boolean }> {
    let model: boolean;
    let outside: boolean;
    const ref = recordOf(proposal);
    if (ref) {
      const found = await readRecord(projectId, ref);
      model = found?.model === true;
      outside = found?.outside === true;
    } else if (proposal.sourceDocumentId) {
      ({ model, outside } = await received(proposal.sourceDocumentId));
    } else {
      const [row] = await db
        .select({
          role: messages.role,
          signalId: conversations.signalId,
          conversationId: messages.conversationId,
        })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(
          and(
            eq(messages.id, proposal.sourceMessageId!),
            eq(conversations.projectId, projectId),
          ),
        );
      model = row?.role !== "user";
      outside =
        !!row?.signalId ||
        (!!row && model && (await researched(row.conversationId)));
    }
    return {
      author: model || earlier?.author === "model" ? "model" : "owner",
      outside: outside || earlier?.outside === true,
    };
  }

  /** Why the changed document could never be written, if so. */
  async function unwritable(
    content: string | null,
    fields: { mode: string; path: string },
  ): Promise<ProposalRefusal | null> {
    if (content === null) return "label_hidden";
    if (/\p{Cs}/u.test(content)) return "invalid_utf8";
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) return "too_large";
    // The app creates the project's own folders, but none below them.
    if (fields.mode === "create" && fields.path.split("/").length > 4) {
      const parent = await lstat(
        join(options.workspaceDir, dirname(fields.path)),
      ).catch(() => null);
      if (!parent?.isDirectory()) return "folder_missing";
    }
    return null;
  }

  /** The target and text of a version, checked to be writable. */
  async function prepare(
    projectId: string,
    origin: { sourceDocumentId: string | null; automatic: boolean },
    draft: ProposalDraft,
    { author, outside }: { author: "owner" | "model"; outside: boolean },
  ) {
    const target = await resolveTarget(projectId, origin, draft.target);
    if (!target.ok) return target;
    const text = matchEndings(target.before, draft.text);
    const content = applyChange(target.before, {
      ...target.fields,
      text,
      unverified: author === "model",
      outside,
      research: origin.automatic,
    });
    const problem = await unwritable(content, target.fields);
    if (problem) return refuse(problem);
    return {
      ok: true as const,
      values: {
        author,
        outside,
        text,
        textSha256: textHash(text),
        kind: draft.kind,
        reason: draft.reason,
        ...target.fields,
      },
    };
  }

  async function documentAt(path: string) {
    const key = foldName(path);
    return (await store.list(workspaceId)).find(
      (document) => foldName(document.path) === key,
    );
  }

  /** The target as it is now, ready to be stored in a version. */
  async function resolveTarget(
    projectId: string,
    proposal: { sourceDocumentId: string | null },
    target: ProposalTarget,
  ) {
    const shared = target.scope === "owner";
    if (shared && !proposal.sourceDocumentId) return refuse("invalid_target");
    await documents.reconcile();
    if (target.mode === "create") {
      const path = targetPath(projectId, target);
      const scope = classifyPath(path);
      if (
        scope === "unassigned" ||
        scope.kind !== target.scope ||
        (scope.kind === "project" && scope.projectId !== projectId)
      )
        return refuse("invalid_target");
      if (await documentAt(path)) return refuse("exists");
      return {
        ok: true as const,
        before: "",
        fields: {
          mode: target.mode,
          scope: target.scope,
          path,
          title: target.title,
          documentId: null,
          passage: null,
          expectedRevision: null,
        },
      };
    }
    const found = await documents.open(target.documentId, projectId);
    if (!found || found.document.scope.kind !== target.scope)
      return refuse("target_unavailable");
    const passage =
      target.mode === "replace"
        ? matchEndings(found.content, target.passage)
        : null;
    if (passage !== null && countPassage(found.content, passage) !== 1)
      return refuse("passage_not_unique");
    return {
      ok: true as const,
      before: found.content,
      fields: {
        mode: target.mode as ChangeMode,
        scope: target.scope,
        path: found.document.path,
        title: found.document.title,
        documentId: found.document.id,
        passage,
        expectedRevision: found.document.currentRevision,
      },
    };
  }

  /** Until the owner edits it. Then it is a proposal like any other. */
  const isAutomatic = (
    proposal: Pick<ProposalRow, "automatic">,
    { version }: Pick<VersionRow, "version">,
  ) => proposal.automatic && version === 1;

  const after = (
    proposal: Pick<ProposalRow, "automatic">,
    version: VersionRow,
    before: string,
  ) =>
    applyChange(before, {
      mode: version.mode as ChangeMode,
      text: version.text,
      title: version.title,
      passage: version.passage,
      unverified: version.author === "model",
      outside: version.outside,
      research: isAutomatic(proposal, version),
    });

  /** The text of the revision a version was written against. */
  async function baseText(projectId: string, version: VersionRow) {
    if (!version.documentId) return "";
    const found = await documents.read(
      version.documentId,
      projectId,
      version.expectedRevision!,
    );
    return found?.content ?? null;
  }

  async function record(
    proposal: ProposalRow,
    from: ProposalState,
    to: ProposalState,
    type: EventType,
    extra: {
      note?: string;
      resultSha256?: string;
      documentId?: string | null;
      baseSeq?: number;
    } = {},
  ): Promise<ProposalOutcome> {
    const done = await db.transaction(async (tx) => {
      const moved = await tx
        .update(proposals)
        .set({ state: to })
        .where(
          and(
            eq(proposals.id, proposal.id),
            eq(proposals.version, proposal.version),
            eq(proposals.state, from),
          ),
        )
        .returning({ id: proposals.id });
      if (moved.length === 0) return false;
      await tx.insert(events).values({
        proposalId: proposal.id,
        version: proposal.version,
        type,
        ...extra,
      });
      return true;
    });
    return done
      ? { ok: true, id: proposal.id, state: to }
      : refuse("wrong_state");
  }

  async function lastEvent(proposalId: string, type: EventType) {
    const [row] = await db
      .select()
      .from(events)
      .where(and(eq(events.proposalId, proposalId), eq(events.type, type)))
      .orderBy(desc(events.id))
      .limit(1);
    return row ?? null;
  }

  /**
   * The document that received the approved result, only when that is proven:
   * the append or replace target in a revision after the approval, or the new
   * document this version creates, still at its approved path. Anything else,
   * however alike, was not recorded as written by this proposal.
   */
  async function written(
    proposal: ProposalRow,
    version: VersionRow,
    approval: typeof events.$inferSelect,
  ) {
    const document = await store.get(
      workspaceId,
      version.documentId ?? createdId(version),
    );
    if (!document) {
      // A crash can leave the file alone, without the identity. That it was
      // ours cannot be shown, except for an assessment of the app that is
      // there to the letter: no one had been shown its text to put there.
      if (version.documentId || !isAutomatic(proposal, version)) return null;
      const there = await documentAt(version.path);
      return there?.status === "active" &&
        there.currentRevision === approval.resultSha256
        ? there
        : null;
    }
    // The path also pins the project.
    if (
      !version.documentId &&
      foldName(document.path) !== foldName(version.path)
    )
      return null;
    const after = version.documentId ? approval.baseSeq! : 0;
    return (await store.revisions(document.id)).some(
      (revision) =>
        revision.seq > after && revision.sha256 === approval.resultSha256,
    )
      ? document
      : null;
  }

  async function write(
    projectId: string,
    version: VersionRow,
    content: string,
  ): Promise<EditOutcome> {
    if (version.documentId) {
      return documents.save({
        id: version.documentId,
        projectId,
        content,
        expectedRevision: version.expectedRevision!,
        expectedPath: version.path,
      });
    }
    return documents.create({
      id: createdId(version),
      projectId,
      scope: version.scope,
      path:
        version.scope === "owner"
          ? version.path
          : version.path.slice(`projects/${projectId}/`.length),
      content,
    });
  }

  async function carryOut(
    projectId: string,
    proposal: ProposalRow,
    version: VersionRow,
  ): Promise<ProposalOutcome> {
    const approval = await lastEvent(proposal.id, "approved");
    const result = approval!.resultSha256!;
    const applied = (document: DocumentRecord) =>
      record(proposal, "approved", "applied", "applied", {
        resultSha256: result,
        documentId: document.id,
        ...(document.currentRevision !== result && { note: "later_changed" }),
      });
    const conflict = async (note: string) => {
      await record(proposal, "approved", "conflicted", "conflicted", { note });
      return refuse("conflicted");
    };
    const failed = async () => {
      await record(proposal, "approved", "approved", "apply_failed", {
        note: "The document could not be written.",
      });
      return refuse("write_failed");
    };
    try {
      await documents.reconcile();
      const done = await written(proposal, version, approval!);
      if (done) return await applied(done);
      // A renamed target is not the destination that was approved.
      if (version.documentId) {
        const now = await store.get(workspaceId, version.documentId);
        if (now?.path !== version.path) return await conflict("target_moved");
      }
      // Also a file of an unrecorded write that is not shown to be ours.
      if (!version.documentId) {
        if (await documentAt(version.path)) return await conflict("path_taken");
        if (await store.get(workspaceId, createdId(version)))
          return await conflict("created_moved");
      }
      const before = await baseText(projectId, version);
      const content = before === null ? null : after(proposal, version, before);
      if (content === null || textHash(content) !== result)
        return await conflict("target_unavailable");
      const outcome = await write(projectId, version, content);
      if (outcome.status === "saved") return await applied(outcome.document);
      const raced = await written(proposal, version, approval!);
      if (raced) return await applied(raced);
      if (outcome.status === "stale") return await conflict("target_changed");
      return await conflict(
        version.documentId && outcome.status === "conflict"
          ? "target_moved"
          : "target_unavailable",
      );
    } catch (error) {
      // The write may or may not have landed; a retry finds out by hash.
      if (!(isKnowledgeError(error) && error.code === "busy"))
        console.error("Applying a reviewed change failed.", causeCode(error));
      return failed();
    }
  }

  /** Adds the next version, unless the proposal moved meanwhile. */
  async function addVersion(
    proposal: ProposalRow,
    values: Omit<
      typeof versions.$inferInsert,
      "proposalId" | "version" | "createdAt"
    >,
  ): Promise<ProposalOutcome> {
    const { id, version, state } = proposal;
    const done = await db.transaction(async (tx) => {
      const moved = await tx
        .update(proposals)
        .set({ version: version + 1, state: "proposed" })
        .where(
          and(
            eq(proposals.id, id),
            eq(proposals.version, version),
            eq(proposals.state, state),
          ),
        )
        .returning({ id: proposals.id });
      if (moved.length === 0) return false;
      await tx
        .insert(versions)
        .values({ ...values, proposalId: id, version: version + 1 });
      return true;
    });
    return done ? { ok: true, id, state: "proposed" } : refuse("wrong_state");
  }

  /**
   * The answer to a request whose ID is already used: the proposal it made,
   * or a refusal if the request is not the one that made it.
   */
  async function repeated(
    projectId: string,
    input: ProposalDraft & { id: string; source: ProposalSource },
  ): Promise<ProposalOutcome | null> {
    const [row] = await db
      .select({ proposal: proposals, first: versions })
      .from(proposals)
      .innerJoin(
        versions,
        and(eq(versions.proposalId, proposals.id), eq(versions.version, 1)),
      )
      .where(eq(proposals.id, input.id));
    if (!row) return null;
    const { proposal, first } = row;
    const { source: from, target } = input;
    // Stored text has the line ends of its document.
    const lines = (text: string | null) => text?.replace(/\r\n/g, "\n") ?? null;
    const same =
      proposal.projectId === projectId &&
      ("record" in from
        ? proposal.sourceKind === from.record &&
          proposal.sourceRecordId === from.id &&
          proposal.sourceRecordSeq === (from.seq ?? null) &&
          proposal.sourceSha256 === from.sha256
        : "messageId" in from
          ? proposal.sourceMessageId === from.messageId
          : proposal.sourceDocumentId === from.documentId &&
            proposal.sourceSha256 === from.sha256) &&
      lines(first.text) === lines(input.text) &&
      first.kind === input.kind &&
      first.reason === input.reason &&
      first.mode === target.mode &&
      first.scope === target.scope &&
      (target.mode === "create"
        ? first.path === targetPath(projectId, target) &&
          first.title === target.title
        : first.documentId === target.documentId &&
          lines(first.passage) ===
            lines(target.mode === "replace" ? target.passage : null));
    return same
      ? { ok: true, id: proposal.id, state: proposal.state as ProposalState }
      : refuse("request_changed");
  }

  const service = {
    source,

    /** The sender makes the ID, so a repeated request is stored once. */
    async create(
      projectId: string,
      input: ProposalDraft & { id: string; source: ProposalSource },
      automatic = false,
    ): Promise<ProposalOutcome> {
      const { id } = input;
      const earlier = await repeated(projectId, input);
      if (earlier) return earlier;
      const from = await source(projectId, input.source);
      if (!from) return refuse("source_unavailable");
      const record = "record" in input.source ? input.source : null;
      // A record's text is the owner's to rewrite; a quote stays a quote.
      if (record && "sha256" in from && record.sha256 !== from.sha256)
        return refuse("review_outdated");
      const text = record ? input.text : matchEndings(from.text, input.text);
      if (!text.trim() || (!record && !from.text.includes(text)))
        return refuse("text_not_in_source");
      const document = "documentId" in input.source ? input.source : null;
      const origin = {
        sourceMessageId:
          "messageId" in input.source ? input.source.messageId : null,
        sourceRunId: from.runId,
        sourceDocumentId: document?.documentId ?? null,
        sourceSha256: document?.sha256 ?? record?.sha256 ?? null,
        sourceKind: record?.record ?? null,
        sourceRecordId: record?.id ?? null,
        sourceRecordSeq: record?.seq ?? null,
        automatic,
      };
      const prepared = await prepare(
        projectId,
        origin,
        { ...input, text },
        await classify(projectId, origin),
      );
      if (!prepared.ok) return prepared;
      const stored = await db.transaction(async (tx) => {
        const added = await tx
          .insert(proposals)
          .values({ id, projectId, ...origin, state: "proposed", version: 1 })
          .onConflictDoNothing()
          .returning({ id: proposals.id });
        if (added.length === 0) return false;
        await tx
          .insert(versions)
          .values({ proposalId: id, version: 1, ...prepared.values });
        return true;
      });
      // The same request, sent twice at once, or a run that is saved already.
      if (!stored)
        return (await repeated(projectId, input)) ?? refuse("wrong_state");
      return { ok: true, id, state: "proposed" };
    },

    /** A new version, written against the target as it is now. */
    edit(
      projectId: string,
      id: string,
      version: number,
      draft: ProposalDraft,
    ): Promise<ProposalOutcome> {
      return exclusively(async () => {
        const found = await load(projectId, id);
        if (!found) return refuse("not_found");
        const { proposal, current } = found;
        if (!["proposed", "conflicted"].includes(proposal.state))
          return refuse("wrong_state");
        if (proposal.version !== version) return refuse("review_outdated");
        if (!draft.text.trim()) return refuse("text_not_in_source");
        let text = draft.text;
        // Shared text stays an exact excerpt of its source.
        if (draft.target.scope === "owner" && proposal.sourceDocumentId) {
          const from = await source(projectId, {
            documentId: proposal.sourceDocumentId,
            sha256: proposal.sourceSha256!,
          });
          if (!from) return refuse("source_unavailable");
          text = matchEndings(from.text, text);
          if (!from.text.includes(text)) return refuse("text_not_in_source");
        }
        const prepared = await prepare(
          projectId,
          { ...proposal, automatic: false },
          { ...draft, text },
          await classify(projectId, proposal, current),
        );
        if (!prepared.ok) return prepared;
        return addVersion(proposal, prepared.values);
      });
    },

    /** Records the approval of exactly what was shown, then writes it. */
    approve(
      projectId: string,
      id: string,
      shown: ReviewBinding,
      reason: string,
    ): Promise<ProposalOutcome> {
      return exclusively(async () => {
        const found = await load(projectId, id);
        if (!found) return refuse("not_found");
        const { proposal, current } = found;
        if (proposal.state !== "proposed") return refuse("wrong_state");
        if (
          shown.version !== current.version ||
          shown.textSha256 !== current.textSha256 ||
          shown.path !== current.path ||
          shown.expectedRevision !== current.expectedRevision
        )
          return refuse("review_outdated");
        await documents.reconcile();
        const target = current.documentId
          ? await store.get(workspaceId, current.documentId)
          : await documentAt(current.path);
        const unchanged = current.documentId
          ? target?.status === "active" &&
            target.path === current.path &&
            target.currentRevision === current.expectedRevision
          : !target;
        const before = unchanged ? await baseText(projectId, current) : null;
        const content =
          before === null ? null : after(proposal, current, before);
        if (content === null) {
          const moved = await record(
            proposal,
            "proposed",
            "conflicted",
            "conflicted",
            { note: "target_changed" },
          );
          return moved.ok ? refuse("conflicted") : moved;
        }
        const [latest] = current.documentId
          ? await store.revisions(current.documentId)
          : [];
        // Decided again as late as possible: a correction made while this ran
        // counts, and the owner must see the label before approving.
        const { author, outside } = await classify(
          projectId,
          proposal,
          current,
        );
        if (author !== current.author || outside !== current.outside) {
          const added = await addVersion(proposal, {
            author,
            outside,
            text: current.text,
            textSha256: current.textSha256,
            kind: current.kind,
            reason: current.reason,
            mode: current.mode,
            scope: current.scope,
            path: current.path,
            title: current.title,
            documentId: current.documentId,
            passage: current.passage,
            expectedRevision: current.expectedRevision,
          });
          return added.ok ? refuse("review_outdated") : added;
        }
        const approved = await record(
          proposal,
          "proposed",
          "approved",
          "approved",
          {
            note: reason,
            resultSha256: textHash(content),
            baseSeq: latest?.seq ?? 0,
          },
        );
        if (!approved.ok) return approved;
        return carryOut(projectId, proposal, current);
      });
    },

    /** Tries the write of an approved change again. */
    apply(projectId: string, id: string): Promise<ProposalOutcome> {
      return exclusively(async () => {
        const found = await load(projectId, id);
        if (!found) return refuse("not_found");
        if (found.proposal.state === "applied")
          return { ok: true, id, state: "applied" };
        if (found.proposal.state !== "approved") return refuse("wrong_state");
        return carryOut(projectId, found.proposal, found.current);
      });
    },

    reject(
      projectId: string,
      id: string,
      version: number,
      reason: string,
    ): Promise<ProposalOutcome> {
      return exclusively(async () => {
        const found = await load(projectId, id);
        if (!found) return refuse("not_found");
        const { proposal, current } = found;
        const state = proposal.state as ProposalState;
        if (!["proposed", "approved", "conflicted"].includes(state))
          return refuse("wrong_state");
        if (proposal.version !== version) return refuse("review_outdated");
        if (state === "approved") {
          // A change that already landed is recorded as applied instead.
          await documents.reconcile();
          const approval = await lastEvent(id, "approved");
          if (await written(proposal, current, approval!)) {
            await carryOut(projectId, proposal, current);
            return refuse("wrong_state");
          }
        }
        return record(proposal, state, "rejected", "rejected", {
          note: reason,
        });
      });
    },

    /** Only while the document is still as the change left it. */
    undo(projectId: string, id: string): Promise<ProposalOutcome> {
      return exclusively(async () => {
        const found = await load(projectId, id);
        if (!found) return refuse("not_found");
        const { proposal, current } = found;
        if (proposal.state !== "applied") return refuse("wrong_state");
        const applied = (await lastEvent(id, "applied"))!;
        // Changed before the write was recorded: there is nothing to undo.
        if (applied.note === "later_changed") return refuse("changed_since");
        const documentId = applied.documentId!;
        const undone = () =>
          record(proposal, "applied", "undone", "undone", { documentId });
        await documents.reconcile();
        const document = await store.get(workspaceId, documentId);
        if (!current.documentId) {
          if (document?.status === "excluded") return undone();
          if (
            !(await documents.exclude(
              documentId,
              projectId,
              applied.resultSha256!,
            ))
          )
            return refuse("changed_since");
          return undone();
        }
        if (document?.status !== "active") return refuse("changed_since");
        if (document.currentRevision !== applied.resultSha256) {
          // An undo that was written but not recorded is recognised.
          const [latest, previous] = await store.revisions(documentId);
          return latest?.sha256 === current.expectedRevision &&
            previous?.sha256 === applied.resultSha256
            ? undone()
            : refuse("changed_since");
        }
        const before = await baseText(projectId, current);
        if (before === null) return refuse("target_unavailable");
        const outcome = await documents.save({
          id: documentId,
          projectId,
          content: before,
          expectedRevision: applied.resultSha256,
        });
        return outcome.status === "saved" ? undone() : refuse("changed_since");
      });
    },

    async list(
      projectId: string,
      filter: { state?: ProposalState; kind?: ProposalKind } = {},
    ) {
      const rows = await db
        .select({ proposal: proposals, current: versions })
        .from(proposals)
        .innerJoin(
          versions,
          and(
            eq(versions.proposalId, proposals.id),
            eq(versions.version, proposals.version),
          ),
        )
        .where(
          and(
            eq(proposals.projectId, projectId),
            filter.state ? eq(proposals.state, filter.state) : undefined,
            filter.kind ? eq(versions.kind, filter.kind) : undefined,
          ),
        )
        .orderBy(desc(proposals.createdAt), asc(proposals.id));
      return rows.map(({ proposal, current }) => ({
        id: proposal.id,
        state: proposal.state as ProposalState,
        automatic: isAutomatic(proposal, current),
        author: current.author as "model" | "owner",
        outside: current.outside,
        kind: current.kind as ProposalKind,
        scope: current.scope,
        mode: current.mode as ChangeMode,
        path: current.path,
        title: current.title,
        createdAt: proposal.createdAt.toISOString(),
      }));
    },

    /** Everything the owner reviews, or null for another project's proposal. */
    async detail(projectId: string, id: string) {
      const found = await load(projectId, id);
      if (!found) return null;
      const { proposal, current } = found;
      await documents.reconcile();
      const before = await baseText(projectId, current);
      const target = current.documentId
        ? await store.get(workspaceId, current.documentId)
        : await documentAt(current.path);
      const targetChanged = current.documentId
        ? target?.status !== "active" ||
          target.path !== current.path ||
          target.currentRevision !== current.expectedRevision
        : !!target;
      const history = await db
        .select()
        .from(events)
        .where(eq(events.proposalId, id))
        .orderBy(asc(events.id));
      const ref = recordOf(proposal);
      const record = ref && (await readRecord(projectId, ref));
      // An approved change may have been written without a record of it.
      let leftBehind = false;
      if (
        ["conflicted", "rejected"].includes(proposal.state) &&
        history.some((event) => event.type === "approved") &&
        target
      ) {
        const file = await documents.open(target.id, projectId);
        leftBehind = !!file?.content.includes(current.text);
      }
      return {
        id,
        state: proposal.state as ProposalState,
        automatic: isAutomatic(proposal, current),
        author: current.author as "model" | "owner",
        source: {
          messageId: proposal.sourceMessageId,
          runId: proposal.sourceRunId,
          documentId: proposal.sourceDocumentId,
          sha256: proposal.sourceSha256,
          record: ref && {
            kind: ref.record,
            label: record?.label ?? null,
            href: record?.href ?? null,
            changed: record?.sha256 !== proposal.sourceSha256,
          },
        },
        outside: current.outside,
        leftBehind,
        version: current.version,
        text: current.text,
        textSha256: current.textSha256,
        kind: current.kind as ProposalKind,
        reason: current.reason,
        target: {
          scope: current.scope,
          mode: current.mode as ChangeMode,
          path: current.path,
          title: current.title,
          documentId: current.documentId,
          passage: current.passage,
          expectedRevision: current.expectedRevision,
        },
        /** Only for a change that is still to be written. */
        targetChanged:
          ["proposed", "approved"].includes(proposal.state) && targetChanged,
        before,
        /** A write that was never recorded may have put it there already. */
        alreadyPresent:
          ["proposed", "conflicted"].includes(proposal.state) &&
          current.mode !== "create" &&
          !!(
            await documents.open(current.documentId!, projectId)
          )?.content.includes(current.text),
        laterChanged: history.some((event) => event.note === "later_changed"),
        after: before === null ? null : after(proposal, current, before),
        events: history.map((event) => ({
          version: event.version,
          type: event.type,
          note: event.note,
          at: event.createdAt.toISOString(),
        })),
      };
    },

    /**
     * Saves the assessments of finished research runs that are not saved yet,
     * oldest first. Repeating it writes nothing twice.
     */
    async saveResearch(): Promise<
      { runId: string; outcome: ProposalOutcome }[]
    > {
      const open = await db
        .select({
          runId: runs.id,
          projectId: projects.id,
          messageId: runs.assistantMessageId,
        })
        .from(runs)
        .innerJoin(projects, eq(projects.id, runs.projectId))
        .leftJoin(
          proposals,
          and(eq(proposals.sourceRunId, runs.id), proposals.automatic),
        )
        .where(
          and(
            eq(projects.workspaceId, workspaceId),
            eq(runs.agentVersionId, RESEARCH_AGENT_VERSION),
            eq(runs.state, "succeeded"),
            or(
              isNull(proposals.id),
              inArray(proposals.state, ["proposed", "approved"]),
            ),
          ),
        )
        .orderBy(asc(runs.createdAt), asc(runs.id));
      const saved: { runId: string; outcome: ProposalOutcome }[] = [];
      for (const { runId, projectId, messageId } of open)
        saved.push({
          runId,
          outcome: await saveAssessment(projectId, runId, messageId!),
        });
      return saved;
    },
  };

  /**
   * One assessment becomes the text of the project's research document. The
   * app decides only while that document holds nothing but what the app wrote;
   * after an edit of the owner the update waits for their review.
   */
  async function saveAssessment(
    projectId: string,
    runId: string,
    messageId: string,
  ): Promise<ProposalOutcome> {
    await documents.reconcile();
    const record = await researchRecord(db, projectId);
    // Found by the mark that only the app sets, never by an ID, which a
    // request could have used first. The database keeps it to one for a run.
    const savedAs = async () => {
      const [row] = await db
        .select({ id: proposals.id })
        .from(proposals)
        .where(
          and(
            eq(proposals.sourceRunId, runId),
            eq(proposals.projectId, projectId),
            proposals.automatic,
          ),
        );
      return row?.id;
    };
    let id = await savedAs();
    if (!id) {
      const from = await source(projectId, { messageId });
      if (!from) return refuse("source_unavailable");
      const request = {
        id: randomUUID(),
        source: { messageId },
        text: from.text,
        kind: "research_note" as const,
        reason: "Saved by the app after web research.",
      };
      const found =
        record && (await documents.open(record.documentId, projectId));
      if (found) {
        const { content } = found;
        const passage = documentBody(content);
        const target = {
          scope: "project" as const,
          documentId: record.documentId,
        };
        const made = await service.create(
          projectId,
          {
            ...request,
            target: passage.trim()
              ? { ...target, mode: "replace", passage }
              : { ...target, mode: "append" },
          },
          true,
        );
        if (!made.ok) return made;
      } else {
        // Also not the name of a removed document, whose identity and marks
        // would come back with it.
        const used = new Set(
          (await store.list(workspaceId)).map((one) => foldName(one.path)),
        );
        for (let number = 1; ; number += 1) {
          const path = foldName(
            `projects/${projectId}/${researchPath(number)}`,
          );
          if (used.has(path) && number < MAX_RESEARCH_PATHS) continue;
          const made = await service.create(
            projectId,
            {
              ...request,
              target: {
                scope: "project",
                mode: "create",
                path: researchPath(number),
                title: RESEARCH_TITLE,
              },
            },
            true,
          );
          if (made.ok) break;
          if (made.code !== "exists" || number === MAX_RESEARCH_PATHS)
            return made;
        }
      }
    }
    id = (await savedAs())!;
    const { proposal, current } = (await load(projectId, id))!;
    if (proposal.state === "approved") return service.apply(projectId, id);
    const ownText = current.documentId
      ? record?.documentId === current.documentId &&
        record.written.has(current.expectedRevision!)
      : !record;
    // Version 1 is the app's; a later one is the owner's work.
    if (proposal.state !== "proposed" || current.version !== 1 || !ownText)
      return { ok: true, id, state: proposal.state as ProposalState };
    return service.approve(
      projectId,
      id,
      {
        version: current.version,
        textSha256: current.textSha256,
        path: current.path,
        expectedRevision: current.expectedRevision,
      },
      "Written by the app: the document held no edits of the owner.",
    );
  }

  return service;
}

export type KnowledgeService = ReturnType<typeof createKnowledgeService>;
