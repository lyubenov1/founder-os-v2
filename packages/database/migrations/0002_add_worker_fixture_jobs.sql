CREATE SCHEMA "founderos_worker";
--> statement-breakpoint
CREATE TABLE "founderos_worker"."fixture_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
