ALTER TABLE "conversations" ADD COLUMN "signal_id" uuid;--> statement-breakpoint
ALTER TABLE "signal_assessments" ADD COLUMN "source_run_id" uuid;--> statement-breakpoint
ALTER TABLE "signal_claim_versions" ADD COLUMN "source_run_id" uuid;--> statement-breakpoint
ALTER TABLE "signal_insights" ADD COLUMN "source_run_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_signal_fk" FOREIGN KEY ("signal_id","project_id") REFERENCES "public"."signals"("id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_assessments" ADD CONSTRAINT "signal_assessments_source_run_id_runs_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_claim_versions" ADD CONSTRAINT "signal_claim_versions_source_run_id_runs_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_insights" ADD CONSTRAINT "signal_insights_source_run_id_runs_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversations_signal_idx" ON "conversations" USING btree ("signal_id") WHERE "conversations"."signal_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_signal_project" CHECK ("conversations"."signal_id" IS NULL OR "conversations"."project_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "signal_claim_versions" ADD CONSTRAINT "signal_claim_versions_source_run" CHECK ("signal_claim_versions"."source_run_id" IS NULL OR "signal_claim_versions"."status" = 'unverified');