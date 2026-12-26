-- Hand-written: a file change shown incompletely can only be denied.
CREATE OR REPLACE FUNCTION "public"."approval_requests_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP <> 'UPDATE' THEN
		RAISE EXCEPTION 'approval requests cannot be deleted'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.run_id, NEW.subject_kind, NEW.provider_session_id, NEW.provider_turn_id,
		NEW.provider_request_id, NEW.kind, NEW.summary, NEW.action_hash, NEW.policy_version_id,
		NEW.risk_tier, NEW.requested_at, NEW.expires_at, NEW.preview)
		IS DISTINCT FROM
		(OLD.id, OLD.run_id, OLD.subject_kind, OLD.provider_session_id, OLD.provider_turn_id,
		OLD.provider_request_id, OLD.kind, OLD.summary, OLD.action_hash, OLD.policy_version_id,
		OLD.risk_tier, OLD.requested_at, OLD.expires_at, OLD.preview) THEN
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
	IF OLD.state = 'pending' AND NEW.state = 'approved' AND OLD.preview IS NULL THEN
		-- The owner cannot approve an action they could not see.
		RAISE EXCEPTION 'an approval without a preview cannot be approved'
			USING ERRCODE = 'FOE02';
	END IF;
	IF OLD.state IS DISTINCT FROM NEW.state AND NEW.state IN ('approved', 'consumed')
		AND OLD.preview IS NOT NULL AND OLD.preview->>'kind' IS DISTINCT FROM 'command'
		AND (
			OLD.preview->>'kind' IS DISTINCT FROM 'file_change'
			OR OLD.preview->'truncated' IS DISTINCT FROM 'false'::jsonb
			OR CASE WHEN jsonb_typeof(OLD.preview->'files') = 'array' THEN EXISTS (
				-- A preview stored before 0017 has no `incomplete`, so it cannot be judged.
				SELECT 1 FROM jsonb_array_elements(OLD.preview->'files') AS f(file)
				WHERE f.file->'incomplete' IS DISTINCT FROM 'null'::jsonb
			) ELSE true END
		) THEN
		-- The owner cannot approve or use a file change they were not shown completely.
		-- Mirrors `approvalDenyOnlyReason` in packages/providers/src/approval-preview.ts.
		RAISE EXCEPTION 'an approval whose preview is incomplete cannot be approved'
			USING ERRCODE = 'FOE03';
	END IF;
	RETURN NEW;
END;
$$;
