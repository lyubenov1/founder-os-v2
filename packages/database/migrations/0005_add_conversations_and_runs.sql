CREATE TYPE "public"."billing_mode" AS ENUM('plan', 'api', 'local', 'manual');--> statement-breakpoint
CREATE TYPE "public"."message_role" AS ENUM('user', 'assistant');--> statement-breakpoint
CREATE TYPE "public"."message_status" AS ENUM('pending', 'streaming', 'completed', 'failed', 'cancelled', 'interrupted');--> statement-breakpoint
CREATE TYPE "public"."provider_id" AS ENUM('codex-app-server', 'claude-code', 'fixture');--> statement-breakpoint
CREATE TYPE "public"."run_interrupt_cause" AS ENUM('cancel_requested', 'provider_disconnected', 'process_exited', 'timeout', 'worker_lost');--> statement-breakpoint
CREATE TYPE "public"."run_kind" AS ENUM('chat');--> statement-breakpoint
CREATE TYPE "public"."run_side_effects" AS ENUM('none', 'possible', 'unknown');--> statement-breakpoint
CREATE TYPE "public"."run_state" AS ENUM('queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled', 'interrupted');--> statement-breakpoint
CREATE TYPE "public"."run_termination_intent" AS ENUM('owner_cancel', 'worker_shutdown', 'contract_violation');--> statement-breakpoint
CREATE TABLE "conversation_branches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"parent_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_branches_conversation_id_id_key" UNIQUE("conversation_id","id")
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"title" varchar(200) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "conversations_title_length" CHECK (char_length("conversations"."title") >= 1)
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"role" "message_role" NOT NULL,
	"status" "message_status" NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "messages_conversation_id_id_key" UNIQUE("conversation_id","id"),
	CONSTRAINT "messages_branch_id_position_key" UNIQUE("branch_id","position"),
	CONSTRAINT "messages_position_positive" CHECK ("messages"."position" >= 1),
	CONSTRAINT "messages_user_content" CHECK ("messages"."role" <> 'user' OR ("messages"."status" = 'completed' AND char_length("messages"."content") BETWEEN 1 AND 262144)),
	CONSTRAINT "messages_completed_at_when_final" CHECK (("messages"."status" IN ('pending', 'streaming')) = ("messages"."completed_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "run_events" (
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"type" varchar(40) NOT NULL,
	"event" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_events_run_id_seq_pk" PRIMARY KEY("run_id","seq"),
	CONSTRAINT "run_events_seq_positive" CHECK ("run_events"."seq" >= 1),
	CONSTRAINT "run_events_type_matches" CHECK ("run_events"."event" ->> 'type' = "run_events"."type")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "run_kind" NOT NULL,
	"conversation_id" uuid,
	"branch_id" uuid,
	"user_message_id" uuid,
	"assistant_message_id" uuid,
	"parent_run_id" uuid,
	"state" "run_state" DEFAULT 'queued' NOT NULL,
	"provider_id" "provider_id" NOT NULL,
	"model_id" varchar(100),
	"billing_mode" "billing_mode" NOT NULL,
	"contract_version" integer NOT NULL,
	"agent_version_id" varchar(128) NOT NULL,
	"skill_version_ids" varchar(128)[] NOT NULL,
	"policy_version_id" varchar(128) NOT NULL,
	"context_manifest_id" varchar(128) NOT NULL,
	"execution" jsonb NOT NULL,
	"provider_session_id" varchar(128),
	"provider_turn_id" varchar(128),
	"last_event_seq" integer DEFAULT 0 NOT NULL,
	"owner_id" varchar(128),
	"lease_expires_at" timestamp with time zone,
	"termination_intent" "run_termination_intent",
	"termination_requested_at" timestamp with time zone,
	"interrupt_cause" "run_interrupt_cause",
	"side_effects" "run_side_effects",
	"error" jsonb,
	"usage" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"reconciled_at" timestamp with time zone,
	"reconciliation" varchar(200),
	"native_turn_ended" boolean DEFAULT false NOT NULL,
	CONSTRAINT "runs_user_message_id_key" UNIQUE("user_message_id"),
	CONSTRAINT "runs_assistant_message_id_key" UNIQUE("assistant_message_id"),
	CONSTRAINT "runs_chat_has_messages" CHECK ("runs"."kind" <> 'chat' OR ("runs"."conversation_id" IS NOT NULL AND "runs"."branch_id" IS NOT NULL AND "runs"."user_message_id" IS NOT NULL AND "runs"."assistant_message_id" IS NOT NULL)),
	CONSTRAINT "runs_last_event_seq_nonnegative" CHECK ("runs"."last_event_seq" >= 0),
	CONSTRAINT "runs_active_has_owner" CHECK (("runs"."state" IN ('running', 'awaiting_approval')) = ("runs"."owner_id" IS NOT NULL AND "runs"."lease_expires_at" IS NOT NULL)),
	CONSTRAINT "runs_started_unless_queued" CHECK (("runs"."state" = 'queued') = ("runs"."started_at" IS NULL) OR ("runs"."state" = 'cancelled' AND "runs"."started_at" IS NULL)),
	CONSTRAINT "runs_ended_when_terminal" CHECK (("runs"."state" IN ('succeeded', 'failed', 'cancelled', 'interrupted')) = ("runs"."ended_at" IS NOT NULL)),
	CONSTRAINT "runs_side_effects_when_unsuccessful" CHECK (("runs"."state" IN ('failed', 'cancelled', 'interrupted')) = ("runs"."side_effects" IS NOT NULL)),
	CONSTRAINT "runs_interrupt_cause_when_stopped" CHECK (("runs"."state" IN ('cancelled', 'interrupted')) = ("runs"."interrupt_cause" IS NOT NULL)),
	CONSTRAINT "runs_error_when_failed" CHECK (("runs"."state" = 'failed') = ("runs"."error" IS NOT NULL)),
	CONSTRAINT "runs_native_turn_ended_when_terminal" CHECK (NOT "runs"."native_turn_ended" OR "runs"."state" IN ('succeeded', 'failed', 'cancelled', 'interrupted')),
	CONSTRAINT "runs_termination_intent_time" CHECK (("runs"."termination_intent" IS NULL) = ("runs"."termination_requested_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "conversation_branches" ADD CONSTRAINT "conversation_branches_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_branches" ADD CONSTRAINT "conversation_branches_parent_message_fk" FOREIGN KEY ("conversation_id","parent_message_id") REFERENCES "public"."messages"("conversation_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_branch_fk" FOREIGN KEY ("conversation_id","branch_id") REFERENCES "public"."conversation_branches"("conversation_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_branch_fk" FOREIGN KEY ("conversation_id","branch_id") REFERENCES "public"."conversation_branches"("conversation_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_user_message_fk" FOREIGN KEY ("conversation_id","user_message_id") REFERENCES "public"."messages"("conversation_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_assistant_message_fk" FOREIGN KEY ("conversation_id","assistant_message_id") REFERENCES "public"."messages"("conversation_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_parent_run_fk" FOREIGN KEY ("parent_run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_branches_one_root_idx" ON "conversation_branches" USING btree ("conversation_id") WHERE "conversation_branches"."parent_message_id" IS NULL;--> statement-breakpoint
CREATE INDEX "conversation_branches_parent_message_id_idx" ON "conversation_branches" USING btree ("parent_message_id");--> statement-breakpoint
CREATE INDEX "runs_state_created_at_idx" ON "runs" USING btree ("state","created_at");--> statement-breakpoint
CREATE INDEX "runs_branch_id_created_at_idx" ON "runs" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "runs_provider_session_idx" ON "runs" USING btree ("provider_id","provider_session_id");--> statement-breakpoint
CREATE INDEX "runs_active_lease_idx" ON "runs" USING btree ("lease_expires_at") WHERE "runs"."state" IN ('running', 'awaiting_approval');--> statement-breakpoint
CREATE UNIQUE INDEX "runs_one_active_per_branch_idx" ON "runs" USING btree ("branch_id") WHERE "runs"."state" IN ('running', 'awaiting_approval');--> statement-breakpoint
CREATE UNIQUE INDEX "runs_one_active_per_native_session_idx" ON "runs" USING btree ("provider_id","provider_session_id") WHERE "runs"."state" IN ('running', 'awaiting_approval') AND "runs"."provider_session_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express. They back the run supervisor
-- and the conversation store in @founderos/agents with database guarantees (PRD §4.4).
CREATE FUNCTION "public"."run_records_are_kept"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION '% records are kept: they cannot be deleted', TG_TABLE_NAME
		USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "conversations_no_delete"
	BEFORE DELETE ON "conversations"
	FOR EACH ROW EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "conversations_no_truncate"
	BEFORE TRUNCATE ON "conversations"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE FUNCTION "public"."conversation_branches_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP <> 'UPDATE' THEN
		RAISE EXCEPTION 'conversation branches cannot be deleted'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.conversation_id, NEW.parent_message_id, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.conversation_id, OLD.parent_message_id, OLD.created_at) THEN
		RAISE EXCEPTION 'a branch cannot move to another parent'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "conversation_branches_guard_update_or_delete"
	BEFORE UPDATE OR DELETE ON "conversation_branches"
	FOR EACH ROW EXECUTE FUNCTION "public"."conversation_branches_guard"();
--> statement-breakpoint
CREATE TRIGGER "conversation_branches_no_truncate"
	BEFORE TRUNCATE ON "conversation_branches"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE FUNCTION "public"."messages_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP <> 'UPDATE' THEN
		RAISE EXCEPTION 'messages cannot be deleted'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.conversation_id, NEW.branch_id, NEW.position, NEW.role, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.conversation_id, OLD.branch_id, OLD.position, OLD.role, OLD.created_at) THEN
		RAISE EXCEPTION 'a message cannot move or change its role'
			USING ERRCODE = 'restrict_violation';
	END IF;
	-- A final message is history: its text and status never change (PRD §5.5).
	IF OLD.status NOT IN ('pending', 'streaming')
		AND (NEW.status, NEW.content, NEW.completed_at) IS DISTINCT FROM (OLD.status, OLD.content, OLD.completed_at) THEN
		RAISE EXCEPTION 'a final message cannot change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
		(OLD.status = 'pending' AND NEW.status IN ('streaming', 'completed', 'failed', 'cancelled', 'interrupted'))
		OR (OLD.status = 'streaming' AND NEW.status IN ('completed', 'failed', 'cancelled', 'interrupted'))
	) THEN
		RAISE EXCEPTION 'message cannot move from % to %', OLD.status, NEW.status
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_guard_update_or_delete"
	BEFORE UPDATE OR DELETE ON "messages"
	FOR EACH ROW EXECUTE FUNCTION "public"."messages_guard"();
--> statement-breakpoint
CREATE TRIGGER "messages_no_truncate"
	BEFORE TRUNCATE ON "messages"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE FUNCTION "public"."runs_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
	kept "public"."runs";
BEGIN
	IF TG_OP <> 'UPDATE' THEN
		RAISE EXCEPTION 'runs cannot be deleted'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.kind, NEW.conversation_id, NEW.branch_id, NEW.user_message_id,
		NEW.assistant_message_id, NEW.parent_run_id, NEW.provider_id, NEW.model_id,
		NEW.billing_mode, NEW.contract_version, NEW.agent_version_id, NEW.skill_version_ids,
		NEW.policy_version_id, NEW.context_manifest_id, NEW.execution, NEW.created_at)
		IS DISTINCT FROM
		(OLD.id, OLD.kind, OLD.conversation_id, OLD.branch_id, OLD.user_message_id,
		OLD.assistant_message_id, OLD.parent_run_id, OLD.provider_id, OLD.model_id,
		OLD.billing_mode, OLD.contract_version, OLD.agent_version_id, OLD.skill_version_ids,
		OLD.policy_version_id, OLD.context_manifest_id, OLD.execution, OLD.created_at) THEN
		RAISE EXCEPTION 'what a run executes cannot change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	-- Terminal states are immutable except reconciled metadata (PRD §4.4).
	IF OLD.state IN ('succeeded', 'failed', 'cancelled', 'interrupted') THEN
		kept := NEW;
		kept.reconciled_at := OLD.reconciled_at;
		kept.reconciliation := OLD.reconciliation;
		kept.updated_at := OLD.updated_at;
		IF kept IS DISTINCT FROM OLD THEN
			RAISE EXCEPTION 'a % run can only change its reconciliation metadata', OLD.state
				USING ERRCODE = 'restrict_violation';
		END IF;
		RETURN NEW;
	END IF;
	IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
		(OLD.state = 'queued' AND NEW.state IN ('running', 'cancelled'))
		OR (OLD.state = 'running' AND NEW.state IN ('awaiting_approval', 'succeeded', 'failed', 'cancelled', 'interrupted'))
		OR (OLD.state = 'awaiting_approval' AND NEW.state IN ('running', 'failed', 'cancelled', 'interrupted'))
	) THEN
		RAISE EXCEPTION 'run cannot move from % to %', OLD.state, NEW.state
			USING ERRCODE = 'check_violation';
	END IF;
	IF (OLD.provider_session_id IS NOT NULL AND NEW.provider_session_id IS DISTINCT FROM OLD.provider_session_id)
		OR (OLD.provider_turn_id IS NOT NULL AND NEW.provider_turn_id IS DISTINCT FROM OLD.provider_turn_id) THEN
		RAISE EXCEPTION 'native thread and turn IDs are set once'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF OLD.termination_intent IS NOT NULL
		AND (NEW.termination_intent, NEW.termination_requested_at)
		IS DISTINCT FROM (OLD.termination_intent, OLD.termination_requested_at) THEN
		RAISE EXCEPTION 'a termination intent is recorded once'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.last_event_seq NOT IN (OLD.last_event_seq, OLD.last_event_seq + 1) THEN
		RAISE EXCEPTION 'event sequence numbers advance one at a time'
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "runs_guard_update_or_delete"
	BEFORE UPDATE OR DELETE ON "runs"
	FOR EACH ROW EXECUTE FUNCTION "public"."runs_guard"();
--> statement-breakpoint
CREATE TRIGGER "runs_no_truncate"
	BEFORE TRUNCATE ON "runs"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE FUNCTION "public"."runs_event_seq_backed"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	-- Checked at commit, so every sequence number a transaction claims has its event.
	IF NOT EXISTS (
		SELECT 1 FROM "public"."run_events" WHERE run_id = NEW.id AND seq = NEW.last_event_seq
	) THEN
		RAISE EXCEPTION 'run event % is missing', NEW.last_event_seq
			USING ERRCODE = 'foreign_key_violation';
	END IF;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "runs_event_seq_backed"
	AFTER UPDATE OF "last_event_seq" ON "runs"
	DEFERRABLE INITIALLY DEFERRED
	FOR EACH ROW WHEN (NEW.last_event_seq <> OLD.last_event_seq)
	EXECUTE FUNCTION "public"."runs_event_seq_backed"();
--> statement-breakpoint
CREATE FUNCTION "public"."run_events_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'run events are append-only'
		USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "run_events_no_update_or_delete"
	BEFORE UPDATE OR DELETE ON "run_events"
	FOR EACH ROW EXECUTE FUNCTION "public"."run_events_append_only"();
--> statement-breakpoint
CREATE TRIGGER "run_events_no_truncate"
	BEFORE TRUNCATE ON "run_events"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_events_append_only"();
--> statement-breakpoint
CREATE FUNCTION "public"."run_events_in_sequence"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
	run_state "public"."run_state";
	claimed integer;
BEGIN
	-- The appender first advances runs.last_event_seq, which locks the run row.
	SELECT state, last_event_seq INTO run_state, claimed
		FROM "public"."runs" WHERE id = NEW.run_id;
	IF run_state IN ('succeeded', 'failed', 'cancelled', 'interrupted') THEN
		RAISE EXCEPTION 'a % run takes no more events', run_state
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.seq IS DISTINCT FROM claimed THEN
		RAISE EXCEPTION 'run event % is out of sequence', NEW.seq
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "run_events_in_sequence"
	BEFORE INSERT ON "run_events"
	FOR EACH ROW EXECUTE FUNCTION "public"."run_events_in_sequence"();
