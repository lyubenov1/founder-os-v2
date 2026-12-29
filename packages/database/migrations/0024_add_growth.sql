CREATE TABLE "growth_approvals" (
	"draft_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"channel" text NOT NULL,
	"recipient" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_approvals_draft_id_version_pk" PRIMARY KEY("draft_id","version")
);
--> statement-breakpoint
CREATE TABLE "growth_companies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"domain" text,
	"profile" text,
	"source" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_companies_id_project_id_key" UNIQUE("id","project_id"),
	CONSTRAINT "growth_companies_domain_key" UNIQUE("project_id","domain"),
	CONSTRAINT "growth_companies_content" CHECK (char_length("growth_companies"."name") >= 1 AND char_length("growth_companies"."source") >= 1),
	CONSTRAINT "growth_companies_identifier" CHECK (num_nonnulls("growth_companies"."domain", "growth_companies"."profile") >= 1 AND "growth_companies"."domain" <> '' AND "growth_companies"."profile" <> '')
);
--> statement-breakpoint
CREATE TABLE "growth_contacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"email" text,
	"profile" text,
	"source" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_contacts_id_company_id_key" UNIQUE("id","company_id"),
	CONSTRAINT "growth_contacts_email_key" UNIQUE("project_id","email"),
	CONSTRAINT "growth_contacts_content" CHECK (char_length("growth_contacts"."name") >= 1 AND char_length("growth_contacts"."source") >= 1),
	CONSTRAINT "growth_contacts_identifier" CHECK (num_nonnulls("growth_contacts"."email", "growth_contacts"."profile") >= 1 AND "growth_contacts"."email" <> '' AND "growth_contacts"."profile" <> '')
);
--> statement-breakpoint
CREATE TABLE "growth_draft_versions" (
	"draft_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"lead_id" uuid NOT NULL,
	"lead_revision" integer NOT NULL,
	"channel" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_draft_versions_draft_id_version_pk" PRIMARY KEY("draft_id","version"),
	CONSTRAINT "growth_draft_versions_version" CHECK ("growth_draft_versions"."version" >= 1),
	CONSTRAINT "growth_draft_versions_channel" CHECK ("growth_draft_versions"."channel" IN ('email', 'profile', 'web_form')),
	CONSTRAINT "growth_draft_versions_body" CHECK (char_length("growth_draft_versions"."body") >= 1)
);
--> statement-breakpoint
CREATE TABLE "growth_drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"lead_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_drafts_id_lead_id_key" UNIQUE("id","lead_id")
);
--> statement-breakpoint
CREATE TABLE "growth_interactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"lead_id" uuid NOT NULL,
	"type" text NOT NULL,
	"occurred_on" date NOT NULL,
	"note" text NOT NULL,
	"draft_id" uuid,
	"draft_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_interactions_approval_key" UNIQUE("draft_id","draft_version"),
	CONSTRAINT "growth_interactions_type" CHECK ("growth_interactions"."type" IN ('sent', 'reply', 'positive_reply', 'meeting', 'conversion', 'opt_out')),
	CONSTRAINT "growth_interactions_draft" CHECK (num_nonnulls("growth_interactions"."draft_id", "growth_interactions"."draft_version") = CASE WHEN "growth_interactions"."type" = 'sent' THEN 2 ELSE 0 END)
);
--> statement-breakpoint
CREATE TABLE "growth_lead_moves" (
	"lead_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"from_stage" text NOT NULL,
	"to_stage" text NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_lead_moves_lead_id_seq_pk" PRIMARY KEY("lead_id","seq"),
	CONSTRAINT "growth_lead_moves_allowed" CHECK ("growth_lead_moves"."seq" >= 1 AND ("growth_lead_moves"."from_stage", "growth_lead_moves"."to_stage") IN (
        ('new', 'qualified'), ('qualified', 'draft_ready'),
        ('draft_ready', 'qualified'), ('draft_ready', 'contacted'),
        ('contacted', 'replied'), ('replied', 'converted'),
        ('new', 'closed'), ('qualified', 'closed'), ('draft_ready', 'closed'),
        ('contacted', 'closed'), ('replied', 'closed'), ('closed', 'qualified')))
);
--> statement-breakpoint
CREATE TABLE "growth_lead_revisions" (
	"lead_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"fields" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_lead_revisions_lead_id_seq_pk" PRIMARY KEY("lead_id","seq"),
	CONSTRAINT "growth_lead_revisions_seq" CHECK ("growth_lead_revisions"."seq" >= 1)
);
--> statement-breakpoint
CREATE TABLE "growth_leads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid,
	"opportunity_id" uuid NOT NULL,
	"stage" text DEFAULT 'new' NOT NULL,
	"move_seq" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_leads_stage" CHECK ("growth_leads"."stage" IN ('new', 'qualified', 'draft_ready', 'contacted', 'replied', 'converted', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "growth_marks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid,
	"contact_id" uuid,
	"seq" integer NOT NULL,
	"action" text NOT NULL,
	"reason" text NOT NULL,
	"decided_on" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_marks_company_seq_key" UNIQUE("company_id","seq"),
	CONSTRAINT "growth_marks_contact_seq_key" UNIQUE("contact_id","seq"),
	CONSTRAINT "growth_marks_target" CHECK (num_nonnulls("growth_marks"."company_id", "growth_marks"."contact_id") = 1),
	CONSTRAINT "growth_marks_action" CHECK ("growth_marks"."seq" >= 1 AND "growth_marks"."action" = CASE WHEN "growth_marks"."seq" % 2 = 1 THEN 'marked' ELSE 'lifted' END),
	CONSTRAINT "growth_marks_reason" CHECK (char_length("growth_marks"."reason") >= 1)
);
--> statement-breakpoint
ALTER TABLE "growth_approvals" ADD CONSTRAINT "growth_approvals_version_fk" FOREIGN KEY ("draft_id","version") REFERENCES "public"."growth_draft_versions"("draft_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_companies" ADD CONSTRAINT "growth_companies_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_contacts" ADD CONSTRAINT "growth_contacts_company_fk" FOREIGN KEY ("company_id","project_id") REFERENCES "public"."growth_companies"("id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_draft_versions" ADD CONSTRAINT "growth_draft_versions_draft_fk" FOREIGN KEY ("draft_id","lead_id") REFERENCES "public"."growth_drafts"("id","lead_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_draft_versions" ADD CONSTRAINT "growth_draft_versions_lead_revision_fk" FOREIGN KEY ("lead_id","lead_revision") REFERENCES "public"."growth_lead_revisions"("lead_id","seq") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_drafts" ADD CONSTRAINT "growth_drafts_lead_id_growth_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."growth_leads"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_interactions" ADD CONSTRAINT "growth_interactions_lead_id_growth_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."growth_leads"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_interactions" ADD CONSTRAINT "growth_interactions_approval_fk" FOREIGN KEY ("draft_id","draft_version") REFERENCES "public"."growth_approvals"("draft_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_interactions" ADD CONSTRAINT "growth_interactions_draft_fk" FOREIGN KEY ("draft_id","lead_id") REFERENCES "public"."growth_drafts"("id","lead_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_lead_moves" ADD CONSTRAINT "growth_lead_moves_lead_id_growth_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."growth_leads"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_lead_revisions" ADD CONSTRAINT "growth_lead_revisions_lead_id_growth_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."growth_leads"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_leads" ADD CONSTRAINT "growth_leads_company_fk" FOREIGN KEY ("company_id","project_id") REFERENCES "public"."growth_companies"("id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_leads" ADD CONSTRAINT "growth_leads_contact_fk" FOREIGN KEY ("contact_id","company_id") REFERENCES "public"."growth_contacts"("id","company_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_leads" ADD CONSTRAINT "growth_leads_opportunity_fk" FOREIGN KEY ("opportunity_id","project_id") REFERENCES "public"."opportunities"("id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_marks" ADD CONSTRAINT "growth_marks_company_id_growth_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."growth_companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_marks" ADD CONSTRAINT "growth_marks_contact_id_growth_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."growth_contacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_companies_profile_key" ON "growth_companies" USING btree ("project_id",lower("profile"));--> statement-breakpoint
CREATE UNIQUE INDEX "growth_contacts_profile_key" ON "growth_contacts" USING btree ("project_id",lower("profile"));--> statement-breakpoint
CREATE INDEX "growth_contacts_company_id_idx" ON "growth_contacts" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "growth_drafts_lead_id_idx" ON "growth_drafts" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "growth_interactions_lead_id_idx" ON "growth_interactions" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "growth_leads_project_id_idx" ON "growth_leads" USING btree ("project_id");
--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express. Records are kept, and
-- recorded text, moves, approvals and interactions do not change.
CREATE FUNCTION "public"."growth_records_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
	was jsonb := to_jsonb(OLD);
	now_is jsonb := to_jsonb(NEW);
	field text;
BEGIN
	-- The arguments name what is fixed; a leading ? allows filling in a null.
	FOREACH field IN ARRAY TG_ARGV LOOP
		IF now_is -> ltrim(field, '?') IS DISTINCT FROM was -> ltrim(field, '?')
			AND NOT (field LIKE '?%' AND was ->> ltrim(field, '?') IS NULL) THEN
			RAISE EXCEPTION '% records keep their %', TG_TABLE_NAME, ltrim(field, '?')
				USING ERRCODE = 'restrict_violation';
		END IF;
	END LOOP;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "growth_companies_guard_update"
	BEFORE UPDATE ON "growth_companies"
	FOR EACH ROW EXECUTE FUNCTION "public"."growth_records_guard"('id', 'project_id', 'created_at', '?domain', '?profile');
--> statement-breakpoint
CREATE TRIGGER "growth_contacts_guard_update"
	BEFORE UPDATE ON "growth_contacts"
	FOR EACH ROW EXECUTE FUNCTION "public"."growth_records_guard"('id', 'project_id', 'company_id', 'created_at', '?email', '?profile');
--> statement-breakpoint
CREATE TRIGGER "growth_leads_guard_update"
	BEFORE UPDATE ON "growth_leads"
	FOR EACH ROW EXECUTE FUNCTION "public"."growth_records_guard"('id', 'project_id', 'company_id', 'opportunity_id', 'created_at', '?contact_id');
--> statement-breakpoint
CREATE TRIGGER "growth_drafts_guard_update"
	BEFORE UPDATE ON "growth_drafts"
	FOR EACH ROW EXECUTE FUNCTION "public"."growth_records_guard"('id', 'lead_id', 'created_at');
--> statement-breakpoint
DO $$
DECLARE
	kept text;
	history constant text[] := ARRAY['growth_marks', 'growth_lead_revisions',
		'growth_lead_moves', 'growth_draft_versions', 'growth_approvals',
		'growth_interactions'];
BEGIN
	FOREACH kept IN ARRAY history || ARRAY['growth_companies', 'growth_contacts',
		'growth_leads', 'growth_drafts'] LOOP
		EXECUTE format(
			'CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION public.opportunity_records_are_kept()',
			kept || '_no_delete', kept);
		EXECUTE format(
			'CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION public.opportunity_records_are_kept()',
			kept || '_no_truncate', kept);
	END LOOP;
	FOREACH kept IN ARRAY history LOOP
		EXECUTE format(
			'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION public.opportunity_records_are_kept()',
			kept || '_append_only', kept);
	END LOOP;
END;
$$;
--> statement-breakpoint
-- A lead starts as new, for a validated opportunity or the venture it became,
-- and its stage changes only together with a recorded move.
CREATE FUNCTION "public"."growth_leads_stage_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		PERFORM 1 FROM opportunities
			WHERE id = NEW.opportunity_id AND stage IN ('validated', 'venture')
			FOR SHARE;
		IF NOT FOUND OR NEW.stage <> 'new' OR NEW.move_seq <> 0 THEN
			RAISE EXCEPTION 'a lead starts as new, for a validated opportunity'
				USING ERRCODE = 'restrict_violation';
		END IF;
	ELSIF (NEW.stage, NEW.move_seq) IS DISTINCT FROM (OLD.stage, OLD.move_seq)
		AND NOT (NEW.move_seq = OLD.move_seq + 1 AND EXISTS (
			SELECT 1 FROM growth_lead_moves
			WHERE lead_id = NEW.id AND seq = NEW.move_seq
				AND from_stage = OLD.stage AND to_stage = NEW.stage)) THEN
		RAISE EXCEPTION 'a lead changes its stage only by a recorded move'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "growth_leads_stage"
	BEFORE INSERT OR UPDATE ON "growth_leads"
	FOR EACH ROW EXECUTE FUNCTION "public"."growth_leads_stage_guard"();
--> statement-breakpoint
-- Updating the company or contact makes a mark wait for an approval or a sent
-- message that is being recorded, and the other way round.
CREATE FUNCTION "public"."growth_marks_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	UPDATE growth_companies SET updated_at = now() WHERE id = NEW.company_id;
	UPDATE growth_contacts SET updated_at = now() WHERE id = NEW.contact_id;
	IF NEW.seq <> 1 + (SELECT coalesce(max(seq), 0) FROM growth_marks
		WHERE company_id = NEW.company_id OR contact_id = NEW.contact_id) THEN
		RAISE EXCEPTION 'a do-not-contact decision follows the one before it'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "growth_marks_guard_insert"
	BEFORE INSERT ON "growth_marks"
	FOR EACH ROW EXECUTE FUNCTION "public"."growth_marks_guard"();
--> statement-breakpoint
-- Approving a draft and recording a sent message: only the current version, to
-- the address on record, and never for a company or contact marked
-- do-not-contact.
CREATE FUNCTION "public"."growth_outgoing_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
	lead growth_leads%ROWTYPE;
	company growth_companies%ROWTYPE;
	contact growth_contacts%ROWTYPE;
	draft growth_drafts%ROWTYPE;
	used_version integer;
	used_channel text;
	used_recipient text;
BEGIN
	IF TG_TABLE_NAME = 'growth_approvals' THEN
		used_version := NEW.version;
		used_channel := NEW.channel;
		used_recipient := NEW.recipient;
	ELSE
		used_version := NEW.draft_version;
		SELECT channel, recipient INTO used_channel, used_recipient
			FROM growth_approvals
			WHERE draft_id = NEW.draft_id AND version = NEW.draft_version;
	END IF;
	SELECT * INTO draft FROM growth_drafts WHERE id = NEW.draft_id FOR SHARE;
	SELECT * INTO lead FROM growth_leads WHERE id = draft.lead_id FOR SHARE;
	SELECT * INTO company FROM growth_companies WHERE id = lead.company_id FOR SHARE;
	SELECT * INTO contact FROM growth_contacts WHERE id = lead.contact_id FOR SHARE;
	IF EXISTS (
		SELECT 1 FROM growth_marks
		WHERE company_id = lead.company_id OR contact_id = lead.contact_id
		GROUP BY company_id, contact_id
		HAVING max(seq) % 2 = 1
	) THEN
		RAISE EXCEPTION 'this company or contact is marked do-not-contact'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF used_version IS DISTINCT FROM draft.version
		OR NOT EXISTS (SELECT 1 FROM growth_draft_versions
			WHERE draft_id = draft.id AND version = used_version AND channel = used_channel)
		OR used_recipient IS DISTINCT FROM (CASE used_channel
			WHEN 'email' THEN contact.email
			WHEN 'profile' THEN CASE WHEN lead.contact_id IS NULL
				THEN company.profile ELSE contact.profile END
			ELSE company.domain END)
		OR used_recipient IS NULL THEN
		RAISE EXCEPTION 'an approval covers the current version, its channel and its recipient'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "growth_approvals_outgoing"
	BEFORE INSERT ON "growth_approvals"
	FOR EACH ROW EXECUTE FUNCTION "public"."growth_outgoing_guard"();
--> statement-breakpoint
CREATE TRIGGER "growth_interactions_outgoing"
	BEFORE INSERT ON "growth_interactions"
	FOR EACH ROW WHEN (NEW.type = 'sent')
	EXECUTE FUNCTION "public"."growth_outgoing_guard"();
