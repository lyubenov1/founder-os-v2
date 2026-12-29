CREATE TABLE "venture_metric_values" (
	"metric_id" uuid NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"kind" text NOT NULL,
	"version" integer NOT NULL,
	"amount" numeric,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "venture_metric_values_pk" PRIMARY KEY("metric_id","period_start","period_end","kind","version"),
	CONSTRAINT "venture_metric_values_version" CHECK ("venture_metric_values"."version" >= 1),
	CONSTRAINT "venture_metric_values_period" CHECK ("venture_metric_values"."period_start" <= "venture_metric_values"."period_end"),
	CONSTRAINT "venture_metric_values_kind" CHECK ("venture_metric_values"."kind" IN ('actual', 'forecast')),
	CONSTRAINT "venture_metric_values_amount" CHECK ("venture_metric_values"."amount" IS NULL OR (abs("venture_metric_values"."amount") < 1e15 AND scale("venture_metric_values"."amount") <= 6)),
	CONSTRAINT "venture_metric_values_source" CHECK (char_length("venture_metric_values"."source") >= 1)
);
--> statement-breakpoint
CREATE TABLE "venture_metrics" (
	"id" uuid PRIMARY KEY NOT NULL,
	"venture_id" uuid NOT NULL,
	"name" text NOT NULL,
	"meaning" text NOT NULL,
	"currency" char(3),
	"unit" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "venture_metrics_name" CHECK (char_length("venture_metrics"."name") >= 1),
	CONSTRAINT "venture_metrics_unit" CHECK (("venture_metrics"."currency" IS NULL) = ("venture_metrics"."unit" <> ''))
);
--> statement-breakpoint
ALTER TABLE "venture_metric_values" ADD CONSTRAINT "venture_metric_values_metric_id_venture_metrics_id_fk" FOREIGN KEY ("metric_id") REFERENCES "public"."venture_metrics"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "venture_metrics" ADD CONSTRAINT "venture_metrics_venture_id_ventures_id_fk" FOREIGN KEY ("venture_id") REFERENCES "public"."ventures"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "venture_metrics_name_idx" ON "venture_metrics" USING btree ("venture_id",lower("name"));
--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express. Recorded values are
-- append-only, and a metric keeps its venture, currency and unit.
CREATE FUNCTION "public"."venture_metrics_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.venture_id, NEW.currency, NEW.unit, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.venture_id, OLD.currency, OLD.unit, OLD.created_at) THEN
		RAISE EXCEPTION 'a metric keeps its venture, currency and unit'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "venture_metrics_guard_update"
	BEFORE UPDATE ON "venture_metrics"
	FOR EACH ROW EXECUTE FUNCTION "public"."venture_metrics_guard"();
--> statement-breakpoint
CREATE TRIGGER "venture_metrics_no_delete"
	BEFORE DELETE ON "venture_metrics"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_metric_values_append_only"
	BEFORE UPDATE OR DELETE ON "venture_metric_values"
	FOR EACH ROW EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_metrics_no_truncate"
	BEFORE TRUNCATE ON "venture_metrics"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
--> statement-breakpoint
CREATE TRIGGER "venture_metric_values_no_truncate"
	BEFORE TRUNCATE ON "venture_metric_values"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."opportunity_records_are_kept"();
