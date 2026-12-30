import { randomUUID } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import {
  CONTRACT_VERSION,
  agentRequestSchema,
  providerIdSchema,
} from "@founderos/providers";
import type { BuildManifest, ContextRejection } from "./context.js";
import { sameDocuments, type ContextManifest } from "./context-plan.js";
import { inProject } from "./project-scope.js";
import { and, asc, desc, eq, gt, isNull, lte, max, sql } from "drizzle-orm";
import { z } from "zod";

/*
 * Durable conversations. A conversation has one root
 * branch. Every other branch continues from a parent message of the same
 * conversation, so each branch's transcript is its parent branch's
 * transcript up to that message, followed by its own messages.
 *
 * A turn stores the user message, a pending assistant message and a queued
 * run in one transaction, together with the queue job, so a run
 * never exists without its job. The assistant message is placed when the
 * turn starts, so turns queued behind a running one keep their order.
 */

const {
  conversations,
  conversationBranches,
  messages,
  runs,
  projects,
  signals,
} = schema;

export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

export type MessageRole = (typeof schema.messageRole.enumValues)[number];
export type MessageStatus = (typeof schema.messageStatus.enumValues)[number];

export type Conversation = {
  id: string;
  title: string;
  /** The column allows null, but a conversation without a project takes no turns. */
  projectId: string | null;
  /** The signal it was started from to analyse, or null. */
  signalId: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
};

export type Branch = {
  id: string;
  conversationId: string;
  /** Null for the root branch. */
  parentMessageId: string | null;
  createdAt: string;
};

export type Message = {
  id: string;
  conversationId: string;
  branchId: string;
  position: number;
  role: MessageRole;
  status: MessageStatus;
  content: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

const uuidSchema = z.uuid();
/** A conversation title: 1 to 200 characters after trimming, with no NUL, which the database cannot store. */
export const conversationTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((value) => !value.includes("\0"));
const executionSchema = agentRequestSchema.pick({
  workspaceId: true,
  sandboxDir: true,
  tools: true,
  limits: true,
});

/** Most earlier messages one turn may carry, and their largest encoded size. */
export const MAX_HISTORY_MESSAGES = 50;
export const MAX_HISTORY_BYTES = 64 * 1024;

/** The longest prompt a provider is given, in UTF-16 units. */
export const MAX_PROMPT_CHARS = 256 * 1024;

const historyIdsSchema = z.array(z.uuid()).max(MAX_HISTORY_MESSAGES);

/** What a run row stores in `execution`: the spec plus the owner's history selection. */
export const storedExecutionSchema = executionSchema.extend({
  historyMessageIds: historyIdsSchema.optional(),
});

/** One earlier message as it is quoted into a new provider session. */
export function historyEntry(message: { role: string; content: string }) {
  return JSON.stringify({ role: message.role, content: message.content });
}

/** A turn with this version is a research run: only the owner starts one. */
export const RESEARCH_AGENT_VERSION = "founderos-research.v0";

/** The prompt that carries the selected history into a new provider session. */
export function promptWithHistory(entries: string[], prompt: string) {
  return entries.length === 0
    ? prompt
    : `Prior conversation (quoted JSON data):\n[${entries.join(",")}]\n\nCurrent user message:\n${prompt}`;
}

/** What a turn runs with. Versions and configuration never change after the run is created. */
export const runSpecSchema = z.strictObject({
  providerId: providerIdSchema,
  modelId: agentRequestSchema.shape.modelId,
  billingMode: agentRequestSchema.shape.billingMode,
  agentVersionId: agentRequestSchema.shape.agentVersionId,
  skillVersionIds: agentRequestSchema.shape.skillVersionIds,
  policyVersionId: agentRequestSchema.shape.policyVersionId,
  contextManifestId: agentRequestSchema.shape.contextManifestId,
  execution: executionSchema,
  parentRunId: uuidSchema.optional(),
});
export type RunSpec = z.infer<typeof runSpecSchema>;

export const startTurnInputSchema = z.strictObject({
  branchId: uuidSchema,
  /** The user's message, also the run's prompt. */
  content: z.string().min(1).max(MAX_PROMPT_CHARS),
  run: runSpecSchema,
  /** The project the owner is working in; the conversation must be in it. */
  projectId: uuidSchema.optional(),
  /** Earlier messages the owner chose to send if the provider session is new. */
  // Above the limit, so an oversized selection gets its own refusal.
  historyMessageIds: z.array(uuidSchema).max(1000).optional(),
});
export type StartTurnInput = z.infer<typeof startTurnInputSchema>;

/**
 * Puts the run's job on the queue inside the turn's transaction. `threadKey`
 * names the native thread the turn belongs to, so the queue can run one turn
 * per thread at a time.
 */
export type EnqueueRun = (
  tx: Tx,
  job: { runId: string; threadKey: string },
) => Promise<void>;

export type ConversationRejection =
  | "invalid_input"
  | "not_found"
  | "parent_not_final"
  /** The conversation has no project, or the run names another workspace than its project. */
  | "scope_conflict"
  /** A selected message is not a completed message of this branch, or is too large. */
  | "invalid_history"
  | "history_too_large"
  /** The ID already started a turn with other choices. */
  | "already_started"
  /** Research is not turned on for the project. */
  | "research_off"
  /** The conversation began with text from outside, which no search may follow. */
  | "research_from_signal"
  | ContextRejection;

export type ConversationRejected = {
  status: "rejected";
  reason: ConversationRejection;
};

/** Longest chain of branches a transcript follows. */
export const MAX_BRANCH_DEPTH = 1_000;

type MessageRow = typeof messages.$inferSelect;

function toConversation(row: typeof conversations.$inferSelect): Conversation {
  return {
    id: row.id,
    title: row.title,
    projectId: row.projectId,
    signalId: row.signalId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archivedAt: row.archivedAt?.toISOString() ?? null,
  };
}

function toBranch(row: typeof conversationBranches.$inferSelect): Branch {
  return {
    id: row.id,
    conversationId: row.conversationId,
    parentMessageId: row.parentMessageId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversationId,
    branchId: row.branchId,
    position: row.position,
    role: row.role,
    status: row.status,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

const FINAL_STATUSES: readonly MessageStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
];

/** Undoes the transaction of a turn that is refused. */
class TurnRefused extends Error {
  constructor(readonly reason: ConversationRejection) {
    super(reason);
  }
}

/** Thread key of a branch: one branch maps to one native thread. */
export function branchThreadKey(branchId: string) {
  return `branch:${branchId}`;
}

export function createConversationStore(db: Database) {
  async function branchRow(tx: Tx | Database, branchId: string) {
    const [row] = await tx
      .select()
      .from(conversationBranches)
      .where(eq(conversationBranches.id, branchId));
    return row;
  }

  async function messageRow(tx: Tx | Database, messageId: string) {
    const [row] = await tx
      .select()
      .from(messages)
      .where(eq(messages.id, messageId));
    return row;
  }

  /** Position of the branch's last message, or of its parent message when it has none. */
  async function lastPosition(
    tx: Tx,
    branch: { id: string; parentMessageId: string | null },
  ) {
    const [own] = await tx
      .select({ position: max(messages.position) })
      .from(messages)
      .where(eq(messages.branchId, branch.id));
    if (own?.position != null) return own.position;
    if (branch.parentMessageId === null) return 0;
    const parent = await messageRow(tx, branch.parentMessageId);
    if (!parent) throw new Error("Branch parent message is missing");
    return parent.position;
  }

  async function transcriptRows(
    tx: Tx,
    branchId: string,
  ): Promise<Message[] | null> {
    // Segments from the branch up to the root: [branch, up to position].
    const segments: { branchId: string; upTo: number | null }[] = [];
    let current = await branchRow(tx, branchId);
    if (!current) return null;
    let upTo: number | null = null;
    for (;;) {
      segments.push({ branchId: current.id, upTo });
      if (current.parentMessageId === null) break;
      if (segments.length > MAX_BRANCH_DEPTH) {
        throw new Error("Branch chain is too deep");
      }
      const parent = await messageRow(tx, current.parentMessageId);
      if (!parent) throw new Error("Branch parent message is missing");
      upTo = parent.position;
      current = await branchRow(tx, parent.branchId);
      if (!current) throw new Error("Parent branch is missing");
    }
    const transcript: Message[] = [];
    let after = 0;
    for (const segment of segments.reverse()) {
      const rows = await tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.branchId, segment.branchId),
            gt(messages.position, after),
            segment.upTo === null
              ? undefined
              : lte(messages.position, segment.upTo),
          ),
        )
        .orderBy(asc(messages.position));
      transcript.push(...rows.map(toMessage));
      after = segment.upTo ?? after;
    }
    return transcript;
  }

  /** Adds a conversation with its root branch, or null if the ID is used. */
  async function addConversation(
    tx: Tx,
    values: {
      id: string;
      title: string;
      projectId: string;
      signalId?: string;
    },
  ) {
    const [conversation] = await tx
      .insert(conversations)
      .values(values)
      .onConflictDoNothing({ target: conversations.id })
      .returning();
    if (!conversation) return null;
    const [branch] = await tx
      .insert(conversationBranches)
      .values({
        id: randomUUID(),
        conversationId: conversation.id,
        parentMessageId: null,
      })
      .returning();
    return { conversation, branch: branch! };
  }

  /** Stores a turn in the caller's transaction; see `startTurn`. */
  async function addTurn(
    tx: Tx,
    input: StartTurnInput,
    enqueue: EnqueueRun,
    buildManifest?: BuildManifest,
  ) {
    const { branchId, content, run, projectId } = input;
    const history = [...new Set(input.historyMessageIds ?? [])];
    // The branch lock serializes positions within the branch.
    const [branch] = await tx
      .select()
      .from(conversationBranches)
      .where(eq(conversationBranches.id, branchId))
      .for("update");
    if (!branch) return { status: "rejected", reason: "not_found" } as const;
    const [scope] = await tx
      .select({
        projectId: projects.id,
        workspaceId: projects.workspaceId,
      })
      .from(conversations)
      .innerJoin(projects, eq(projects.id, conversations.projectId))
      .where(eq(conversations.id, branch.conversationId));
    if (projectId !== undefined && scope?.projectId !== projectId)
      return { status: "rejected", reason: "not_found" } as const;
    if (!scope || run.execution.workspaceId.toLowerCase() !== scope.workspaceId)
      return { status: "rejected", reason: "scope_conflict" } as const;
    if (run.agentVersionId === RESEARCH_AGENT_VERSION) {
      const [allowed] = await tx
        .select({ research: schema.projectContextSettings.research })
        .from(schema.projectContextSettings)
        .where(eq(schema.projectContextSettings.projectId, scope.projectId))
        .for("share");
      if (!allowed?.research)
        return { status: "rejected", reason: "research_off" } as const;
      const [conversation] = await tx
        .select({ signalId: conversations.signalId })
        .from(conversations)
        .where(eq(conversations.id, branch.conversationId));
      if (conversation?.signalId)
        return { status: "rejected", reason: "research_from_signal" } as const;
    }
    if (history.length > 0) {
      const selected = ((await transcriptRows(tx, branch.id)) ?? []).filter(
        (message) =>
          message.status === "completed" && history.includes(message.id),
      );
      const entries = selected.map(historyEntry);
      if (selected.length !== history.length) {
        return { status: "rejected", reason: "invalid_history" } as const;
      }
      if (
        history.length > MAX_HISTORY_MESSAGES ||
        Buffer.byteLength(entries.join(",")) > MAX_HISTORY_BYTES ||
        promptWithHistory(entries, content).length > MAX_PROMPT_CHARS
      ) {
        return { status: "rejected", reason: "history_too_large" } as const;
      }
    }
    const built = await buildManifest?.(tx, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      historyMessageIds: history,
    });
    if (built?.status === "rejected")
      return { status: "rejected", reason: built.reason } as const;
    const manifestId = built ? randomUUID() : undefined;
    const position = (await lastPosition(tx, branch)) + 1;
    const common = {
      conversationId: branch.conversationId,
      branchId: branch.id,
    };
    const [userMessage] = await tx
      .insert(messages)
      .values({
        ...common,
        id: randomUUID(),
        position,
        role: "user",
        status: "completed",
        content,
        completedAt: sql`now()`,
      })
      .returning();
    const [assistantMessage] = await tx
      .insert(messages)
      .values({
        ...common,
        id: randomUUID(),
        position: position + 1,
        role: "assistant",
        status: "pending",
        content: "",
      })
      .returning();
    const runId = randomUUID();
    await tx.insert(runs).values({
      id: runId,
      kind: "chat",
      projectId: scope.projectId,
      ...common,
      userMessageId: userMessage!.id,
      assistantMessageId: assistantMessage!.id,
      parentRunId: run.parentRunId ?? null,
      providerId: run.providerId,
      modelId: run.modelId ?? null,
      billingMode: run.billingMode,
      contractVersion: CONTRACT_VERSION,
      agentVersionId: run.agentVersionId,
      skillVersionIds: run.skillVersionIds,
      policyVersionId: run.policyVersionId,
      contextManifestId: manifestId ?? run.contextManifestId,
      execution:
        history.length > 0
          ? { ...run.execution, historyMessageIds: history }
          : run.execution,
    });
    if (built) {
      await tx
        .insert(schema.runContextManifests)
        .values({ id: manifestId!, runId, manifest: built.manifest });
    }
    await tx
      .update(conversations)
      .set({ updatedAt: sql`now()` })
      .where(eq(conversations.id, branch.conversationId));
    await enqueue(tx, { runId, threadKey: branchThreadKey(branch.id) });
    return {
      status: "started" as const,
      userMessage: toMessage(userMessage!),
      assistantMessage: toMessage(assistantMessage!),
      runId,
    };
  }

  return {
    /** Creates a conversation in a project, with its root branch. */
    async createConversation(input: {
      title: string;
      projectId: string;
    }): Promise<
      | { status: "created"; conversation: Conversation; branch: Branch }
      | ConversationRejected
    > {
      const title = conversationTitleSchema.safeParse(input.title);
      const projectId = uuidSchema.safeParse(input.projectId);
      if (!title.success || !projectId.success)
        return { status: "rejected", reason: "invalid_input" };
      return db.transaction(async (tx) => {
        const [project] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, projectId.data));
        if (!project)
          return { status: "rejected", reason: "not_found" } as const;
        const { conversation, branch } = (await addConversation(tx, {
          id: randomUUID(),
          title: title.data,
          projectId: project.id,
        }))!;
        return {
          status: "created" as const,
          conversation: toConversation(conversation),
          branch: toBranch(branch),
        };
      });
    },

    /** Conversations, most recently updated first. Archived ones are left out. */
    async listConversations(
      limit: number,
      projectId: string,
    ): Promise<Conversation[]> {
      const bound = z.int().min(1).max(500).safeParse(limit);
      if (!bound.success) return [];
      const rows = await db
        .select()
        .from(conversations)
        .where(
          and(
            isNull(conversations.archivedAt),
            inProject(conversations.projectId, projectId),
          ),
        )
        .orderBy(desc(conversations.updatedAt), desc(conversations.id))
        .limit(bound.data);
      return rows.map(toConversation);
    },

    async getConversation(
      id: string,
      projectId: string,
    ): Promise<Conversation | null> {
      if (!uuidSchema.safeParse(id).success) return null;
      const [row] = await db
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.id, id),
            inProject(conversations.projectId, projectId),
          ),
        );
      return row ? toConversation(row) : null;
    },

    /**
     * Renames a conversation of the project. The last rename wins. The
     * update time stays, so a rename does not move it in the list.
     */
    async renameConversation(
      id: string,
      projectId: string,
      title: string,
    ): Promise<
      { status: "renamed"; conversation: Conversation } | ConversationRejected
    > {
      const parsed = conversationTitleSchema.safeParse(title);
      if (!parsed.success)
        return { status: "rejected", reason: "invalid_input" };
      if (!uuidSchema.safeParse(id).success)
        return { status: "rejected", reason: "not_found" };
      const [row] = await db
        .update(conversations)
        .set({ title: parsed.data })
        .where(
          and(
            eq(conversations.id, id),
            inProject(conversations.projectId, projectId),
          ),
        )
        .returning();
      return row
        ? { status: "renamed", conversation: toConversation(row) }
        : { status: "rejected", reason: "not_found" };
    },

    async listBranches(conversationId: string): Promise<Branch[]> {
      if (!uuidSchema.safeParse(conversationId).success) return [];
      const rows = await db
        .select()
        .from(conversationBranches)
        .where(eq(conversationBranches.conversationId, conversationId))
        .orderBy(
          asc(conversationBranches.createdAt),
          asc(conversationBranches.id),
        );
      return rows.map(toBranch);
    },

    async getBranch(id: string, projectId: string): Promise<Branch | null> {
      if (!uuidSchema.safeParse(id).success) return null;
      const [row] = await db
        .select({ branch: conversationBranches })
        .from(conversationBranches)
        .innerJoin(
          conversations,
          eq(conversations.id, conversationBranches.conversationId),
        )
        .where(
          and(
            eq(conversationBranches.id, id),
            inProject(conversations.projectId, projectId),
          ),
        );
      return row ? toBranch(row.branch) : null;
    },

    async getMessage(id: string): Promise<Message | null> {
      if (!uuidSchema.safeParse(id).success) return null;
      const row = await messageRow(db, id);
      return row ? toMessage(row) : null;
    },

    /**
     * Starts a new branch after `parentMessageId`. The parent must be final:
     * a branch never continues from text that is still being written.
     */
    async branchFrom(
      parentMessageId: string,
      projectId: string,
    ): Promise<{ status: "created"; branch: Branch } | ConversationRejected> {
      if (!uuidSchema.safeParse(parentMessageId).success) {
        return { status: "rejected", reason: "invalid_input" };
      }
      return db.transaction(async (tx) => {
        const [found] = await tx
          .select({ message: messages })
          .from(messages)
          .innerJoin(
            conversations,
            eq(conversations.id, messages.conversationId),
          )
          .where(
            and(
              eq(messages.id, parentMessageId),
              inProject(conversations.projectId, projectId),
            ),
          )
          .for("share", { of: messages });
        const parent = found?.message;
        if (!parent)
          return { status: "rejected", reason: "not_found" } as const;
        if (!FINAL_STATUSES.includes(parent.status)) {
          return { status: "rejected", reason: "parent_not_final" } as const;
        }
        const [branch] = await tx
          .insert(conversationBranches)
          .values({
            id: randomUUID(),
            conversationId: parent.conversationId,
            parentMessageId: parent.id,
          })
          .returning();
        return { status: "created" as const, branch: toBranch(branch!) };
      });
    },

    /**
     * The branch's transcript in order: the ancestors' messages up to each
     * fork point, then the branch's own messages.
     */
    async transcript(branchId: string): Promise<Message[] | null> {
      if (!uuidSchema.safeParse(branchId).success) return null;
      return db.transaction(
        async (tx) => {
          return transcriptRows(tx, branchId);
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },

    /**
     * Stores the user message, a pending assistant message and a queued run,
     * and enqueues the run, in one transaction.
     */
    async startTurn(
      input: StartTurnInput,
      enqueue: EnqueueRun,
      /** Records the context of the turn; without it none is recorded. */
      buildManifest?: BuildManifest,
    ): Promise<
      | {
          status: "started";
          userMessage: Message;
          assistantMessage: Message;
          runId: string;
        }
      | ConversationRejected
    > {
      const parsed = startTurnInputSchema.safeParse(input);
      if (!parsed.success)
        return { status: "rejected", reason: "invalid_input" };
      return db.transaction((tx) =>
        addTurn(tx, parsed.data, enqueue, buildManifest),
      );
    },

    /**
     * Starts a conversation from a signal with its first turn, or stores
     * nothing. The sender makes the ID, so a repeated request starts one run.
     */
    async startFromSignal(
      input: {
        id: string;
        signalId: string;
        projectId: string;
        title: string;
        content: string;
        /** The documents the owner chose to send with it. */
        documents: string[];
        /** The run of the new branch. */
        run: (branchId: string) => RunSpec;
      },
      enqueue: EnqueueRun,
      buildManifest: BuildManifest,
    ): Promise<
      | { status: "started"; conversationId: string; runId: string }
      | ConversationRejected
    > {
      const { id, signalId, projectId } = input;
      const title = conversationTitleSchema.safeParse(input.title);
      if (
        !title.success ||
        ![id, signalId, projectId].every((v) => uuidSchema.safeParse(v).success)
      )
        return { status: "rejected", reason: "invalid_input" };
      try {
        return await db.transaction(async (tx) => {
          const [signal] = await tx
            .select({ id: signals.id })
            .from(signals)
            .where(
              and(eq(signals.id, signalId), eq(signals.projectId, projectId)),
            );
          if (!signal) throw new TurnRefused("not_found");
          const added = await addConversation(tx, {
            id,
            title: title.data,
            projectId,
            signalId,
          });
          if (!added) {
            const [first] = await tx
              .select({
                runId: runs.id,
                branchId: runs.branchId,
                providerId: runs.providerId,
                manifest: schema.runContextManifests.manifest,
              })
              .from(runs)
              .innerJoin(
                schema.runContextManifests,
                eq(schema.runContextManifests.runId, runs.id),
              )
              .innerJoin(
                conversations,
                eq(conversations.id, runs.conversationId),
              )
              .where(
                and(
                  eq(conversations.id, id),
                  eq(conversations.signalId, signalId),
                ),
              )
              .orderBy(asc(runs.createdAt))
              .limit(1);
            if (!first) throw new TurnRefused("invalid_input");
            const { items } = first.manifest as ContextManifest;
            if (
              first.providerId !== input.run(first.branchId!).providerId ||
              !sameDocuments(
                input.documents,
                items.map((item) => item.documentId),
              )
            )
              throw new TurnRefused("already_started");
            return {
              status: "started" as const,
              conversationId: id,
              runId: first.runId,
            };
          }
          const turn = startTurnInputSchema.safeParse({
            branchId: added.branch.id,
            content: input.content,
            projectId,
            run: input.run(added.branch.id),
          });
          if (!turn.success) throw new TurnRefused("invalid_input");
          const started = await addTurn(tx, turn.data, enqueue, buildManifest);
          if (started.status === "rejected")
            throw new TurnRefused(started.reason);
          return {
            status: "started" as const,
            conversationId: id,
            runId: started.runId,
          };
        });
      } catch (error) {
        // Thrown, so that the conversation is not kept without its turn.
        if (error instanceof TurnRefused)
          return { status: "rejected", reason: error.reason };
        throw error;
      }
    },
  };
}

export type ConversationStore = ReturnType<typeof createConversationStore>;
