CREATE TYPE "public"."document_revision_origin" AS ENUM('app', 'external', 'initial');--> statement-breakpoint
CREATE TYPE "public"."document_scope" AS ENUM('owner', 'project');--> statement-breakpoint
CREATE TYPE "public"."document_status" AS ENUM('active', 'missing', 'conflict', 'excluded');--> statement-breakpoint
CREATE TABLE "document_problems" (
	"workspace_id" uuid NOT NULL,
	"path" text NOT NULL,
	"reason" varchar(40) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_problems_workspace_id_path_reason_pk" PRIMARY KEY("workspace_id","path","reason")
);
--> statement-breakpoint
CREATE TABLE "document_revisions" (
	"document_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"sha256" char(64) NOT NULL,
	"size" integer NOT NULL,
	"git_object_id" char(40) NOT NULL,
	"origin" "document_revision_origin" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_revisions_document_id_seq_pk" PRIMARY KEY("document_id","seq"),
	CONSTRAINT "document_revisions_seq_positive" CHECK ("document_revisions"."seq" >= 1),
	CONSTRAINT "document_revisions_sha256_format" CHECK ("document_revisions"."sha256" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "document_revisions_size_nonnegative" CHECK ("document_revisions"."size" >= 0)
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"scope" "document_scope" NOT NULL,
	"project_id" uuid,
	"path" varchar(1024) NOT NULL,
	"path_key" text NOT NULL,
	"front_matter_id" varchar(128),
	"kind" varchar(40) NOT NULL,
	"title" varchar(200) NOT NULL,
	"status" "document_status" NOT NULL,
	"current_revision" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_project_exactly_for_project_scope" CHECK (("documents"."scope" = 'project') = ("documents"."project_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_id_workspace_id_key" UNIQUE("id","workspace_id");--> statement-breakpoint
ALTER TABLE "document_problems" ADD CONSTRAINT "document_problems_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_project_fk" FOREIGN KEY ("project_id","workspace_id") REFERENCES "public"."projects"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_one_active_per_path_idx" ON "documents" USING btree ("workspace_id","path_key") WHERE "documents"."status" = 'active';--> statement-breakpoint
CREATE INDEX "documents_workspace_project_idx" ON "documents" USING btree ("workspace_id","project_id");--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express.
CREATE FUNCTION "public"."documents_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.workspace_id, NEW.scope, NEW.project_id, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.workspace_id, OLD.scope, OLD.project_id, OLD.created_at) THEN
		RAISE EXCEPTION 'a document cannot change its identity or scope'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "documents_guard_update"
	BEFORE UPDATE ON "documents"
	FOR EACH ROW EXECUTE FUNCTION "public"."documents_guard"();
--> statement-breakpoint
CREATE TRIGGER "documents_no_delete"
	BEFORE DELETE ON "documents"
	FOR EACH ROW EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "documents_no_truncate"
	BEFORE TRUNCATE ON "documents"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."run_records_are_kept"();
--> statement-breakpoint
CREATE FUNCTION "public"."document_revisions_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'document revisions are append-only'
		USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "document_revisions_append_only_update_or_delete"
	BEFORE UPDATE OR DELETE ON "document_revisions"
	FOR EACH ROW EXECUTE FUNCTION "public"."document_revisions_append_only"();
--> statement-breakpoint
CREATE TRIGGER "document_revisions_no_truncate"
	BEFORE TRUNCATE ON "document_revisions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."document_revisions_append_only"();
