CREATE TYPE "public"."signal_claim_kind" AS ENUM('fact', 'anecdote', 'forecast', 'promotion', 'opinion', 'recommendation');--> statement-breakpoint
CREATE TYPE "public"."signal_claim_status" AS ENUM('unverified', 'supported', 'contradicted', 'mixed');--> statement-breakpoint
CREATE TYPE "public"."signal_verdict" AS ENUM('actionable', 'worth_investigating', 'already_known', 'promotional', 'insufficient_evidence');--> statement-breakpoint
CREATE TABLE "signal_assessments" (
	"signal_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"verdict" "signal_verdict" NOT NULL,
	"summary" text NOT NULL,
	"limitations" text NOT NULL,
	"scores" jsonb NOT NULL,
	"weights" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signal_assessments_signal_id_version_pk" PRIMARY KEY("signal_id","version"),
	CONSTRAINT "signal_assessments_version" CHECK ("signal_assessments"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "signal_claim_versions" (
	"claim_id" uuid NOT NULL,
	"signal_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"statement" text NOT NULL,
	"excerpt" text,
	"excerpt_start" integer,
	"excerpt_end" integer,
	"kind" "signal_claim_kind" NOT NULL,
	"status" "signal_claim_status" NOT NULL,
	"evidence" jsonb NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signal_claim_versions_claim_id_version_pk" PRIMARY KEY("claim_id","version"),
	CONSTRAINT "signal_claim_versions_version" CHECK ("signal_claim_versions"."version" >= 1),
	CONSTRAINT "signal_claim_versions_reason" CHECK (("signal_claim_versions"."version" = 1) = ("signal_claim_versions"."reason" IS NULL)),
	CONSTRAINT "signal_claim_versions_excerpt" CHECK (("signal_claim_versions"."excerpt" IS NULL) = ("signal_claim_versions"."excerpt_start" IS NULL) AND ("signal_claim_versions"."excerpt" IS NULL) = ("signal_claim_versions"."excerpt_end" IS NULL)),
	CONSTRAINT "signal_claim_versions_evidence" CHECK (CASE WHEN jsonb_typeof("signal_claim_versions"."evidence") = 'array' THEN "signal_claim_versions"."status" = 'unverified' OR jsonb_array_length("signal_claim_versions"."evidence") > 0 ELSE false END)
);
--> statement-breakpoint
CREATE TABLE "signal_claims" (
	"id" uuid PRIMARY KEY NOT NULL,
	"signal_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signal_claims_id_signal_key" UNIQUE("id","signal_id")
);
--> statement-breakpoint
CREATE TABLE "signal_insight_claims" (
	"insight_id" uuid NOT NULL,
	"claim_id" uuid NOT NULL,
	"signal_id" uuid NOT NULL,
	CONSTRAINT "signal_insight_claims_insight_id_claim_id_pk" PRIMARY KEY("insight_id","claim_id")
);
--> statement-breakpoint
CREATE TABLE "signal_insights" (
	"id" uuid PRIMARY KEY NOT NULL,
	"signal_id" uuid NOT NULL,
	"statement" text NOT NULL,
	"implications" text NOT NULL,
	"tags" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signal_insights_id_signal_key" UNIQUE("id","signal_id")
);
--> statement-breakpoint
CREATE TABLE "signals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"title" varchar(200) NOT NULL,
	"content" text NOT NULL,
	"sha256" char(64) NOT NULL,
	"source_url" varchar(2048),
	"author" varchar(200) NOT NULL,
	"published_on" date,
	"question" varchar(2000) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "signals_project_sha256_key" UNIQUE("project_id","sha256"),
	CONSTRAINT "signals_content_size" CHECK (octet_length("signals"."content") BETWEEN 1 AND 204800),
	CONSTRAINT "signals_sha256_matches" CHECK ("signals"."sha256" = encode(sha256(convert_to("signals"."content", 'UTF8')), 'hex')),
	CONSTRAINT "signals_source_url_scheme" CHECK ("signals"."source_url" ~* '^https?://')
);
--> statement-breakpoint
ALTER TABLE "signal_assessments" ADD CONSTRAINT "signal_assessments_signal_id_signals_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."signals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_claim_versions" ADD CONSTRAINT "signal_claim_versions_claim_fk" FOREIGN KEY ("claim_id","signal_id") REFERENCES "public"."signal_claims"("id","signal_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_claims" ADD CONSTRAINT "signal_claims_signal_id_signals_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."signals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_insight_claims" ADD CONSTRAINT "signal_insight_claims_insight_fk" FOREIGN KEY ("insight_id","signal_id") REFERENCES "public"."signal_insights"("id","signal_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_insight_claims" ADD CONSTRAINT "signal_insight_claims_claim_fk" FOREIGN KEY ("claim_id","signal_id") REFERENCES "public"."signal_claims"("id","signal_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_insights" ADD CONSTRAINT "signal_insights_signal_id_signals_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."signals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signals" ADD CONSTRAINT "signals_project_fk" FOREIGN KEY ("project_id","workspace_id") REFERENCES "public"."projects"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "signal_claim_versions_signal_idx" ON "signal_claim_versions" USING btree ("signal_id");--> statement-breakpoint
CREATE INDEX "signal_insights_signal_idx" ON "signal_insights" USING btree ("signal_id");--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express.
CREATE FUNCTION "public"."signal_records_keep"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'signal records are never changed or deleted';
END;
$$;
--> statement-breakpoint
CREATE FUNCTION "public"."signals_keep_original"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF to_jsonb(NEW) - 'archived_at' IS DISTINCT FROM to_jsonb(OLD) - 'archived_at' THEN
		RAISE EXCEPTION 'a captured signal is immutable';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "signals_keep_original" BEFORE UPDATE ON "signals"
	FOR EACH ROW EXECUTE FUNCTION "public"."signals_keep_original"();
--> statement-breakpoint
CREATE TRIGGER "signals_keep_rows" BEFORE DELETE ON "signals"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signals_keep_table" BEFORE TRUNCATE ON "signals"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_claims_keep_rows" BEFORE UPDATE OR DELETE ON "signal_claims"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_claims_keep_table" BEFORE TRUNCATE ON "signal_claims"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_claim_versions_keep_rows" BEFORE UPDATE OR DELETE ON "signal_claim_versions"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_claim_versions_keep_table" BEFORE TRUNCATE ON "signal_claim_versions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_assessments_keep_rows" BEFORE UPDATE OR DELETE ON "signal_assessments"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_assessments_keep_table" BEFORE TRUNCATE ON "signal_assessments"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_insights_keep_rows" BEFORE UPDATE OR DELETE ON "signal_insights"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_insights_keep_table" BEFORE TRUNCATE ON "signal_insights"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_insight_claims_keep_rows" BEFORE UPDATE OR DELETE ON "signal_insight_claims"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_records_keep"();
--> statement-breakpoint
CREATE TRIGGER "signal_insight_claims_keep_table" BEFORE TRUNCATE ON "signal_insight_claims"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."signal_records_keep"();
