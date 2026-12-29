-- As in 0015, and a corrected claim is a source too.
CREATE OR REPLACE FUNCTION "public"."knowledge_proposal_scope"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'UPDATE' THEN
		IF (NEW.id, NEW.project_id, NEW.source_message_id, NEW.source_run_id, NEW.source_document_id, NEW.source_sha256, NEW.created_at, NEW.source_kind, NEW.source_record_id, NEW.source_record_seq)
			IS DISTINCT FROM (OLD.id, OLD.project_id, OLD.source_message_id, OLD.source_run_id, OLD.source_document_id, OLD.source_sha256, OLD.created_at, OLD.source_kind, OLD.source_record_id, OLD.source_record_seq) THEN
			RAISE EXCEPTION 'a proposal source cannot change' USING ERRCODE = 'restrict_violation';
		END IF;
		-- A new version returns to review; otherwise only the state moves.
		IF NOT (
			(NEW.version = OLD.version + 1 AND NEW.state = 'proposed' AND OLD.state IN ('proposed', 'conflicted'))
			OR (NEW.version = OLD.version AND (OLD.state, NEW.state) IN (
				('proposed', 'approved'), ('proposed', 'rejected'), ('proposed', 'conflicted'),
				('conflicted', 'rejected'),
				('approved', 'approved'), ('approved', 'applied'), ('approved', 'rejected'), ('approved', 'conflicted'),
				('applied', 'undone')
			))
		) THEN
			RAISE EXCEPTION 'a proposal cannot change state like that' USING ERRCODE = 'check_violation';
		END IF;
		RETURN NEW;
	END IF;
	IF NEW.state <> 'proposed' OR NEW.version <> 1 THEN
		RAISE EXCEPTION 'a proposal starts in review' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.source_message_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
		WHERE m.id = NEW.source_message_id AND c.project_id = NEW.project_id
	) THEN
		RAISE EXCEPTION 'the source message is not of this project' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.source_document_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM documents d WHERE d.id = NEW.source_document_id AND d.project_id = NEW.project_id
	) THEN
		RAISE EXCEPTION 'the source document is not of this project' USING ERRCODE = 'check_violation';
	END IF;
	-- A record source belongs to the proposal's project.
	IF NEW.source_kind = 'insight' AND NOT EXISTS (
		SELECT 1 FROM signal_insights i JOIN signals s ON s.id = i.signal_id
		WHERE i.id = NEW.source_record_id AND s.project_id = NEW.project_id
	) THEN
		RAISE EXCEPTION 'the source insight is not of this project' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.source_kind = 'decision' AND NOT EXISTS (
		SELECT 1 FROM opportunity_decisions d JOIN opportunities o ON o.id = d.opportunity_id
		WHERE d.opportunity_id = NEW.source_record_id AND d.seq = NEW.source_record_seq AND o.project_id = NEW.project_id
	) THEN
		RAISE EXCEPTION 'the source decision is not of this project' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.source_kind = 'experiment' AND NOT EXISTS (
		SELECT 1 FROM opportunity_experiments e JOIN opportunities o ON o.id = e.opportunity_id
		WHERE e.id = NEW.source_record_id AND e.state = 'completed' AND o.project_id = NEW.project_id
	) THEN
		RAISE EXCEPTION 'the source experiment is not a completed one of this project' USING ERRCODE = 'check_violation';
	END IF;
	IF NEW.source_kind = 'claim' AND NOT EXISTS (
		SELECT 1 FROM signal_claim_versions v JOIN signals s ON s.id = v.signal_id
		WHERE v.claim_id = NEW.source_record_id AND v.version = NEW.source_record_seq AND v.reason IS NOT NULL AND s.project_id = NEW.project_id
	) THEN
		RAISE EXCEPTION 'the source claim version is not a correction of this project' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
