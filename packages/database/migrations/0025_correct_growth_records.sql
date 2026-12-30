CREATE TABLE "growth_corrections" (
	"interaction_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"type" text,
	"occurred_on" date,
	"note" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_corrections_interaction_id_seq_pk" PRIMARY KEY("interaction_id","seq"),
	CONSTRAINT "growth_corrections_type" CHECK ("growth_corrections"."type" IN ('sent', 'inquiry', 'reply', 'positive_reply', 'meeting', 'conversion', 'opt_out')),
	CONSTRAINT "growth_corrections_happened" CHECK ("growth_corrections"."seq" >= 1 AND num_nonnulls("growth_corrections"."type", "growth_corrections"."occurred_on") IN (0, 2)),
	CONSTRAINT "growth_corrections_reason" CHECK (char_length("growth_corrections"."reason") >= 1)
);
--> statement-breakpoint
ALTER TABLE "growth_interactions" DROP CONSTRAINT "growth_interactions_type";--> statement-breakpoint
ALTER TABLE "growth_lead_moves" DROP CONSTRAINT "growth_lead_moves_allowed";--> statement-breakpoint
ALTER TABLE "growth_corrections" ADD CONSTRAINT "growth_corrections_interaction_id_growth_interactions_id_fk" FOREIGN KEY ("interaction_id") REFERENCES "public"."growth_interactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_interactions" ADD CONSTRAINT "growth_interactions_type" CHECK ("growth_interactions"."type" IN ('sent', 'inquiry', 'reply', 'positive_reply', 'meeting', 'conversion', 'opt_out'));--> statement-breakpoint
ALTER TABLE "growth_lead_moves" ADD CONSTRAINT "growth_lead_moves_allowed" CHECK ("growth_lead_moves"."seq" >= 1 AND ("growth_lead_moves"."from_stage", "growth_lead_moves"."to_stage") IN (
        ('new', 'qualified'), ('qualified', 'draft_ready'),
        ('draft_ready', 'qualified'), ('draft_ready', 'contacted'),
        ('contacted', 'replied'), ('replied', 'converted'),
        ('new', 'closed'), ('qualified', 'closed'), ('draft_ready', 'closed'),
        ('contacted', 'closed'), ('replied', 'closed'), ('closed', 'qualified'),
        ('qualified', 'replied'), ('converted', 'closed')));
--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express. A correction follows the
-- one before it, none follows the final one that it did not happen, and a sent
-- message stays one.
CREATE FUNCTION "public"."growth_corrections_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.seq <> 1 + (SELECT count(*) FROM growth_corrections
			WHERE interaction_id = NEW.interaction_id)
		OR EXISTS (SELECT 1 FROM growth_corrections
			WHERE interaction_id = NEW.interaction_id AND type IS NULL)
		OR EXISTS (SELECT 1 FROM growth_interactions
			WHERE id = NEW.interaction_id AND (type = 'sent') <> (NEW.type = 'sent')) THEN
		RAISE EXCEPTION 'this correction does not follow from what is recorded'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "growth_corrections_guard_insert"
	BEFORE INSERT ON "growth_corrections"
	FOR EACH ROW EXECUTE FUNCTION "public"."growth_corrections_guard"();
--> statement-breakpoint
CREATE TRIGGER "growth_corrections_append_only"
	BEFORE UPDATE OR DELETE ON "growth_corrections"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "growth_corrections_no_truncate"
	BEFORE TRUNCATE ON "growth_corrections"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
