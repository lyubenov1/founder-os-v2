CREATE TABLE "opportunities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"stage" text DEFAULT 'captured' NOT NULL,
	"resume_stage" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"decision_seq" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunities_stage" CHECK ("opportunities"."stage" IN ('captured', 'screening', 'researching', 'validating', 'validated', 'parked', 'rejected')),
	CONSTRAINT "opportunities_resume_stage" CHECK (("opportunities"."stage" IN ('parked', 'rejected')) = ("opportunities"."resume_stage" IS NOT NULL) AND ("opportunities"."resume_stage" IS NULL OR "opportunities"."resume_stage" IN ('captured', 'screening', 'researching', 'validating', 'validated')))
);
--> statement-breakpoint
CREATE TABLE "opportunity_decisions" (
	"opportunity_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"from_stage" text NOT NULL,
	"to_stage" text NOT NULL,
	"rationale" text NOT NULL,
	"alternatives" text NOT NULL,
	"evidence" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunity_decisions_opportunity_id_seq_pk" PRIMARY KEY("opportunity_id","seq"),
	CONSTRAINT "opportunity_decisions_seq" CHECK ("opportunity_decisions"."seq" >= 1),
	CONSTRAINT "opportunity_decisions_rationale" CHECK (char_length("opportunity_decisions"."rationale") >= 1),
	CONSTRAINT "opportunity_decisions_evidence" CHECK ("opportunity_decisions"."to_stage" <> 'validated' OR coalesce(jsonb_array_length("opportunity_decisions"."evidence"), 0) >= 1)
);
--> statement-breakpoint
CREATE TABLE "opportunity_experiments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"hypothesis_id" uuid NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"type" text NOT NULL,
	"population" text NOT NULL,
	"method" text NOT NULL,
	"measure" text NOT NULL,
	"success_threshold" text NOT NULL,
	"planned_start" date,
	"planned_end" date,
	"cost_ceiling_minor" bigint,
	"currency" char(3),
	"outcome" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "opportunity_experiments_state" CHECK ("opportunity_experiments"."state" IN ('draft', 'planned', 'running', 'completed', 'abandoned')),
	CONSTRAINT "opportunity_experiments_type" CHECK ("opportunity_experiments"."type" IN ('interview', 'paid_pilot', 'landing_page', 'outreach', 'usability', 'pricing', 'technical')),
	CONSTRAINT "opportunity_experiments_planned" CHECK ("opportunity_experiments"."state" IN ('draft', 'abandoned') OR ("opportunity_experiments"."measure" <> '' AND "opportunity_experiments"."success_threshold" <> '')),
	CONSTRAINT "opportunity_experiments_outcome" CHECK (("opportunity_experiments"."state" = 'completed') = ("opportunity_experiments"."outcome" IS NOT NULL) AND ("opportunity_experiments"."outcome" IS NULL OR "opportunity_experiments"."outcome" IN ('met', 'not_met', 'inconclusive'))),
	CONSTRAINT "opportunity_experiments_ended" CHECK (("opportunity_experiments"."state" IN ('completed', 'abandoned')) = ("opportunity_experiments"."ended_at" IS NOT NULL)),
	CONSTRAINT "opportunity_experiments_cost" CHECK (("opportunity_experiments"."cost_ceiling_minor" IS NULL) = ("opportunity_experiments"."currency" IS NULL) AND ("opportunity_experiments"."cost_ceiling_minor" IS NULL OR "opportunity_experiments"."cost_ceiling_minor" >= 0))
);
--> statement-breakpoint
CREATE TABLE "opportunity_hypotheses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"statement" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunity_hypotheses_opportunity_id_id_key" UNIQUE("opportunity_id","id"),
	CONSTRAINT "opportunity_hypotheses_statement" CHECK (char_length("opportunity_hypotheses"."statement") >= 1),
	CONSTRAINT "opportunity_hypotheses_status" CHECK ("opportunity_hypotheses"."status" IN ('open', 'supported', 'contradicted'))
);
--> statement-breakpoint
CREATE TABLE "opportunity_observations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"experiment_id" uuid NOT NULL,
	"observed_on" date NOT NULL,
	"what" text NOT NULL,
	"source" text NOT NULL,
	"quantity" double precision,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunity_observations_content" CHECK (char_length("opportunity_observations"."what") >= 1 AND char_length("opportunity_observations"."source") >= 1),
	CONSTRAINT "opportunity_observations_kind" CHECK ("opportunity_observations"."kind" IN ('said', 'did'))
);
--> statement-breakpoint
CREATE TABLE "opportunity_revisions" (
	"opportunity_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"fields" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunity_revisions_opportunity_id_seq_pk" PRIMARY KEY("opportunity_id","seq"),
	CONSTRAINT "opportunity_revisions_seq" CHECK ("opportunity_revisions"."seq" >= 1),
	CONSTRAINT "opportunity_revisions_name" CHECK (coalesce(char_length("opportunity_revisions"."fields" ->> 'name'), 0) >= 1)
);
--> statement-breakpoint
CREATE TABLE "opportunity_scores" (
	"opportunity_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"weights_version" integer NOT NULL,
	"weights" jsonb NOT NULL,
	"dimensions" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunity_scores_opportunity_id_version_pk" PRIMARY KEY("opportunity_id","version"),
	CONSTRAINT "opportunity_scores_version" CHECK ("opportunity_scores"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "opportunity_threshold_changes" (
	"experiment_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"previous_threshold" text NOT NULL,
	"new_threshold" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunity_threshold_changes_experiment_id_revision_pk" PRIMARY KEY("experiment_id","revision"),
	CONSTRAINT "opportunity_threshold_changes_reason" CHECK (char_length("opportunity_threshold_changes"."reason") >= 1)
);
--> statement-breakpoint
CREATE TABLE "opportunity_weights" (
	"project_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"weights" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunity_weights_project_id_version_pk" PRIMARY KEY("project_id","version"),
	CONSTRAINT "opportunity_weights_version" CHECK ("opportunity_weights"."version" >= 2)
);
--> statement-breakpoint
ALTER TABLE "opportunities" ADD CONSTRAINT "opportunities_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_decisions" ADD CONSTRAINT "opportunity_decisions_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_experiments" ADD CONSTRAINT "opportunity_experiments_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_experiments" ADD CONSTRAINT "opportunity_experiments_hypothesis_fk" FOREIGN KEY ("opportunity_id","hypothesis_id") REFERENCES "public"."opportunity_hypotheses"("opportunity_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_hypotheses" ADD CONSTRAINT "opportunity_hypotheses_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_observations" ADD CONSTRAINT "opportunity_observations_experiment_id_opportunity_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."opportunity_experiments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_revisions" ADD CONSTRAINT "opportunity_revisions_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_scores" ADD CONSTRAINT "opportunity_scores_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_threshold_changes" ADD CONSTRAINT "opportunity_threshold_changes_experiment_id_opportunity_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."opportunity_experiments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_weights" ADD CONSTRAINT "opportunity_weights_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "opportunities_project_id_idx" ON "opportunities" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "opportunity_experiments_opportunity_id_idx" ON "opportunity_experiments" USING btree ("opportunity_id");--> statement-breakpoint
CREATE INDEX "opportunity_observations_experiment_id_idx" ON "opportunity_observations" USING btree ("experiment_id");--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express. Opportunity records are
-- kept, their history is append-only, and nothing moves to another project.
CREATE FUNCTION "public"."opportunity_records_are_kept"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION '% records are kept: they cannot be changed or deleted', TG_TABLE_NAME
		USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "opportunity_revisions_append_only"
	BEFORE UPDATE OR DELETE ON "opportunity_revisions"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_decisions_append_only"
	BEFORE UPDATE OR DELETE ON "opportunity_decisions"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_weights_append_only"
	BEFORE UPDATE OR DELETE ON "opportunity_weights"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_scores_append_only"
	BEFORE UPDATE OR DELETE ON "opportunity_scores"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_threshold_changes_append_only"
	BEFORE UPDATE OR DELETE ON "opportunity_threshold_changes"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_observations_append_only"
	BEFORE UPDATE OR DELETE ON "opportunity_observations"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunities_no_delete"
	BEFORE DELETE ON "opportunities"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_hypotheses_no_delete"
	BEFORE DELETE ON "opportunity_hypotheses"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_experiments_no_delete"
	BEFORE DELETE ON "opportunity_experiments"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunities_no_truncate"
	BEFORE TRUNCATE ON "opportunities"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_revisions_no_truncate"
	BEFORE TRUNCATE ON "opportunity_revisions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_decisions_no_truncate"
	BEFORE TRUNCATE ON "opportunity_decisions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_weights_no_truncate"
	BEFORE TRUNCATE ON "opportunity_weights"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_scores_no_truncate"
	BEFORE TRUNCATE ON "opportunity_scores"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_hypotheses_no_truncate"
	BEFORE TRUNCATE ON "opportunity_hypotheses"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_experiments_no_truncate"
	BEFORE TRUNCATE ON "opportunity_experiments"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_threshold_changes_no_truncate"
	BEFORE TRUNCATE ON "opportunity_threshold_changes"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_observations_no_truncate"
	BEFORE TRUNCATE ON "opportunity_observations"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE FUNCTION "public"."opportunities_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.project_id, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.project_id, OLD.created_at) THEN
		RAISE EXCEPTION 'an opportunity cannot move to another project'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "opportunities_guard_update"
	BEFORE UPDATE ON "opportunities"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunities_guard"();
--> statement-breakpoint
CREATE FUNCTION "public"."opportunity_hypotheses_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.opportunity_id, NEW.statement, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.opportunity_id, OLD.statement, OLD.created_at) THEN
		RAISE EXCEPTION 'only the status of a hypothesis can change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "opportunity_hypotheses_guard_update"
	BEFORE UPDATE ON "opportunity_hypotheses"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_hypotheses_guard"();
--> statement-breakpoint
CREATE FUNCTION "public"."opportunity_experiments_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.state IN ('completed', 'abandoned') THEN
		RAISE EXCEPTION 'a finished experiment cannot change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.opportunity_id, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.opportunity_id, OLD.created_at) THEN
		RAISE EXCEPTION 'an experiment cannot move to another opportunity'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "opportunity_experiments_guard_update"
	BEFORE UPDATE ON "opportunity_experiments"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_experiments_guard"();
