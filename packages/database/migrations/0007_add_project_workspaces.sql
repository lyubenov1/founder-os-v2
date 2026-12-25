CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"is_initial" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "projects_name_length" CHECK (char_length("projects"."name") >= 1)
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_one_initial_idx" ON "projects" USING btree ("workspace_id") WHERE "projects"."is_initial";--> statement-breakpoint
CREATE INDEX "projects_workspace_id_idx" ON "projects" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express.
CREATE TRIGGER "workspaces_no_delete"
	BEFORE DELETE ON "workspaces"
	FOR EACH ROW EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "workspaces_no_truncate"
	BEFORE TRUNCATE ON "workspaces"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE FUNCTION "public"."projects_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP <> 'UPDATE' THEN
		RAISE EXCEPTION 'projects cannot be deleted'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.workspace_id, NEW.is_initial, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.workspace_id, OLD.is_initial, OLD.created_at) THEN
		RAISE EXCEPTION 'a project cannot change its identity or workspace'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "projects_guard_update_or_delete"
	BEFORE UPDATE OR DELETE ON "projects"
	FOR EACH ROW EXECUTE FUNCTION "public"."projects_guard"();
--> statement-breakpoint
CREATE TRIGGER "projects_no_truncate"
	BEFORE TRUNCATE ON "projects"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE FUNCTION "public"."conversations_project_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.project_id IS NOT NULL AND NEW.project_id IS DISTINCT FROM OLD.project_id THEN
		RAISE EXCEPTION 'the project of a conversation cannot change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "conversations_project_guard_update"
	BEFORE UPDATE ON "conversations"
	FOR EACH ROW EXECUTE FUNCTION "public"."conversations_project_guard"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."runs_guard"() RETURNS trigger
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
	-- The project is set once: an unverified run may receive one, on any state.
	IF OLD.project_id IS NOT NULL AND NEW.project_id IS DISTINCT FROM OLD.project_id THEN
		RAISE EXCEPTION 'the project of a run cannot change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	-- Terminal states are immutable except reconciled metadata.
	IF OLD.state IN ('succeeded', 'failed', 'cancelled', 'interrupted') THEN
		kept := NEW;
		kept.reconciled_at := OLD.reconciled_at;
		kept.reconciliation := OLD.reconciliation;
		kept.updated_at := OLD.updated_at;
		kept.project_id := OLD.project_id;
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
CREATE FUNCTION "public"."runs_scope_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF (TG_OP = 'INSERT' OR NEW.project_id IS DISTINCT FROM OLD.project_id)
		AND NEW.conversation_id IS NOT NULL
		AND NEW.project_id IS DISTINCT FROM
			(SELECT project_id FROM "public"."conversations" WHERE id = NEW.conversation_id) THEN
		RAISE EXCEPTION 'a run belongs to the project of its conversation'
			USING ERRCODE = 'check_violation';
	END IF;
	-- Starting needs a verified project in the workspace the request names, so
	-- a worker that knows nothing about projects cannot start a run either.
	IF NEW.state = 'running' AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM 'running')
		AND NOT EXISTS (
			SELECT 1 FROM "public"."projects"
				WHERE id = NEW.project_id
					AND workspace_id::text = lower(NEW.execution ->> 'workspaceId')
		) THEN
		RAISE EXCEPTION 'a run without verified scope cannot start'
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "runs_scope_guard_insert_or_update"
	BEFORE INSERT OR UPDATE ON "runs"
	FOR EACH ROW EXECUTE FUNCTION "public"."runs_scope_guard"();
