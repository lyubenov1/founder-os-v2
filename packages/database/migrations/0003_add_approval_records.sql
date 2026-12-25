CREATE TYPE "public"."approval_actor_kind" AS ENUM('owner', 'policy', 'provider', 'system');--> statement-breakpoint
CREATE TYPE "public"."approval_kind" AS ENUM('command', 'file_change', 'permissions', 'user_input', 'other');--> statement-breakpoint
CREATE TYPE "public"."approval_risk_tier" AS ENUM('R0', 'R1', 'R2', 'R3');--> statement-breakpoint
CREATE TYPE "public"."approval_state" AS ENUM('pending', 'approved', 'denied', 'expired', 'revoked', 'consumed');--> statement-breakpoint
CREATE TYPE "public"."approval_subject_kind" AS ENUM('provider_request');--> statement-breakpoint
CREATE TABLE "approval_decisions" (
	"approval_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"from_state" "approval_state",
	"to_state" "approval_state" NOT NULL,
	"actor_kind" "approval_actor_kind" NOT NULL,
	"actor_id" varchar(128),
	"reason" varchar(200),
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_decisions_approval_id_seq_pk" PRIMARY KEY("approval_id","seq"),
	CONSTRAINT "approval_decisions_seq_nonnegative" CHECK ("approval_decisions"."seq" >= 0),
	CONSTRAINT "approval_decisions_first_is_request" CHECK (("approval_decisions"."seq" = 0) = ("approval_decisions"."from_state" IS NULL)),
	CONSTRAINT "approval_decisions_owner_has_id" CHECK ("approval_decisions"."actor_kind" <> 'owner' OR "approval_decisions"."actor_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "approval_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"subject_kind" "approval_subject_kind" NOT NULL,
	"provider_session_id" varchar(128),
	"provider_turn_id" varchar(128),
	"provider_request_id" varchar(128) NOT NULL,
	"kind" "approval_kind" NOT NULL,
	"summary" text NOT NULL,
	"action_hash" char(64) NOT NULL,
	"policy_version_id" varchar(128) NOT NULL,
	"risk_tier" "approval_risk_tier" NOT NULL,
	"state" "approval_state" DEFAULT 'pending' NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "approval_requests_native_subject_key" UNIQUE NULLS NOT DISTINCT("run_id","provider_session_id","provider_turn_id","provider_request_id"),
	CONSTRAINT "approval_requests_action_hash_format" CHECK ("approval_requests"."action_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "approval_requests_summary_length" CHECK (char_length("approval_requests"."summary") BETWEEN 1 AND 2000),
	CONSTRAINT "approval_requests_expiry_after_request" CHECK ("approval_requests"."expires_at" > "approval_requests"."requested_at"),
	CONSTRAINT "approval_requests_consumed_at_matches_state" CHECK (("approval_requests"."state" = 'consumed') = ("approval_requests"."consumed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "approval_decisions" ADD CONSTRAINT "approval_decisions_approval_id_approval_requests_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."approval_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_requests_run_id_state_idx" ON "approval_requests" USING btree ("run_id","state");--> statement-breakpoint
-- Hand-written below: triggers Drizzle cannot express. They back the domain rules in
-- @founderos/agents with database guarantees (PRD §4.4 and §13).
CREATE FUNCTION "public"."approval_records_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'approval records are append-only'
		USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "approval_decisions_no_update_or_delete"
	BEFORE UPDATE OR DELETE ON "approval_decisions"
	FOR EACH ROW EXECUTE FUNCTION "public"."approval_records_append_only"();
--> statement-breakpoint
CREATE TRIGGER "approval_decisions_no_truncate"
	BEFORE TRUNCATE ON "approval_decisions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."approval_records_append_only"();
--> statement-breakpoint
CREATE FUNCTION "public"."approval_requests_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP <> 'UPDATE' THEN
		RAISE EXCEPTION 'approval requests cannot be deleted'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.run_id, NEW.subject_kind, NEW.provider_session_id, NEW.provider_turn_id,
		NEW.provider_request_id, NEW.kind, NEW.summary, NEW.action_hash, NEW.policy_version_id,
		NEW.risk_tier, NEW.requested_at, NEW.expires_at)
		IS DISTINCT FROM
		(OLD.id, OLD.run_id, OLD.subject_kind, OLD.provider_session_id, OLD.provider_turn_id,
		OLD.provider_request_id, OLD.kind, OLD.summary, OLD.action_hash, OLD.policy_version_id,
		OLD.risk_tier, OLD.requested_at, OLD.expires_at) THEN
		RAISE EXCEPTION 'the action an approval is bound to cannot change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NOT (
		(OLD.state = 'pending' AND NEW.state IN ('approved', 'denied', 'expired', 'revoked'))
		OR (OLD.state = 'approved' AND NEW.state IN ('consumed', 'expired', 'revoked'))
	) THEN
		RAISE EXCEPTION 'approval cannot move from % to %', OLD.state, NEW.state
			USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.state IN ('approved', 'consumed') AND clock_timestamp() >= OLD.expires_at THEN
		-- FounderOS-specific SQLSTATE, so callers can tell expiry from an invalid transition.
		RAISE EXCEPTION 'approval has expired'
			USING ERRCODE = 'FOE01';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "approval_requests_guard_update_or_delete"
	BEFORE UPDATE OR DELETE ON "approval_requests"
	FOR EACH ROW EXECUTE FUNCTION "public"."approval_requests_guard"();
--> statement-breakpoint
CREATE TRIGGER "approval_requests_no_truncate"
	BEFORE TRUNCATE ON "approval_requests"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."approval_records_append_only"();
