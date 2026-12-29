-- A conversation is started from a signal or not; that never changes.
CREATE FUNCTION "public"."conversations_signal_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.signal_id IS DISTINCT FROM OLD.signal_id THEN
		RAISE EXCEPTION 'the signal of a conversation cannot change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "conversations_signal_guard_update"
	BEFORE UPDATE ON "conversations"
	FOR EACH ROW EXECUTE FUNCTION "public"."conversations_signal_guard"();
--> statement-breakpoint
-- A source run is a finished one of a conversation started from the same signal, and so
-- of the same project.
CREATE FUNCTION "public"."signal_source_run_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.source_run_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM "public"."runs" r
		JOIN "public"."conversations" c ON c.id = r.conversation_id
		WHERE r.id = NEW.source_run_id AND c.signal_id = NEW.signal_id AND r.state = 'succeeded'
	) THEN
		RAISE EXCEPTION 'the source run is not a finished one of this signal'
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "signal_claim_versions_source_run_guard"
	BEFORE INSERT ON "signal_claim_versions"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_source_run_guard"();
--> statement-breakpoint
CREATE TRIGGER "signal_assessments_source_run_guard"
	BEFORE INSERT ON "signal_assessments"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_source_run_guard"();
--> statement-breakpoint
CREATE TRIGGER "signal_insights_source_run_guard"
	BEFORE INSERT ON "signal_insights"
	FOR EACH ROW EXECUTE FUNCTION "public"."signal_source_run_guard"();
