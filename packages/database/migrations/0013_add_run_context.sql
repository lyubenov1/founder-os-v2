CREATE TABLE "project_context_items" (
	"project_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"role" varchar(16) NOT NULL,
	CONSTRAINT "project_context_items_project_id_document_id_pk" PRIMARY KEY("project_id","document_id"),
	CONSTRAINT "project_context_items_role" CHECK ("project_context_items"."role" IN ('constraint', 'preference'))
);
--> statement-breakpoint
CREATE TABLE "project_context_settings" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"owner_profile" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_context_manifests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"manifest" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_context_manifests_run_id_unique" UNIQUE("run_id")
);
--> statement-breakpoint
CREATE TABLE "run_context_outcomes" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"outcome" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_context_items" ADD CONSTRAINT "project_context_items_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_context_items" ADD CONSTRAINT "project_context_items_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_context_settings" ADD CONSTRAINT "project_context_settings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_context_manifests" ADD CONSTRAINT "run_context_manifests_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_context_outcomes" ADD CONSTRAINT "run_context_outcomes_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express.
CREATE FUNCTION "public"."run_context_is_kept"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'run context records are append-only'
		USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "run_context_manifests_append_only"
	BEFORE UPDATE OR DELETE ON "run_context_manifests"
	FOR EACH ROW EXECUTE FUNCTION "public"."run_context_is_kept"();
--> statement-breakpoint
CREATE TRIGGER "run_context_manifests_no_truncate"
	BEFORE TRUNCATE ON "run_context_manifests"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_context_is_kept"();
--> statement-breakpoint
CREATE TRIGGER "run_context_outcomes_append_only"
	BEFORE UPDATE OR DELETE ON "run_context_outcomes"
	FOR EACH ROW EXECUTE FUNCTION "public"."run_context_is_kept"();
--> statement-breakpoint
CREATE TRIGGER "run_context_outcomes_no_truncate"
	BEFORE TRUNCATE ON "run_context_outcomes"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_context_is_kept"();
