import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  char,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  pgSchema,
  primaryKey,
  text,
  unique,
  uuid,
  timestamp,
  uniqueIndex,
  type PgTableExtraConfigValue,
  varchar,
} from "drizzle-orm/pg-core";

export const owners = pgTable(
  "owners",
  {
    id: integer().primaryKey(),
    onboardingCompletedAt: timestamp("onboarding_completed_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [check("only_one_local_owner", sql`${table.id} = 1`)],
);

export const ownerSignInGrants = pgTable(
  "owner_sign_in_grants",
  {
    id: integer().primaryKey(),
    codeHash: varchar("code_hash", { length: 64 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [check("only_one_pending_sign_in_grant", sql`${table.id} = 1`)],
);

export const ownerSessions = pgTable(
  "owner_sessions",
  {
    tokenHash: varchar("token_hash", { length: 64 }).primaryKey(),
    ownerId: integer("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("owner_sessions_expires_at_idx").on(table.expiresAt)],
);

export const workerSchema = pgSchema("founderos_worker");

export const workerFixtureJobs = workerSchema.table("fixture_jobs", {
  id: uuid().primaryKey(),
  queuedAt: timestamp("queued_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/** One Markdown workspace, identified by the UUID in its manifest. */
export const workspaces = pgTable("workspaces", {
  id: uuid().primaryKey(),
  createdAt: createdAt(),
});

/**
 * A scope inside a workspace. Rows are never deleted, and the ID, workspace and
 * initial flag never change (migration 0007).
 */
export const projects = pgTable(
  "projects",
  {
    id: uuid().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    name: varchar({ length: 100 }).notNull(),
    isInitial: boolean("is_initial").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    check("projects_name_length", sql`char_length(${table.name}) >= 1`),
    uniqueIndex("projects_one_initial_idx")
      .on(table.workspaceId)
      .where(sql`${table.isInitial}`),
    index("projects_workspace_id_idx").on(table.workspaceId),
    unique("projects_id_workspace_id_key").on(table.id, table.workspaceId),
  ],
);

/**
 * Conversations, branches and messages. Rows are never deleted (migration 0005
 * triggers).
 */
export const conversations = pgTable(
  "conversations",
  {
    id: uuid().primaryKey(),
    title: varchar({ length: 200 }).notNull(),
    /** Null means no project: it takes no turns. Set once (migration 0007). */
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    /** The signal it was started from, of the same project. Never changes. */
    signalId: uuid("signal_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    check("conversations_title_length", sql`char_length(${table.title}) >= 1`),
    foreignKey({
      name: "conversations_signal_fk",
      columns: [table.signalId, table.projectId],
      foreignColumns: [signals.id, signals.projectId],
    }).onDelete("restrict"),
    check(
      "conversations_signal_project",
      sql`${table.signalId} IS NULL OR ${table.projectId} IS NOT NULL`,
    ),
    index("conversations_signal_idx")
      .on(table.signalId)
      .where(sql`${table.signalId} IS NOT NULL`),
  ],
);

/**
 * A line of conversation. The root branch has no parent; every other branch
 * starts after its parent message, which belongs to the same conversation.
 * Its transcript is the parent branch's transcript up to and including the
 * parent message, followed by its own messages.
 */
export const conversationBranches = pgTable(
  "conversation_branches",
  {
    id: uuid().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "restrict" }),
    /** Message this branch continues from, or null for the root branch. */
    parentMessageId: uuid("parent_message_id"),
    createdAt: createdAt(),
  },
  // Annotated: branches and messages reference each other.
  (table): PgTableExtraConfigValue[] => [
    unique("conversation_branches_conversation_id_id_key").on(
      table.conversationId,
      table.id,
    ),
    uniqueIndex("conversation_branches_one_root_idx")
      .on(table.conversationId)
      .where(sql`${table.parentMessageId} IS NULL`),
    index("conversation_branches_parent_message_id_idx").on(
      table.parentMessageId,
    ),
    foreignKey({
      name: "conversation_branches_parent_message_fk",
      columns: [table.conversationId, table.parentMessageId],
      foreignColumns: [messages.conversationId, messages.id],
    }).onDelete("restrict"),
  ],
);

export const messageRole = pgEnum("message_role", ["user", "assistant"]);

/**
 * `pending` until the run that writes it starts, `streaming` while it runs,
 * then final. Final messages never change (migration 0005).
 */
export const messageStatus = pgEnum("message_status", [
  "pending",
  "streaming",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/**
 * One message. `position` counts from the start of the conversation along the
 * branch's path: a branch's first message follows its parent message.
 */
export const messages = pgTable(
  "messages",
  {
    id: uuid().primaryKey(),
    conversationId: uuid("conversation_id").notNull(),
    branchId: uuid("branch_id").notNull(),
    position: integer().notNull(),
    role: messageRole().notNull(),
    status: messageStatus().notNull(),
    /** Safe Markdown. Partial text of an unfinished assistant message. */
    content: text().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    unique("messages_conversation_id_id_key").on(
      table.conversationId,
      table.id,
    ),
    unique("messages_branch_id_position_key").on(
      table.branchId,
      table.position,
    ),
    foreignKey({
      name: "messages_branch_fk",
      columns: [table.conversationId, table.branchId],
      foreignColumns: [
        conversationBranches.conversationId,
        conversationBranches.id,
      ],
    }).onDelete("restrict"),
    check("messages_position_positive", sql`${table.position} >= 1`),
    check(
      "messages_user_content",
      sql`${table.role} <> 'user' OR (${table.status} = 'completed' AND char_length(${table.content}) BETWEEN 1 AND 262144)`,
    ),
    check(
      "messages_completed_at_when_final",
      sql`(${table.status} IN ('pending', 'streaming')) = (${table.completedAt} IS NULL)`,
    ),
  ],
);

/** Run states. The migration 0005 trigger enforces the transitions. */
export const runState = pgEnum("run_state", [
  "queued",
  "running",
  "awaiting_approval",
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
]);

/** What started the run. */
export const runKind = pgEnum("run_kind", ["chat"]);

/** Mirrors `providerIdSchema` in `@founderos/providers`. */
export const providerId = pgEnum("provider_id", [
  "codex-app-server",
  "claude-code",
  "fixture",
]);

/** Mirrors `billingModeSchema` in `@founderos/providers`. */
export const billingMode = pgEnum("billing_mode", [
  "plan",
  "api",
  "local",
  "manual",
]);

/** Why the supervisor stopped, or was asked to stop, a provider. Recorded before stopping it. */
export const runTerminationIntent = pgEnum("run_termination_intent", [
  "owner_cancel",
  "worker_shutdown",
  "contract_violation",
]);

/**
 * `interruptCauseSchema` in `@founderos/providers`, plus `worker_lost`: the
 * worker that owned the run stopped without recording an outcome.
 */
export const runInterruptCause = pgEnum("run_interrupt_cause", [
  "cancel_requested",
  "provider_disconnected",
  "process_exited",
  "timeout",
  "worker_lost",
]);

/** Mirrors `sideEffectsSchema` in `@founderos/providers`. */
export const runSideEffects = pgEnum("run_side_effects", [
  "none",
  "possible",
  "unknown",
]);

/**
 * An execution record. Identity, provider, model,
 * billing mode and versions never change. Native thread and turn IDs are set
 * once. A terminal run changes only its reconciliation metadata (migration 0005).
 */
export const runs = pgTable(
  "runs",
  {
    id: uuid().primaryKey(),
    kind: runKind().notNull(),
    /**
     * The conversation's project. Null means the scope is not verified; such a
     * run never starts. Set once (migration 0007).
     */
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    conversationId: uuid("conversation_id"),
    branchId: uuid("branch_id"),
    /** The message the run answers. */
    userMessageId: uuid("user_message_id").unique("runs_user_message_id_key"),
    /** The message the run writes. */
    assistantMessageId: uuid("assistant_message_id").unique(
      "runs_assistant_message_id_key",
    ),
    parentRunId: uuid("parent_run_id"),
    state: runState().notNull().default("queued"),
    providerId: providerId("provider_id").notNull(),
    modelId: varchar("model_id", { length: 100 }),
    billingMode: billingMode("billing_mode").notNull(),
    contractVersion: integer("contract_version").notNull(),
    agentVersionId: varchar("agent_version_id", { length: 128 }).notNull(),
    skillVersionIds: varchar("skill_version_ids", { length: 128 })
      .array()
      .notNull(),
    policyVersionId: varchar("policy_version_id", { length: 128 }).notNull(),
    contextManifestId: varchar("context_manifest_id", {
      length: 128,
    }).notNull(),
    /** Workspace, sandbox directory, tools and limits of the request. */
    execution: jsonb().notNull(),
    /** Native thread or session ID, set once by the first event that carries it. */
    providerSessionId: varchar("provider_session_id", { length: 128 }),
    /** Native turn ID, set once. */
    providerTurnId: varchar("provider_turn_id", { length: 128 }),
    /** Sequence number of the last stored event; 0 before the first. */
    lastEventSeq: integer("last_event_seq").notNull().default(0),
    /** Worker instance that owns the running run. */
    ownerId: varchar("owner_id", { length: 128 }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    terminationIntent: runTerminationIntent("termination_intent"),
    terminationRequestedAt: timestamp("termination_requested_at", {
      withTimezone: true,
    }),
    interruptCause: runInterruptCause("interrupt_cause"),
    sideEffects: runSideEffects("side_effects"),
    /** Sanitized `ProviderError` of a failed run. */
    error: jsonb(),
    /** Final `Usage`; unknown values stay unknown. */
    usage: jsonb(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** When the supervisor settled the run after losing its owner. */
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    reconciliation: varchar({ length: 200 }),
    /**
     * The provider itself ended the run's native turn. Only then may a later
     * turn resume its native session; after a stop the provider never
     * confirmed, the turn may still be running in the provider.
     */
    nativeTurnEnded: boolean("native_turn_ended").notNull().default(false),
  },
  (table) => [
    foreignKey({
      name: "runs_branch_fk",
      columns: [table.conversationId, table.branchId],
      foreignColumns: [
        conversationBranches.conversationId,
        conversationBranches.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "runs_user_message_fk",
      columns: [table.conversationId, table.userMessageId],
      foreignColumns: [messages.conversationId, messages.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "runs_assistant_message_fk",
      columns: [table.conversationId, table.assistantMessageId],
      foreignColumns: [messages.conversationId, messages.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "runs_parent_run_fk",
      columns: [table.parentRunId],
      foreignColumns: [table.id],
    }).onDelete("restrict"),
    index("runs_state_created_at_idx").on(table.state, table.createdAt),
    index("runs_branch_id_created_at_idx").on(table.branchId, table.createdAt),
    index("runs_provider_session_idx").on(
      table.providerId,
      table.providerSessionId,
    ),
    index("runs_active_lease_idx")
      .on(table.leaseExpiresAt)
      .where(sql`${table.state} IN ('running', 'awaiting_approval')`),
    // One active turn per branch and per native thread.
    uniqueIndex("runs_one_active_per_branch_idx")
      .on(table.branchId)
      .where(sql`${table.state} IN ('running', 'awaiting_approval')`),
    uniqueIndex("runs_one_active_per_native_session_idx")
      .on(table.providerId, table.providerSessionId)
      .where(
        sql`${table.state} IN ('running', 'awaiting_approval') AND ${table.providerSessionId} IS NOT NULL`,
      ),
    check(
      "runs_chat_has_messages",
      sql`${table.kind} <> 'chat' OR (${table.conversationId} IS NOT NULL AND ${table.branchId} IS NOT NULL AND ${table.userMessageId} IS NOT NULL AND ${table.assistantMessageId} IS NOT NULL)`,
    ),
    check("runs_last_event_seq_nonnegative", sql`${table.lastEventSeq} >= 0`),
    check(
      "runs_active_has_owner",
      sql`(${table.state} IN ('running', 'awaiting_approval')) = (${table.ownerId} IS NOT NULL AND ${table.leaseExpiresAt} IS NOT NULL)`,
    ),
    check(
      "runs_started_unless_queued",
      sql`(${table.state} = 'queued') = (${table.startedAt} IS NULL) OR (${table.state} = 'cancelled' AND ${table.startedAt} IS NULL)`,
    ),
    check(
      "runs_ended_when_terminal",
      sql`(${table.state} IN ('succeeded', 'failed', 'cancelled', 'interrupted')) = (${table.endedAt} IS NOT NULL)`,
    ),
    check(
      "runs_side_effects_when_unsuccessful",
      sql`(${table.state} IN ('failed', 'cancelled', 'interrupted')) = (${table.sideEffects} IS NOT NULL)`,
    ),
    check(
      "runs_interrupt_cause_when_stopped",
      sql`(${table.state} IN ('cancelled', 'interrupted')) = (${table.interruptCause} IS NOT NULL)`,
    ),
    check(
      "runs_error_when_failed",
      sql`(${table.state} = 'failed') = (${table.error} IS NOT NULL)`,
    ),
    check(
      "runs_native_turn_ended_when_terminal",
      sql`NOT ${table.nativeTurnEnded} OR ${table.state} IN ('succeeded', 'failed', 'cancelled', 'interrupted')`,
    ),
    check(
      "runs_termination_intent_time",
      sql`(${table.terminationIntent} IS NULL) = (${table.terminationRequestedAt} IS NULL)`,
    ),
  ],
);

/**
 * The ordered event log of a run. Sequence numbers start at 1 and
 * have no gaps. Events are validated provider contract events and are never
 * changed or deleted (migration 0005 triggers).
 */
export const runEvents = pgTable(
  "run_events",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "restrict" }),
    seq: integer().notNull(),
    type: varchar({ length: 40 }).notNull(),
    event: jsonb().notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.seq] }),
    check("run_events_seq_positive", sql`${table.seq} >= 1`),
    check(
      "run_events_type_matches",
      sql`${table.event} ->> 'type' = ${table.type}`,
    ),
  ],
);

/**
 * Approval states. `expired` is also derived on read from
 * `expires_at`; the stored state catches up when a decision or consumption
 * finds the approval expired.
 */
export const approvalState = pgEnum("approval_state", [
  "pending",
  "approved",
  "denied",
  "expired",
  "revoked",
  "consumed",
]);

/** What the approval answers. */
export const approvalSubjectKind = pgEnum("approval_subject_kind", [
  "provider_request",
]);

/** Mirrors `approvalKindSchema` in `@founderos/providers`. */
export const approvalKind = pgEnum("approval_kind", [
  "command",
  "file_change",
  "permissions",
  "user_input",
  "other",
]);

/** Risk tiers that can require approval. */
export const approvalRiskTier = pgEnum("approval_risk_tier", [
  "R0",
  "R1",
  "R2",
  "R3",
]);

export const approvalActorKind = pgEnum("approval_actor_kind", [
  "owner",
  "policy",
  "provider",
  "system",
]);

/**
 * One approval request, bound to the exact action. The binding columns never
 * change after insert and only approval state machine transitions are allowed: a database
 * trigger enforces both (migration 0003).
 */
export const approvalRequests = pgTable(
  "approval_requests",
  {
    id: uuid().primaryKey(),
    /** Run the request belongs to. Deleting a run never removes its approvals. */
    runId: uuid("run_id").notNull(),
    subjectKind: approvalSubjectKind("subject_kind").notNull(),
    providerSessionId: varchar("provider_session_id", { length: 128 }),
    providerTurnId: varchar("provider_turn_id", { length: 128 }),
    providerRequestId: varchar("provider_request_id", {
      length: 128,
    }).notNull(),
    kind: approvalKind().notNull(),
    /** Sanitized, human-readable summary. Never the raw action payload. */
    summary: text().notNull(),
    /**
     * Redacted view of the action. Null on records made before previews, which
     * cannot be approved (migration 0006).
     */
    preview: jsonb(),
    /** Lowercase hex SHA-256 of the canonical action payload. */
    actionHash: char("action_hash", { length: 64 }).notNull(),
    policyVersionId: varchar("policy_version_id", { length: 128 }).notNull(),
    riskTier: approvalRiskTier("risk_tier").notNull(),
    state: approvalState().notNull().default("pending"),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (table) => [
    index("approval_requests_run_id_state_idx").on(table.runId, table.state),
    foreignKey({
      name: "approval_requests_run_id_fk",
      columns: [table.runId],
      foreignColumns: [runs.id],
    }).onDelete("restrict"),
    unique("approval_requests_native_subject_key")
      .on(
        table.runId,
        table.providerSessionId,
        table.providerTurnId,
        table.providerRequestId,
      )
      .nullsNotDistinct(),
    check(
      "approval_requests_action_hash_format",
      sql`${table.actionHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "approval_requests_summary_length",
      sql`char_length(${table.summary}) BETWEEN 1 AND 2000`,
    ),
    check(
      "approval_requests_preview_bounded",
      sql`${table.preview} IS NULL OR (jsonb_typeof(${table.preview}) = 'object' AND octet_length(${table.preview}::text) <= 32768)`,
    ),
    check(
      "approval_requests_expiry_after_request",
      sql`${table.expiresAt} > ${table.requestedAt}`,
    ),
    check(
      "approval_requests_consumed_at_matches_state",
      sql`(${table.state} = 'consumed') = (${table.consumedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * Append-only trace of every approval state change, in order. Sequence 0 is
 * the request itself. A trigger refuses UPDATE, DELETE and TRUNCATE
 * (migration 0003).
 */
export const approvalDecisions = pgTable(
  "approval_decisions",
  {
    approvalId: uuid("approval_id")
      .notNull()
      .references(() => approvalRequests.id, { onDelete: "restrict" }),
    seq: integer().notNull(),
    fromState: approvalState("from_state"),
    toState: approvalState("to_state").notNull(),
    actorKind: approvalActorKind("actor_kind").notNull(),
    actorId: varchar("actor_id", { length: 128 }),
    /** Short, sanitized reason, for example why an approval was revoked. */
    reason: varchar({ length: 200 }),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.approvalId, table.seq] }),
    check("approval_decisions_seq_nonnegative", sql`${table.seq} >= 0`),
    check(
      "approval_decisions_first_is_request",
      sql`(${table.seq} = 0) = (${table.fromState} IS NULL)`,
    ),
    check(
      "approval_decisions_owner_has_id",
      sql`${table.actorKind} <> 'owner' OR ${table.actorId} IS NOT NULL`,
    ),
  ],
);

export const documentScope = pgEnum("document_scope", ["owner", "project"]);

/** Only `active` documents are available. */
export const documentStatus = pgEnum("document_status", [
  "active",
  "missing",
  "conflict",
  "excluded",
]);

/** Who made a revision: the app, another editor, or the first scan of a file. */
export const documentRevisionOrigin = pgEnum("document_revision_origin", [
  "app",
  "external",
  "initial",
]);

/**
 * The identity and state of a Markdown file in a workspace. The file is the
 * source of truth. The workspace, scope and project never change (migration
 * 0008).
 */
export const documents = pgTable(
  "documents",
  {
    id: uuid().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scope: documentScope().notNull(),
    projectId: uuid("project_id"),
    /** Workspace-relative path as spelled on disk. */
    path: varchar({ length: 1024 }).notNull(),
    /** The path folded for case and Unicode normalization. */
    pathKey: text("path_key").notNull(),
    frontMatterId: varchar("front_matter_id", { length: 128 }),
    kind: varchar({ length: 40 }).notNull(),
    title: varchar({ length: 200 }).notNull(),
    status: documentStatus().notNull(),
    /** SHA-256 of the latest recorded revision. */
    currentRevision: char("current_revision", { length: 64 }).notNull(),
    /** The revision the search chunks were made from, and one that failed. */
    indexedRevision: char("indexed_revision", { length: 64 }),
    failedRevision: char("failed_revision", { length: 64 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    foreignKey({
      name: "documents_project_fk",
      columns: [table.projectId, table.workspaceId],
      foreignColumns: [projects.id, projects.workspaceId],
    }).onDelete("restrict"),
    check(
      "documents_project_exactly_for_project_scope",
      sql`(${table.scope} = 'project') = (${table.projectId} IS NOT NULL)`,
    ),
    uniqueIndex("documents_one_active_per_path_idx")
      .on(table.workspaceId, table.pathKey)
      .where(sql`${table.status} = 'active'`),
    index("documents_workspace_project_idx").on(
      table.workspaceId,
      table.projectId,
    ),
  ],
);

/** Revisions of a document, never changed or deleted. Content stays in files. */
export const documentRevisions = pgTable(
  "document_revisions",
  {
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "restrict" }),
    seq: integer().notNull(),
    sha256: char({ length: 64 }).notNull(),
    size: integer().notNull(),
    /** Blob in the workspace's private history. */
    gitObjectId: char("git_object_id", { length: 40 }).notNull(),
    origin: documentRevisionOrigin().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.seq] }),
    check("document_revisions_seq_positive", sql`${table.seq} >= 1`),
    check(
      "document_revisions_sha256_format",
      sql`${table.sha256} ~ '^[a-f0-9]{64}$'`,
    ),
    check("document_revisions_size_nonnegative", sql`${table.size} >= 0`),
  ],
);

/** What the last reconcile could not use. Paths and reasons, never content. */
export const documentProblems = pgTable(
  "document_problems",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    path: text().notNull(),
    reason: varchar({ length: 40 }).notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.path, table.reason] }),
  ],
);

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
/** A pgvector value of any dimension; rows are checked against their profile. */
const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => "vector",
  toDriver: (value) => JSON.stringify(value),
});

/**
 * Searchable pieces of an active document's current revision. A trigger removes
 * them when the document stops being active (migration 0009). The `simple`
 * configuration assumes no language.
 */
export const documentChunks = pgTable(
  "document_chunks",
  {
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "restrict" }),
    ordinal: integer().notNull(),
    revision: char({ length: 64 }).notNull(),
    /** UTF-16 offsets into the revision's text. */
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    title: text().notNull(),
    heading: text().notNull(),
    text: text().notNull(),
    search: tsvector()
      .notNull()
      .generatedAlwaysAs(
        sql`setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('simple', heading), 'B') || setweight(to_tsvector('simple', text), 'C')`,
      ),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.ordinal] }),
    index("document_chunks_search_idx").using("gin", table.search),
    check(
      "document_chunks_offsets",
      sql`${table.startOffset} >= 0 AND ${table.endOffset} >= ${table.startOffset}`,
    ),
  ],
);

/** A local embedding model. Vectors of different profiles are never compared. */
export const embeddingProfiles = pgTable(
  "embedding_profiles",
  {
    id: uuid().primaryKey().defaultRandom(),
    providerKind: text("provider_kind").notNull(),
    modelId: text("model_id").notNull(),
    version: text().notNull(),
    dimension: integer().notNull(),
    licence: text().notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique("embedding_profiles_identity").on(
      table.providerKind,
      table.modelId,
      table.version,
      table.dimension,
    ),
    unique("embedding_profiles_id_dimension").on(table.id, table.dimension),
    check("embedding_profiles_dimension", sql`${table.dimension} > 0`),
  ],
);

/** Removed with its chunk, so a vector never outlives the text it was made of. */
export const chunkEmbeddings = pgTable(
  "chunk_embeddings",
  {
    profileId: uuid("profile_id").notNull(),
    dimension: integer().notNull(),
    documentId: uuid("document_id").notNull(),
    ordinal: integer().notNull(),
    embedding: vector().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.profileId, table.documentId, table.ordinal],
    }),
    foreignKey({
      name: "chunk_embeddings_profile_fk",
      columns: [table.profileId, table.dimension],
      foreignColumns: [embeddingProfiles.id, embeddingProfiles.dimension],
    }),
    foreignKey({
      name: "chunk_embeddings_chunk_fk",
      columns: [table.documentId, table.ordinal],
      foreignColumns: [documentChunks.documentId, documentChunks.ordinal],
    }).onDelete("cascade"),
    index("chunk_embeddings_chunk_idx").on(table.documentId, table.ordinal),
    check(
      "chunk_embeddings_dimension",
      sql`vector_dims(${table.embedding}) = ${table.dimension}`,
    ),
  ],
);

export const claimKind = pgEnum("signal_claim_kind", [
  "fact",
  "anecdote",
  "forecast",
  "promotion",
  "opinion",
  "recommendation",
]);
export const claimStatus = pgEnum("signal_claim_status", [
  "unverified",
  "supported",
  "contradicted",
  "mixed",
]);
export const signalVerdict = pgEnum("signal_verdict", [
  "actionable",
  "worth_investigating",
  "already_known",
  "promotional",
  "insufficient_evidence",
]);

/**
 * An outside text the owner judges. Only `archived_at` ever changes, and rows
 * are never deleted (migration 0011, as for the signal tables below).
 */
export const signals = pgTable(
  "signals",
  {
    id: uuid().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    title: varchar({ length: 200 }).notNull(),
    content: text().notNull(),
    sha256: char({ length: 64 }).notNull(),
    sourceUrl: varchar("source_url", { length: 2048 }),
    author: varchar({ length: 200 }).notNull(),
    publishedOn: date("published_on"),
    question: varchar({ length: 2000 }).notNull(),
    createdAt: createdAt(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "signals_project_fk",
      columns: [table.projectId, table.workspaceId],
      foreignColumns: [projects.id, projects.workspaceId],
    }).onDelete("restrict"),
    unique("signals_project_sha256_key").on(table.projectId, table.sha256),
    unique("signals_id_project_id_key").on(table.id, table.projectId),
    check(
      "signals_content_size",
      sql`octet_length(${table.content}) BETWEEN 1 AND 204800`,
    ),
    check(
      "signals_sha256_matches",
      sql`${table.sha256} = encode(sha256(convert_to(${table.content}, 'UTF8')), 'hex')`,
    ),
    check("signals_source_url_scheme", sql`${table.sourceUrl} ~* '^https?://'`),
  ],
);

/** The identity of a claim. Its text lives in its versions. */
export const signalClaims = pgTable(
  "signal_claims",
  {
    id: uuid().primaryKey(),
    signalId: uuid("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "restrict" }),
    createdAt: createdAt(),
  },
  (table) => [
    unique("signal_claims_id_signal_key").on(table.id, table.signalId),
  ],
);

export const signalClaimVersions = pgTable(
  "signal_claim_versions",
  {
    claimId: uuid("claim_id").notNull(),
    signalId: uuid("signal_id").notNull(),
    version: integer().notNull(),
    statement: text().notNull(),
    excerpt: text(),
    /** UTF-16 offsets into the signal's text. */
    excerptStart: integer("excerpt_start"),
    excerptEnd: integer("excerpt_end"),
    kind: claimKind().notNull(),
    status: claimStatus().notNull(),
    evidence: jsonb().notNull(),
    /** Why the earlier version was corrected. */
    reason: text(),
    /** The run whose reply the owner accepted this from. */
    sourceRunId: uuid("source_run_id").references(() => runs.id, {
      onDelete: "restrict",
    }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.claimId, table.version] }),
    foreignKey({
      name: "signal_claim_versions_claim_fk",
      columns: [table.claimId, table.signalId],
      foreignColumns: [signalClaims.id, signalClaims.signalId],
    }).onDelete("restrict"),
    index("signal_claim_versions_signal_idx").on(table.signalId),
    check("signal_claim_versions_version", sql`${table.version} >= 1`),
    check(
      "signal_claim_versions_reason",
      sql`(${table.version} = 1) = (${table.reason} IS NULL)`,
    ),
    check(
      "signal_claim_versions_excerpt",
      sql`(${table.excerpt} IS NULL) = (${table.excerptStart} IS NULL) AND (${table.excerpt} IS NULL) = (${table.excerptEnd} IS NULL)`,
    ),
    // A model's word never counts as a check.
    check(
      "signal_claim_versions_source_run",
      sql`${table.sourceRunId} IS NULL OR ${table.status} = 'unverified'`,
    ),
    check(
      "signal_claim_versions_evidence",
      sql`CASE WHEN jsonb_typeof(${table.evidence}) = 'array' THEN ${table.status} = 'unverified' OR jsonb_array_length(${table.evidence}) > 0 ELSE false END`,
    ),
  ],
);

export const signalAssessments = pgTable(
  "signal_assessments",
  {
    signalId: uuid("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "restrict" }),
    version: integer().notNull(),
    verdict: signalVerdict().notNull(),
    summary: text().notNull(),
    limitations: text().notNull(),
    scores: jsonb().notNull(),
    weights: jsonb().notNull(),
    /** The run whose reply the owner accepted this from. */
    sourceRunId: uuid("source_run_id").references(() => runs.id, {
      onDelete: "restrict",
    }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.signalId, table.version] }),
    check("signal_assessments_version", sql`${table.version} >= 1`),
  ],
);

export const signalInsights = pgTable(
  "signal_insights",
  {
    id: uuid().primaryKey(),
    signalId: uuid("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "restrict" }),
    statement: text().notNull(),
    implications: text().notNull(),
    tags: text().array().notNull(),
    /** The run whose reply the owner accepted this from. */
    sourceRunId: uuid("source_run_id").references(() => runs.id, {
      onDelete: "restrict",
    }),
    createdAt: createdAt(),
  },
  (table) => [
    unique("signal_insights_id_signal_key").on(table.id, table.signalId),
    index("signal_insights_signal_idx").on(table.signalId),
  ],
);

/** An insight links only claims of its own signal. */
export const signalInsightClaims = pgTable(
  "signal_insight_claims",
  {
    insightId: uuid("insight_id").notNull(),
    claimId: uuid("claim_id").notNull(),
    signalId: uuid("signal_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.insightId, table.claimId] }),
    foreignKey({
      name: "signal_insight_claims_insight_fk",
      columns: [table.insightId, table.signalId],
      foreignColumns: [signalInsights.id, signalInsights.signalId],
    }).onDelete("restrict"),
    foreignKey({
      name: "signal_insight_claims_claim_fk",
      columns: [table.claimId, table.signalId],
      foreignColumns: [signalClaims.id, signalClaims.signalId],
    }).onDelete("restrict"),
  ],
);

/*
 * The opportunity pipeline. An opportunity belongs to one project; everything
 * else belongs to one opportunity. Records are never deleted, and triggers
 * (end of the migration) keep revisions, decisions, weights, scores, threshold
 * changes and observations unchanged.
 */
export const opportunities = pgTable(
  "opportunities",
  {
    id: uuid().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    stage: text().notNull().default("captured"),
    /** The pipeline stage held before it was parked or rejected. */
    resumeStage: text("resume_stage"),
    revision: integer().notNull().default(1),
    /** Number of stage decisions so far. */
    decisionSeq: integer("decision_seq").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("opportunities_project_id_idx").on(table.projectId),
    unique("opportunities_id_project_id_key").on(table.id, table.projectId),
    check(
      "opportunities_stage",
      sql`${table.stage} IN ('captured', 'screening', 'researching', 'validating', 'validated', 'venture', 'parked', 'rejected')`,
    ),
    check(
      "opportunities_resume_stage",
      sql`(${table.stage} IN ('parked', 'rejected')) = (${table.resumeStage} IS NOT NULL) AND (${table.resumeStage} IS NULL OR ${table.resumeStage} IN ('captured', 'screening', 'researching', 'validating', 'validated'))`,
    ),
  ],
);

const opportunityId = () =>
  uuid("opportunity_id")
    .notNull()
    .references(() => opportunities.id, { onDelete: "restrict" });

/** Every version of the record. The opportunity names the current one. */
export const opportunityRevisions = pgTable(
  "opportunity_revisions",
  {
    opportunityId: opportunityId(),
    seq: integer().notNull(),
    fields: jsonb().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.opportunityId, table.seq] }),
    check("opportunity_revisions_seq", sql`${table.seq} >= 1`),
    check(
      "opportunity_revisions_name",
      sql`coalesce(char_length(${table.fields} ->> 'name'), 0) >= 1`,
    ),
  ],
);

export const opportunityDecisions = pgTable(
  "opportunity_decisions",
  {
    opportunityId: opportunityId(),
    seq: integer().notNull(),
    fromStage: text("from_stage").notNull(),
    toStage: text("to_stage").notNull(),
    rationale: text().notNull(),
    alternatives: text().notNull(),
    /** For `validated`: the experiments the owner confirmed. */
    evidence: jsonb(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.opportunityId, table.seq] }),
    check("opportunity_decisions_seq", sql`${table.seq} >= 1`),
    check(
      "opportunity_decisions_rationale",
      sql`char_length(${table.rationale}) >= 1`,
    ),
    check(
      "opportunity_decisions_evidence",
      sql`${table.toStage} <> 'validated' OR coalesce(jsonb_array_length(${table.evidence}), 0) >= 1`,
    ),
    check(
      "opportunity_decisions_venture",
      sql`${table.toStage} <> 'venture' OR ${table.fromStage} = 'validated'`,
    ),
  ],
);

/** A project's scoring weights. Version 1 is the built-in default, not stored. */
export const opportunityWeights = pgTable(
  "opportunity_weights",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    version: integer().notNull(),
    weights: jsonb().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.version] }),
    check("opportunity_weights_version", sql`${table.version} >= 2`),
  ],
);

export const opportunityScores = pgTable(
  "opportunity_scores",
  {
    opportunityId: opportunityId(),
    version: integer().notNull(),
    weightsVersion: integer("weights_version").notNull(),
    /** Copied, so a score keeps the weights it was made with. */
    weights: jsonb().notNull(),
    dimensions: jsonb().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.opportunityId, table.version] }),
    check("opportunity_scores_version", sql`${table.version} >= 1`),
  ],
);

export const opportunityHypotheses = pgTable(
  "opportunity_hypotheses",
  {
    id: uuid().primaryKey(),
    opportunityId: opportunityId(),
    statement: text().notNull(),
    status: text().notNull().default("open"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique("opportunity_hypotheses_opportunity_id_id_key").on(
      table.opportunityId,
      table.id,
    ),
    check(
      "opportunity_hypotheses_statement",
      sql`char_length(${table.statement}) >= 1`,
    ),
    check(
      "opportunity_hypotheses_status",
      sql`${table.status} IN ('open', 'supported', 'contradicted')`,
    ),
  ],
);

export const opportunityExperiments = pgTable(
  "opportunity_experiments",
  {
    id: uuid().primaryKey(),
    opportunityId: opportunityId(),
    hypothesisId: uuid("hypothesis_id").notNull(),
    state: text().notNull().default("draft"),
    type: text().notNull(),
    population: text().notNull(),
    method: text().notNull(),
    measure: text().notNull(),
    successThreshold: text("success_threshold").notNull(),
    plannedStart: date("planned_start"),
    plannedEnd: date("planned_end"),
    costCeilingMinor: bigint("cost_ceiling_minor", { mode: "number" }),
    currency: char({ length: 3 }),
    outcome: text(),
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "opportunity_experiments_hypothesis_fk",
      columns: [table.opportunityId, table.hypothesisId],
      foreignColumns: [
        opportunityHypotheses.opportunityId,
        opportunityHypotheses.id,
      ],
    }).onDelete("restrict"),
    index("opportunity_experiments_opportunity_id_idx").on(table.opportunityId),
    check(
      "opportunity_experiments_state",
      sql`${table.state} IN ('draft', 'planned', 'running', 'completed', 'abandoned')`,
    ),
    check(
      "opportunity_experiments_type",
      sql`${table.type} IN ('interview', 'paid_pilot', 'landing_page', 'outreach', 'usability', 'pricing', 'technical')`,
    ),
    check(
      "opportunity_experiments_planned",
      sql`${table.state} IN ('draft', 'abandoned') OR (${table.measure} <> '' AND ${table.successThreshold} <> '')`,
    ),
    check(
      "opportunity_experiments_outcome",
      sql`(${table.state} = 'completed') = (${table.outcome} IS NOT NULL) AND (${table.outcome} IS NULL OR ${table.outcome} IN ('met', 'not_met', 'inconclusive'))`,
    ),
    check(
      "opportunity_experiments_ended",
      sql`(${table.state} IN ('completed', 'abandoned')) = (${table.endedAt} IS NOT NULL)`,
    ),
    check(
      "opportunity_experiments_cost",
      sql`(${table.costCeilingMinor} IS NULL) = (${table.currency} IS NULL) AND (${table.costCeilingMinor} IS NULL OR ${table.costCeilingMinor} >= 0)`,
    ),
  ],
);

const experimentId = () =>
  uuid("experiment_id")
    .notNull()
    .references(() => opportunityExperiments.id, { onDelete: "restrict" });

export const opportunityThresholdChanges = pgTable(
  "opportunity_threshold_changes",
  {
    experimentId: experimentId(),
    /** The experiment revision that replaced the value. */
    revision: integer().notNull(),
    previousThreshold: text("previous_threshold").notNull(),
    newThreshold: text("new_threshold").notNull(),
    reason: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.experimentId, table.revision] }),
    check(
      "opportunity_threshold_changes_reason",
      sql`char_length(${table.reason}) >= 1`,
    ),
  ],
);

export const opportunityObservations = pgTable(
  "opportunity_observations",
  {
    id: uuid().primaryKey(),
    experimentId: experimentId(),
    observedOn: date("observed_on").notNull(),
    what: text().notNull(),
    source: text().notNull(),
    quantity: doublePrecision(),
    /** Whether it is what someone said or what they did. */
    kind: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("opportunity_observations_experiment_id_idx").on(table.experimentId),
    check(
      "opportunity_observations_content",
      sql`char_length(${table.what}) >= 1 AND char_length(${table.source}) >= 1`,
    ),
    check(
      "opportunity_observations_kind",
      sql`${table.kind} IN ('said', 'did')`,
    ),
  ],
);

/** Which context a project's turns use. The revision rises on each change. */
export const projectContextSettings = pgTable("project_context_settings", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "restrict" }),
  revision: integer().notNull(),
  ownerProfile: boolean("owner_profile").notNull(),
  /** Whether the owner may start web research in this project. */
  research: boolean().notNull().default(false),
});

/** Documents the owner marked as constraints or preferences of a project. */
export const projectContextItems = pgTable(
  "project_context_items",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "restrict" }),
    role: varchar({ length: 16 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.documentId] }),
    check(
      "project_context_items_role",
      sql`${table.role} IN ('constraint', 'preference')`,
    ),
  ],
);

/** What a turn was given to work with. Never changed or deleted. */
export const runContextManifests = pgTable("run_context_manifests", {
  id: uuid().primaryKey(),
  runId: uuid("run_id")
    .notNull()
    .unique()
    .references(() => runs.id, { onDelete: "restrict" }),
  manifest: jsonb().notNull(),
  createdAt: createdAt(),
});

/** What the worker sent and withheld. Written once. */
export const runContextOutcomes = pgTable("run_context_outcomes", {
  runId: uuid("run_id")
    .primaryKey()
    .references(() => runs.id, { onDelete: "restrict" }),
  outcome: jsonb().notNull(),
  createdAt: createdAt(),
});

/**
 * A reviewed change to a project document or the owner profile. Versions and
 * events are append-only and proposals are never deleted (migration 0014).
 */
export const knowledgeProposals = pgTable(
  "knowledge_proposals",
  {
    id: uuid().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    sourceMessageId: uuid("source_message_id").references(() => messages.id, {
      onDelete: "restrict",
    }),
    sourceRunId: uuid("source_run_id").references(() => runs.id, {
      onDelete: "restrict",
    }),
    sourceDocumentId: uuid("source_document_id").references(
      () => documents.id,
      { onDelete: "restrict" },
    ),
    /** A saved insight, stage decision, completed experiment or corrected claim. */
    sourceKind: varchar("source_kind", { length: 12 }),
    /**
     * For a decision this is the opportunity, and the number names it. For a
     * claim the number is its version.
     */
    sourceRecordId: uuid("source_record_id"),
    sourceRecordSeq: integer("source_record_seq"),
    /** Of the document revision, or of the text built from the record. */
    sourceSha256: char("source_sha256", { length: 64 }),
    /**
     * The assessment of a research run, which the app writes without asking
     * while the document holds only what the app wrote.
     */
    automatic: boolean().notNull().default(false),
    state: varchar({ length: 12 }).notNull(),
    version: integer().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "knowledge_proposals_one_source",
      sql`num_nonnulls(${table.sourceMessageId}, ${table.sourceDocumentId}, ${table.sourceRecordId}) = 1`,
    ),
    check(
      "knowledge_proposals_document_revision",
      sql`(${table.sourceMessageId} IS NULL) = (${table.sourceSha256} IS NOT NULL)`,
    ),
    check(
      "knowledge_proposals_record",
      sql`(${table.sourceRecordId} IS NULL) = (${table.sourceKind} IS NULL)
        AND (${table.sourceKind} IS NULL OR ${table.sourceKind} IN ('insight', 'decision', 'experiment', 'claim'))
        AND (${table.sourceKind} IS NOT NULL AND ${table.sourceKind} IN ('decision', 'claim')) = (${table.sourceRecordSeq} IS NOT NULL)`,
    ),
    check(
      "knowledge_proposals_state",
      sql`${table.state} IN ('proposed', 'rejected', 'approved', 'applied', 'conflicted', 'undone')`,
    ),
    index("knowledge_proposals_project_idx").on(table.projectId),
    uniqueIndex("knowledge_proposals_automatic_run")
      .on(table.sourceRunId)
      .where(sql`${table.automatic}`),
    check(
      "knowledge_proposals_automatic",
      sql`NOT ${table.automatic} OR (${table.sourceRunId} IS NOT NULL AND ${table.sourceMessageId} IS NOT NULL)`,
    ),
  ],
);

export const knowledgeProposalVersions = pgTable(
  "knowledge_proposal_versions",
  {
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => knowledgeProposals.id, { onDelete: "restrict" }),
    version: integer().notNull(),
    /** `model`: may contain a model's words. Never returns to `owner`. */
    author: varchar({ length: 8 }).notNull(),
    text: text().notNull(),
    /** Rests on a captured signal whose claims are not all supported. */
    outside: boolean().notNull().default(false),
    textSha256: char("text_sha256", { length: 64 }).notNull(),
    kind: varchar({ length: 16 }).notNull(),
    reason: text().notNull(),
    mode: varchar({ length: 8 }).notNull(),
    scope: documentScope().notNull(),
    path: varchar({ length: 1024 }).notNull(),
    title: varchar({ length: 200 }).notNull(),
    documentId: uuid("document_id").references(() => documents.id, {
      onDelete: "restrict",
    }),
    passage: text(),
    /** Null for a new document. */
    expectedRevision: char("expected_revision", { length: 64 }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.proposalId, table.version] }),
    check(
      "knowledge_proposal_versions_author",
      sql`${table.author} IN ('model', 'owner')`,
    ),
    check(
      "knowledge_proposal_versions_kind",
      sql`${table.kind} IN ('fact', 'research_note', 'preference', 'strategy')`,
    ),
    check(
      "knowledge_proposal_versions_target",
      sql`${table.mode} IN ('create', 'append', 'replace')
        AND (${table.mode} = 'create') = (${table.expectedRevision} IS NULL)
        AND (${table.mode} = 'create') = (${table.documentId} IS NULL)
        AND (${table.mode} = 'replace') = (${table.passage} IS NOT NULL)`,
    ),
  ],
);

/** The owner's decisions and what happened when they were carried out. */
export const knowledgeProposalEvents = pgTable(
  "knowledge_proposal_events",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    proposalId: uuid("proposal_id").notNull(),
    version: integer().notNull(),
    type: varchar({ length: 16 }).notNull(),
    /** The owner's reason, or why a step failed. Never document text. */
    note: text(),
    /** The revision an approval would produce, or one that was written. */
    resultSha256: char("result_sha256", { length: 64 }),
    /** The target's latest revision number when it was approved. */
    baseSeq: integer("base_seq"),
    documentId: uuid("document_id").references(() => documents.id, {
      onDelete: "restrict",
    }),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: "knowledge_proposal_events_version_fk",
      columns: [table.proposalId, table.version],
      foreignColumns: [
        knowledgeProposalVersions.proposalId,
        knowledgeProposalVersions.version,
      ],
    }).onDelete("restrict"),
    check(
      "knowledge_proposal_events_type",
      sql`${table.type} IN ('approved', 'rejected', 'apply_failed', 'applied', 'conflicted', 'undone')`,
    ),
  ],
);

/*
 * Links from an opportunity to a signal, or to one of its insights. Both ends
 * are in one project (composite keys). A link is never deleted; removing it
 * only sets `removed_at` (trigger at the end of the migration).
 */
export const opportunityLinks = pgTable(
  "opportunity_links",
  {
    id: uuid().primaryKey(),
    projectId: uuid("project_id").notNull(),
    opportunityId: uuid("opportunity_id").notNull(),
    /** The linked signal, or the signal of the linked insight. */
    signalId: uuid("signal_id").notNull(),
    insightId: uuid("insight_id"),
    role: text().notNull(),
    note: text().notNull(),
    createdAt: createdAt(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "opportunity_links_opportunity_fk",
      columns: [table.opportunityId, table.projectId],
      foreignColumns: [opportunities.id, opportunities.projectId],
    }).onDelete("restrict"),
    foreignKey({
      name: "opportunity_links_signal_fk",
      columns: [table.signalId, table.projectId],
      foreignColumns: [signals.id, signals.projectId],
    }).onDelete("restrict"),
    foreignKey({
      name: "opportunity_links_insight_fk",
      columns: [table.insightId, table.signalId],
      foreignColumns: [signalInsights.id, signalInsights.signalId],
    }).onDelete("restrict"),
    uniqueIndex("opportunity_links_active_signal_idx")
      .on(table.opportunityId, table.signalId)
      .where(sql`${table.removedAt} IS NULL AND ${table.insightId} IS NULL`),
    uniqueIndex("opportunity_links_active_insight_idx")
      .on(table.opportunityId, table.insightId)
      .where(
        sql`${table.removedAt} IS NULL AND ${table.insightId} IS NOT NULL`,
      ),
    index("opportunity_links_signal_id_idx").on(table.signalId),
    check(
      "opportunity_links_role",
      sql`${table.role} IN ('supports', 'contradicts', 'background')`,
    ),
  ],
);

/*
 * Ventures. A project has at most one, made from one of its opportunities by a
 * decision; that opportunity then no longer changes. Records are never deleted,
 * and triggers (end of the migration) keep revisions and decisions unchanged.
 */
export const ventures = pgTable(
  "ventures",
  {
    id: uuid().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    opportunityId: uuid("opportunity_id").notNull(),
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    foreignKey({
      name: "ventures_opportunity_fk",
      columns: [table.opportunityId, table.projectId],
      foreignColumns: [opportunities.id, opportunities.projectId],
    }).onDelete("restrict"),
    unique("ventures_project_id_key").on(table.projectId),
  ],
);

const ventureId = () =>
  uuid("venture_id")
    .notNull()
    .references(() => ventures.id, { onDelete: "restrict" });

/** Every version of the record. The venture names the current one. */
export const ventureRevisions = pgTable(
  "venture_revisions",
  {
    ventureId: ventureId(),
    seq: integer().notNull(),
    fields: jsonb().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.ventureId, table.seq] }),
    check("venture_revisions_seq", sql`${table.seq} >= 1`),
    check(
      "venture_revisions_name",
      sql`coalesce(char_length(${table.fields} ->> 'name'), 0) >= 1`,
    ),
  ],
);

export const ventureTasks = pgTable(
  "venture_tasks",
  {
    id: uuid().primaryKey(),
    ventureId: ventureId(),
    title: text().notNull(),
    notes: text().notNull(),
    status: text().notNull(),
    priority: text().notNull(),
    dueOn: date("due_on"),
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("venture_tasks_venture_id_idx").on(table.ventureId),
    check("venture_tasks_title", sql`char_length(${table.title}) >= 1`),
    check(
      "venture_tasks_status",
      sql`${table.status} IN ('open', 'in_progress', 'done', 'cancelled')`,
    ),
    check(
      "venture_tasks_priority",
      sql`${table.priority} IN ('low', 'normal', 'high')`,
    ),
  ],
);

export const ventureMilestones = pgTable(
  "venture_milestones",
  {
    id: uuid().primaryKey(),
    ventureId: ventureId(),
    title: text().notNull(),
    targetOn: date("target_on"),
    status: text().notNull(),
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("venture_milestones_venture_id_idx").on(table.ventureId),
    check("venture_milestones_title", sql`char_length(${table.title}) >= 1`),
    check(
      "venture_milestones_status",
      sql`${table.status} IN ('planned', 'reached', 'dropped')`,
    ),
  ],
);

export const ventureDecisions = pgTable(
  "venture_decisions",
  {
    id: uuid().primaryKey(),
    ventureId: ventureId(),
    decidedOn: date("decided_on").notNull(),
    decision: text().notNull(),
    rationale: text().notNull(),
    alternatives: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("venture_decisions_venture_id_idx").on(table.ventureId),
    check(
      "venture_decisions_content",
      sql`char_length(${table.decision}) >= 1 AND char_length(${table.rationale}) >= 1`,
    ),
  ],
);

/** What is measured: money in a currency, or a number with a unit. */
export const ventureMetrics = pgTable(
  "venture_metrics",
  {
    id: uuid().primaryKey(),
    ventureId: ventureId(),
    name: text().notNull(),
    meaning: text().notNull(),
    /** Fixed, like the unit: recorded amounts are in it. */
    currency: char({ length: 3 }),
    unit: text().notNull(),
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("venture_metrics_name_idx").on(
      table.ventureId,
      sql`lower(${table.name})`,
    ),
    check("venture_metrics_name", sql`char_length(${table.name}) >= 1`),
    check(
      "venture_metrics_unit",
      sql`(${table.currency} IS NULL) = (${table.unit} <> '')`,
    ),
  ],
);

/**
 * The amounts of a metric. A correction is the next version for the same
 * period and kind, so the earlier amount stays.
 */
export const ventureMetricValues = pgTable(
  "venture_metric_values",
  {
    metricId: uuid("metric_id")
      .notNull()
      .references(() => ventureMetrics.id, { onDelete: "restrict" }),
    periodStart: date("period_start").notNull(),
    periodEnd: date("period_end").notNull(),
    kind: text().$type<"actual" | "forecast">().notNull(),
    version: integer().notNull(),
    /** Null is unknown, never zero. */
    amount: numeric(),
    source: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      name: "venture_metric_values_pk",
      columns: [
        table.metricId,
        table.periodStart,
        table.periodEnd,
        table.kind,
        table.version,
      ],
    }),
    check("venture_metric_values_version", sql`${table.version} >= 1`),
    check(
      "venture_metric_values_period",
      sql`${table.periodStart} <= ${table.periodEnd}`,
    ),
    check(
      "venture_metric_values_kind",
      sql`${table.kind} IN ('actual', 'forecast')`,
    ),
    check(
      "venture_metric_values_amount",
      sql`${table.amount} IS NULL OR (abs(${table.amount}) < 1e15 AND scale(${table.amount}) <= 6)`,
    ),
    check(
      "venture_metric_values_source",
      sql`char_length(${table.source}) >= 1`,
    ),
  ],
);

/*
 * Leads and outreach, entered by the owner. A lead names a company and maybe
 * one of its contacts, and the opportunity it is for; all are in one project
 * (composite keys). Nothing is deleted. Triggers (end of the migration) keep
 * recorded text and history unchanged and refuse outgoing contact with anyone
 * marked do-not-contact.
 */
export const growthCompanies = pgTable(
  "growth_companies",
  {
    id: uuid().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    name: text().notNull(),
    /** Identifiers are normalised, and fixed once known. */
    domain: text(),
    profile: text(),
    source: text().notNull(),
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique("growth_companies_id_project_id_key").on(table.id, table.projectId),
    unique("growth_companies_domain_key").on(table.projectId, table.domain),
    // An address keeps its letter case, which does not tell two pages apart.
    uniqueIndex("growth_companies_profile_key").on(
      table.projectId,
      sql`lower(${table.profile})`,
    ),
    check(
      "growth_companies_content",
      sql`char_length(${table.name}) >= 1 AND char_length(${table.source}) >= 1`,
    ),
    check(
      "growth_companies_identifier",
      sql`num_nonnulls(${table.domain}, ${table.profile}) >= 1 AND ${table.domain} <> '' AND ${table.profile} <> ''`,
    ),
  ],
);

export const growthContacts = pgTable(
  "growth_contacts",
  {
    id: uuid().primaryKey(),
    projectId: uuid("project_id").notNull(),
    companyId: uuid("company_id").notNull(),
    name: text().notNull(),
    /** Empty means unknown. */
    role: text().notNull(),
    email: text(),
    profile: text(),
    source: text().notNull(),
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    foreignKey({
      name: "growth_contacts_company_fk",
      columns: [table.companyId, table.projectId],
      foreignColumns: [growthCompanies.id, growthCompanies.projectId],
    }).onDelete("restrict"),
    unique("growth_contacts_id_company_id_key").on(table.id, table.companyId),
    unique("growth_contacts_email_key").on(table.projectId, table.email),
    uniqueIndex("growth_contacts_profile_key").on(
      table.projectId,
      sql`lower(${table.profile})`,
    ),
    index("growth_contacts_company_id_idx").on(table.companyId),
    check(
      "growth_contacts_content",
      sql`char_length(${table.name}) >= 1 AND char_length(${table.source}) >= 1`,
    ),
    check(
      "growth_contacts_identifier",
      sql`num_nonnulls(${table.email}, ${table.profile}) >= 1 AND ${table.email} <> '' AND ${table.profile} <> ''`,
    ),
  ],
);

/**
 * Do-not-contact decisions about a company or a contact. The one with the
 * highest number holds.
 */
export const growthMarks = pgTable(
  "growth_marks",
  {
    id: uuid().primaryKey(),
    companyId: uuid("company_id").references(() => growthCompanies.id, {
      onDelete: "restrict",
    }),
    contactId: uuid("contact_id").references(() => growthContacts.id, {
      onDelete: "restrict",
    }),
    seq: integer().notNull(),
    action: text().$type<"marked" | "lifted">().notNull(),
    reason: text().notNull(),
    decidedOn: date("decided_on").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique("growth_marks_company_seq_key").on(table.companyId, table.seq),
    unique("growth_marks_contact_seq_key").on(table.contactId, table.seq),
    check(
      "growth_marks_target",
      sql`num_nonnulls(${table.companyId}, ${table.contactId}) = 1`,
    ),
    // Marks and lifts take turns, starting with a mark.
    check(
      "growth_marks_action",
      sql`${table.seq} >= 1 AND ${table.action} = CASE WHEN ${table.seq} % 2 = 1 THEN 'marked' ELSE 'lifted' END`,
    ),
    check("growth_marks_reason", sql`char_length(${table.reason}) >= 1`),
  ],
);

export const growthLeads = pgTable(
  "growth_leads",
  {
    id: uuid().primaryKey(),
    projectId: uuid("project_id").notNull(),
    companyId: uuid("company_id").notNull(),
    contactId: uuid("contact_id"),
    /** Also when it became a venture: a venture has one opportunity. */
    opportunityId: uuid("opportunity_id").notNull(),
    stage: text().notNull().default("new"),
    /** Number of stage moves so far. */
    moveSeq: integer("move_seq").notNull().default(0),
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    foreignKey({
      name: "growth_leads_company_fk",
      columns: [table.companyId, table.projectId],
      foreignColumns: [growthCompanies.id, growthCompanies.projectId],
    }).onDelete("restrict"),
    foreignKey({
      name: "growth_leads_contact_fk",
      columns: [table.contactId, table.companyId],
      foreignColumns: [growthContacts.id, growthContacts.companyId],
    }).onDelete("restrict"),
    foreignKey({
      name: "growth_leads_opportunity_fk",
      columns: [table.opportunityId, table.projectId],
      foreignColumns: [opportunities.id, opportunities.projectId],
    }).onDelete("restrict"),
    index("growth_leads_project_id_idx").on(table.projectId),
    check(
      "growth_leads_stage",
      sql`${table.stage} IN ('new', 'qualified', 'draft_ready', 'contacted', 'replied', 'converted', 'closed')`,
    ),
  ],
);

const leadId = () =>
  uuid("lead_id")
    .notNull()
    .references(() => growthLeads.id, { onDelete: "restrict" });

/** Every version of what the owner observed and judged about a lead. */
export const growthLeadRevisions = pgTable(
  "growth_lead_revisions",
  {
    leadId: leadId(),
    seq: integer().notNull(),
    fields: jsonb().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.leadId, table.seq] }),
    check("growth_lead_revisions_seq", sql`${table.seq} >= 1`),
  ],
);

export const growthLeadMoves = pgTable(
  "growth_lead_moves",
  {
    leadId: leadId(),
    seq: integer().notNull(),
    fromStage: text("from_stage").notNull(),
    toStage: text("to_stage").notNull(),
    note: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.leadId, table.seq] }),
    check(
      "growth_lead_moves_allowed",
      sql`${table.seq} >= 1 AND (${table.fromStage}, ${table.toStage}) IN (
        ('new', 'qualified'), ('qualified', 'draft_ready'),
        ('draft_ready', 'qualified'), ('draft_ready', 'contacted'),
        ('contacted', 'replied'), ('replied', 'converted'),
        ('new', 'closed'), ('qualified', 'closed'), ('draft_ready', 'closed'),
        ('contacted', 'closed'), ('replied', 'closed'), ('closed', 'qualified'),
        ('qualified', 'replied'), ('converted', 'closed'))`,
    ),
  ],
);

export const growthDrafts = pgTable(
  "growth_drafts",
  {
    id: uuid().primaryKey(),
    leadId: leadId(),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
  },
  (table) => [
    unique("growth_drafts_id_lead_id_key").on(table.id, table.leadId),
    index("growth_drafts_lead_id_idx").on(table.leadId),
  ],
);

export const growthDraftVersions = pgTable(
  "growth_draft_versions",
  {
    draftId: uuid("draft_id").notNull(),
    version: integer().notNull(),
    leadId: uuid("lead_id").notNull(),
    /** The version of the lead, and so the signal, it was written for. */
    leadRevision: integer("lead_revision").notNull(),
    channel: text().$type<"email" | "profile" | "web_form">().notNull(),
    subject: text().notNull(),
    body: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.version] }),
    foreignKey({
      name: "growth_draft_versions_draft_fk",
      columns: [table.draftId, table.leadId],
      foreignColumns: [growthDrafts.id, growthDrafts.leadId],
    }).onDelete("restrict"),
    foreignKey({
      name: "growth_draft_versions_lead_revision_fk",
      columns: [table.leadId, table.leadRevision],
      foreignColumns: [growthLeadRevisions.leadId, growthLeadRevisions.seq],
    }).onDelete("restrict"),
    check("growth_draft_versions_version", sql`${table.version} >= 1`),
    check(
      "growth_draft_versions_channel",
      sql`${table.channel} IN ('email', 'profile', 'web_form')`,
    ),
    check("growth_draft_versions_body", sql`char_length(${table.body}) >= 1`),
  ],
);

/** The owner's approval of one version, for one recipient and channel. */
export const growthApprovals = pgTable(
  "growth_approvals",
  {
    draftId: uuid("draft_id").notNull(),
    version: integer().notNull(),
    channel: text().notNull(),
    recipient: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.version] }),
    foreignKey({
      name: "growth_approvals_version_fk",
      columns: [table.draftId, table.version],
      foreignColumns: [
        growthDraftVersions.draftId,
        growthDraftVersions.version,
      ],
    }).onDelete("restrict"),
  ],
);

/** What happened, recorded by hand. Only a sent message names a draft. */
export const growthInteractions = pgTable(
  "growth_interactions",
  {
    id: uuid().primaryKey(),
    leadId: leadId(),
    type: text()
      .$type<
        | "sent"
        | "inquiry"
        | "reply"
        | "positive_reply"
        | "meeting"
        | "conversion"
        | "opt_out"
      >()
      .notNull(),
    occurredOn: date("occurred_on").notNull(),
    note: text().notNull(),
    draftId: uuid("draft_id"),
    draftVersion: integer("draft_version"),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: "growth_interactions_approval_fk",
      columns: [table.draftId, table.draftVersion],
      foreignColumns: [growthApprovals.draftId, growthApprovals.version],
    }).onDelete("restrict"),
    foreignKey({
      name: "growth_interactions_draft_fk",
      columns: [table.draftId, table.leadId],
      foreignColumns: [growthDrafts.id, growthDrafts.leadId],
    }).onDelete("restrict"),
    // An approval covers one message.
    unique("growth_interactions_approval_key").on(
      table.draftId,
      table.draftVersion,
    ),
    index("growth_interactions_lead_id_idx").on(table.leadId),
    check(
      "growth_interactions_type",
      sql`${table.type} IN ('sent', 'inquiry', 'reply', 'positive_reply', 'meeting', 'conversion', 'opt_out')`,
    ),
    check(
      "growth_interactions_draft",
      sql`num_nonnulls(${table.draftId}, ${table.draftVersion}) = CASE WHEN ${table.type} = 'sent' THEN 2 ELSE 0 END`,
    ),
  ],
);

/**
 * What the owner corrected about an interaction. The last one holds; without a
 * type and a day it did not happen.
 */
export const growthCorrections = pgTable(
  "growth_corrections",
  {
    interactionId: uuid("interaction_id")
      .notNull()
      .references(() => growthInteractions.id, { onDelete: "restrict" }),
    seq: integer().notNull(),
    type: text().$type<(typeof growthInteractions.$inferSelect)["type"]>(),
    occurredOn: date("occurred_on"),
    note: text().notNull(),
    reason: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.interactionId, table.seq] }),
    check(
      "growth_corrections_type",
      sql`${table.type} IN ('sent', 'inquiry', 'reply', 'positive_reply', 'meeting', 'conversion', 'opt_out')`,
    ),
    check(
      "growth_corrections_happened",
      sql`${table.seq} >= 1 AND num_nonnulls(${table.type}, ${table.occurredOn}) IN (0, 2)`,
    ),
    check("growth_corrections_reason", sql`char_length(${table.reason}) >= 1`),
  ],
);
