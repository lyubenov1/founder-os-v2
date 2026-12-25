CREATE TABLE "opportunity_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"signal_id" uuid NOT NULL,
	"insight_id" uuid,
	"role" text NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "opportunity_links_role" CHECK ("opportunity_links"."role" IN ('supports', 'contradicts', 'background'))
);
--> statement-breakpoint
ALTER TABLE "opportunities" ADD CONSTRAINT "opportunities_id_project_id_key" UNIQUE("id","project_id");
--> statement-breakpoint
ALTER TABLE "signals" ADD CONSTRAINT "signals_id_project_id_key" UNIQUE("id","project_id");
--> statement-breakpoint
ALTER TABLE "opportunity_links" ADD CONSTRAINT "opportunity_links_opportunity_fk" FOREIGN KEY ("opportunity_id","project_id") REFERENCES "public"."opportunities"("id","project_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "opportunity_links" ADD CONSTRAINT "opportunity_links_signal_fk" FOREIGN KEY ("signal_id","project_id") REFERENCES "public"."signals"("id","project_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "opportunity_links" ADD CONSTRAINT "opportunity_links_insight_fk" FOREIGN KEY ("insight_id","signal_id") REFERENCES "public"."signal_insights"("id","signal_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "opportunity_links_active_signal_idx" ON "opportunity_links" USING btree ("opportunity_id","signal_id") WHERE "opportunity_links"."removed_at" IS NULL AND "opportunity_links"."insight_id" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "opportunity_links_active_insight_idx" ON "opportunity_links" USING btree ("opportunity_id","insight_id") WHERE "opportunity_links"."removed_at" IS NULL AND "opportunity_links"."insight_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "opportunity_links_signal_id_idx" ON "opportunity_links" USING btree ("signal_id");
--> statement-breakpoint
-- Hand-written below. The unique constraints above were moved ahead of the
-- foreign keys that need them; regeneration puts them after. A link is kept:
-- only its removal time can be set, once.
CREATE FUNCTION "public"."opportunity_links_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL
		OR (NEW.id, NEW.project_id, NEW.opportunity_id, NEW.signal_id, NEW.insight_id, NEW.role, NEW.note, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.project_id, OLD.opportunity_id, OLD.signal_id, OLD.insight_id, OLD.role, OLD.note, OLD.created_at) THEN
		RAISE EXCEPTION 'a link can only be removed'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "opportunity_links_guard_update"
	BEFORE UPDATE ON "opportunity_links"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_links_guard"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_links_no_delete"
	BEFORE DELETE ON "opportunity_links"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "opportunity_links_no_truncate"
	BEFORE TRUNCATE ON "opportunity_links"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
