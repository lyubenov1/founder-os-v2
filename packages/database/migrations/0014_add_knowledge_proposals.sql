CREATE TABLE "knowledge_proposal_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "knowledge_proposal_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"proposal_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"type" varchar(16) NOT NULL,
	"note" text,
	"result_sha256" char(64),
	"base_seq" integer,
	"document_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_proposal_events_type" CHECK ("knowledge_proposal_events"."type" IN ('approved', 'rejected', 'apply_failed', 'applied', 'conflicted', 'undone'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_proposal_versions" (
	"proposal_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"author" varchar(8) NOT NULL,
	"text" text NOT NULL,
	"text_sha256" char(64) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"reason" text NOT NULL,
	"mode" varchar(8) NOT NULL,
	"scope" "document_scope" NOT NULL,
	"path" varchar(1024) NOT NULL,
	"title" varchar(200) NOT NULL,
	"document_id" uuid,
	"passage" text,
	"expected_revision" char(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_proposal_versions_proposal_id_version_pk" PRIMARY KEY("proposal_id","version"),
	CONSTRAINT "knowledge_proposal_versions_author" CHECK ("knowledge_proposal_versions"."author" IN ('model', 'owner')),
	CONSTRAINT "knowledge_proposal_versions_kind" CHECK ("knowledge_proposal_versions"."kind" IN ('fact', 'research_note', 'preference', 'strategy')),
	CONSTRAINT "knowledge_proposal_versions_target" CHECK ("knowledge_proposal_versions"."mode" IN ('create', 'append', 'replace')
        AND ("knowledge_proposal_versions"."mode" = 'create') = ("knowledge_proposal_versions"."expected_revision" IS NULL)
        AND ("knowledge_proposal_versions"."mode" = 'create') = ("knowledge_proposal_versions"."document_id" IS NULL)
        AND ("knowledge_proposal_versions"."mode" = 'replace') = ("knowledge_proposal_versions"."passage" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "knowledge_proposals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"source_message_id" uuid,
	"source_run_id" uuid,
	"source_document_id" uuid,
	"source_sha256" char(64),
	"state" varchar(12) NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_proposals_one_source" CHECK (("knowledge_proposals"."source_message_id" IS NULL) <> ("knowledge_proposals"."source_document_id" IS NULL)),
	CONSTRAINT "knowledge_proposals_document_revision" CHECK (("knowledge_proposals"."source_document_id" IS NULL) = ("knowledge_proposals"."source_sha256" IS NULL)),
	CONSTRAINT "knowledge_proposals_state" CHECK ("knowledge_proposals"."state" IN ('proposed', 'rejected', 'approved', 'applied', 'conflicted', 'undone'))
);
--> statement-breakpoint
ALTER TABLE "knowledge_proposal_events" ADD CONSTRAINT "knowledge_proposal_events_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_proposal_events" ADD CONSTRAINT "knowledge_proposal_events_version_fk" FOREIGN KEY ("proposal_id","version") REFERENCES "public"."knowledge_proposal_versions"("proposal_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_proposal_versions" ADD CONSTRAINT "knowledge_proposal_versions_proposal_id_knowledge_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."knowledge_proposals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_proposal_versions" ADD CONSTRAINT "knowledge_proposal_versions_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_proposals" ADD CONSTRAINT "knowledge_proposals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_proposals" ADD CONSTRAINT "knowledge_proposals_source_message_id_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_proposals" ADD CONSTRAINT "knowledge_proposals_source_run_id_runs_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_proposals" ADD CONSTRAINT "knowledge_proposals_source_document_id_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_proposals_project_idx" ON "knowledge_proposals" USING btree ("project_id");--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express.
CREATE FUNCTION "public"."knowledge_record_is_kept"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'knowledge proposal records are kept'
		USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "knowledge_proposals_no_delete"
	BEFORE DELETE ON "knowledge_proposals"
	FOR EACH ROW EXECUTE FUNCTION "public"."knowledge_record_is_kept"();
--> statement-breakpoint
CREATE TRIGGER "knowledge_proposals_no_truncate"
	BEFORE TRUNCATE ON "knowledge_proposals"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."knowledge_record_is_kept"();
--> statement-breakpoint
CREATE TRIGGER "knowledge_proposal_versions_append_only"
	BEFORE UPDATE OR DELETE ON "knowledge_proposal_versions"
	FOR EACH ROW EXECUTE FUNCTION "public"."knowledge_record_is_kept"();
--> statement-breakpoint
CREATE TRIGGER "knowledge_proposal_versions_no_truncate"
	BEFORE TRUNCATE ON "knowledge_proposal_versions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."knowledge_record_is_kept"();
--> statement-breakpoint
CREATE TRIGGER "knowledge_proposal_events_append_only"
	BEFORE UPDATE OR DELETE ON "knowledge_proposal_events"
	FOR EACH ROW EXECUTE FUNCTION "public"."knowledge_record_is_kept"();
--> statement-breakpoint
CREATE TRIGGER "knowledge_proposal_events_no_truncate"
	BEFORE TRUNCATE ON "knowledge_proposal_events"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."knowledge_record_is_kept"();
--> statement-breakpoint
-- A proposal keeps its project and source; both must agree.
CREATE FUNCTION "public"."knowledge_proposal_scope"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'UPDATE' THEN
		IF (NEW.id, NEW.project_id, NEW.source_message_id, NEW.source_run_id, NEW.source_document_id, NEW.source_sha256, NEW.created_at)
			IS DISTINCT FROM (OLD.id, OLD.project_id, OLD.source_message_id, OLD.source_run_id, OLD.source_document_id, OLD.source_sha256, OLD.created_at) THEN
			RAISE EXCEPTION 'a proposal source cannot change' USING ERRCODE = 'restrict_violation';
		END IF;
		-- A new version returns to review; otherwise only the state moves.
		IF NOT (
			(NEW.version = OLD.version + 1 AND NEW.state = 'proposed' AND OLD.state IN ('proposed', 'conflicted'))
			OR (NEW.version = OLD.version AND (OLD.state, NEW.state) IN (
				('proposed', 'approved'), ('proposed', 'rejected'), ('proposed', 'conflicted'),
				('conflicted', 'rejected'),
				('approved', 'approved'), ('approved', 'applied'), ('approved', 'rejected'), ('approved', 'conflicted'),
				('applied', 'undone')
			))
		) THEN
			RAISE EXCEPTION 'a proposal cannot change state like that' USING ERRCODE = 'check_violation';
		END IF;
		RETURN NEW;
	END IF;
	IF NEW.state <> 'proposed' OR NEW.version <> 1 THEN
		RAISE EXCEPTION 'a proposal starts in review' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.source_message_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
		WHERE m.id = NEW.source_message_id AND c.project_id = NEW.project_id
	) THEN
		RAISE EXCEPTION 'the source message is not of this project' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.source_document_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM documents d WHERE d.id = NEW.source_document_id AND d.project_id = NEW.project_id
	) THEN
		RAISE EXCEPTION 'the source document is not of this project' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "knowledge_proposals_scope"
	BEFORE INSERT OR UPDATE ON "knowledge_proposals"
	FOR EACH ROW EXECUTE FUNCTION "public"."knowledge_proposal_scope"();
--> statement-breakpoint
-- A version targets its project's documents, or the owner profile from a document.
CREATE FUNCTION "public"."knowledge_version_scope"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE proposal knowledge_proposals%ROWTYPE;
BEGIN
	SELECT * INTO proposal FROM knowledge_proposals WHERE id = NEW.proposal_id;
	IF NEW.author = 'owner' AND EXISTS (
		SELECT 1 FROM knowledge_proposal_versions v WHERE v.proposal_id = NEW.proposal_id AND v.author = 'model'
	) THEN
		RAISE EXCEPTION 'a model label is never removed' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.scope = 'owner' THEN
		IF proposal.source_document_id IS NULL OR NEW.path <> 'brain/founder.md' THEN
			RAISE EXCEPTION 'only a document excerpt may be shared' USING ERRCODE = 'check_violation';
		END IF;
	ELSIF NOT starts_with(NEW.path, 'projects/' || proposal.project_id || '/') THEN
		RAISE EXCEPTION 'the target is not of this project' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.document_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM documents d WHERE d.id = NEW.document_id AND d.scope = NEW.scope
			AND (NEW.scope = 'owner' OR d.project_id = proposal.project_id)
	) THEN
		RAISE EXCEPTION 'the target document is not of this scope' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "knowledge_proposal_versions_scope"
	BEFORE INSERT ON "knowledge_proposal_versions"
	FOR EACH ROW EXECUTE FUNCTION "public"."knowledge_version_scope"();
