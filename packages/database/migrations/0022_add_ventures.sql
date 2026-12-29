CREATE TABLE "venture_decisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"venture_id" uuid NOT NULL,
	"decided_on" date NOT NULL,
	"decision" text NOT NULL,
	"rationale" text NOT NULL,
	"alternatives" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "venture_decisions_content" CHECK (char_length("venture_decisions"."decision") >= 1 AND char_length("venture_decisions"."rationale") >= 1)
);
--> statement-breakpoint
CREATE TABLE "venture_milestones" (
	"id" uuid PRIMARY KEY NOT NULL,
	"venture_id" uuid NOT NULL,
	"title" text NOT NULL,
	"target_on" date,
	"status" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "venture_milestones_title" CHECK (char_length("venture_milestones"."title") >= 1),
	CONSTRAINT "venture_milestones_status" CHECK ("venture_milestones"."status" IN ('planned', 'reached', 'dropped'))
);
--> statement-breakpoint
CREATE TABLE "venture_revisions" (
	"venture_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"fields" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "venture_revisions_venture_id_seq_pk" PRIMARY KEY("venture_id","seq"),
	CONSTRAINT "venture_revisions_seq" CHECK ("venture_revisions"."seq" >= 1),
	CONSTRAINT "venture_revisions_name" CHECK (coalesce(char_length("venture_revisions"."fields" ->> 'name'), 0) >= 1)
);
--> statement-breakpoint
CREATE TABLE "venture_tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"venture_id" uuid NOT NULL,
	"title" text NOT NULL,
	"notes" text NOT NULL,
	"status" text NOT NULL,
	"priority" text NOT NULL,
	"due_on" date,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "venture_tasks_title" CHECK (char_length("venture_tasks"."title") >= 1),
	CONSTRAINT "venture_tasks_status" CHECK ("venture_tasks"."status" IN ('open', 'in_progress', 'done', 'cancelled')),
	CONSTRAINT "venture_tasks_priority" CHECK ("venture_tasks"."priority" IN ('low', 'normal', 'high'))
);
--> statement-breakpoint
CREATE TABLE "ventures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ventures_project_id_key" UNIQUE("project_id")
);
--> statement-breakpoint
ALTER TABLE "opportunities" DROP CONSTRAINT "opportunities_stage";--> statement-breakpoint
ALTER TABLE "venture_decisions" ADD CONSTRAINT "venture_decisions_venture_id_ventures_id_fk" FOREIGN KEY ("venture_id") REFERENCES "public"."ventures"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "venture_milestones" ADD CONSTRAINT "venture_milestones_venture_id_ventures_id_fk" FOREIGN KEY ("venture_id") REFERENCES "public"."ventures"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "venture_revisions" ADD CONSTRAINT "venture_revisions_venture_id_ventures_id_fk" FOREIGN KEY ("venture_id") REFERENCES "public"."ventures"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "venture_tasks" ADD CONSTRAINT "venture_tasks_venture_id_ventures_id_fk" FOREIGN KEY ("venture_id") REFERENCES "public"."ventures"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ventures" ADD CONSTRAINT "ventures_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ventures" ADD CONSTRAINT "ventures_opportunity_fk" FOREIGN KEY ("opportunity_id","project_id") REFERENCES "public"."opportunities"("id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "venture_decisions_venture_id_idx" ON "venture_decisions" USING btree ("venture_id");--> statement-breakpoint
CREATE INDEX "venture_milestones_venture_id_idx" ON "venture_milestones" USING btree ("venture_id");--> statement-breakpoint
CREATE INDEX "venture_tasks_venture_id_idx" ON "venture_tasks" USING btree ("venture_id");--> statement-breakpoint
ALTER TABLE "opportunities" ADD CONSTRAINT "opportunities_stage" CHECK ("opportunities"."stage" IN ('captured', 'screening', 'researching', 'validating', 'validated', 'venture', 'parked', 'rejected'));--> statement-breakpoint
ALTER TABLE "opportunity_decisions" ADD CONSTRAINT "opportunity_decisions_venture" CHECK ("opportunity_decisions"."to_stage" <> 'venture' OR "opportunity_decisions"."from_stage" = 'validated');
--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express. An opportunity that
-- became a venture no longer changes. Venture records are kept, revisions and
-- decisions are append-only, and nothing moves to another project or venture.
CREATE OR REPLACE FUNCTION "public"."opportunities_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.stage = 'venture' THEN
		RAISE EXCEPTION 'an opportunity that became a venture cannot change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.project_id, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.project_id, OLD.created_at) THEN
		RAISE EXCEPTION 'an opportunity cannot move to another project'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION "public"."ventures_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.project_id, NEW.opportunity_id, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.project_id, OLD.opportunity_id, OLD.created_at) THEN
		RAISE EXCEPTION 'a venture keeps its project and its opportunity'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "ventures_guard_update"
	BEFORE UPDATE ON "ventures"
	FOR EACH ROW EXECUTE FUNCTION "public"."ventures_guard"();
--> statement-breakpoint
CREATE FUNCTION "public"."venture_items_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.venture_id, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.venture_id, OLD.created_at) THEN
		RAISE EXCEPTION '% records cannot move to another venture', TG_TABLE_NAME
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "venture_tasks_guard_update"
	BEFORE UPDATE ON "venture_tasks"
	FOR EACH ROW EXECUTE FUNCTION "public"."venture_items_guard"();
--> statement-breakpoint
CREATE TRIGGER "venture_milestones_guard_update"
	BEFORE UPDATE ON "venture_milestones"
	FOR EACH ROW EXECUTE FUNCTION "public"."venture_items_guard"();
--> statement-breakpoint
CREATE TRIGGER "venture_revisions_append_only"
	BEFORE UPDATE OR DELETE ON "venture_revisions"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_decisions_append_only"
	BEFORE UPDATE OR DELETE ON "venture_decisions"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "ventures_no_delete"
	BEFORE DELETE ON "ventures"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_tasks_no_delete"
	BEFORE DELETE ON "venture_tasks"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_milestones_no_delete"
	BEFORE DELETE ON "venture_milestones"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "ventures_no_truncate"
	BEFORE TRUNCATE ON "ventures"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_revisions_no_truncate"
	BEFORE TRUNCATE ON "venture_revisions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_tasks_no_truncate"
	BEFORE TRUNCATE ON "venture_tasks"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_milestones_no_truncate"
	BEFORE TRUNCATE ON "venture_milestones"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_decisions_no_truncate"
	BEFORE TRUNCATE ON "venture_decisions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
