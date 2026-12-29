"use client";

import { useEffect, useRef, useState } from "react";
import {
  errorText,
  OUTCOME_LABELS,
  opportunityRequest,
  STAGE_LABELS,
  TYPE_LABELS,
  type OpportunityDetail,
  type Stage,
} from "../../src/opportunities/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";

/**
 * The only way to move a stage. It loads the opportunity itself, so the
 * evidence shown is what the confirmation covers.
 */
export function DecisionDialog({
  projectId,
  id,
  onDone,
  onClose,
}: {
  projectId: string;
  id: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [found, setFound] = useState<OpportunityDetail | null>(null);
  const [to, setTo] = useState<Stage | "">("");
  const [rationale, setRationale] = useState("");
  const [alternatives, setAlternatives] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [loads, setLoads] = useState(0);
  useUnsavedWarning(Boolean(rationale || alternatives));

  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    void opportunityRequest<OpportunityDetail>(
      "GET",
      `/api/opportunities/${id}?project=${projectId}`,
    ).then((result) => {
      if (result.ok) setFound(result.data);
      else setMessage(errorText(result.error.code));
    });
  }, [id, projectId, loads]);

  const evidence =
    found?.experiments.filter(
      (experiment) =>
        experiment.state === "completed" && experiment.observations.length > 0,
    ) ?? [];
  const validating = to === "validated";
  const unfinished =
    found?.experiments.filter((experiment) => experiment.targets.length > 0)
      .length ?? 0;
  const blocked = !to
    ? "Choose a stage."
    : validating && evidence.length === 0
      ? errorText("evidence_required")
      : validating && !confirmed
        ? errorText("confirmation_required")
        : "";

  async function submit() {
    if (!found || !to) return;
    setBusy(true);
    setMessage("");
    const result = await opportunityRequest(
      "POST",
      `/api/opportunities/${id}/actions?project=${projectId}`,
      {
        action: "decide",
        to,
        expectedDecision: found.decisionSeq,
        rationale,
        alternatives,
        ...(validating
          ? { confirmedEvidence: evidence.map((experiment) => experiment.id) }
          : {}),
      },
    );
    setBusy(false);
    if (result.ok) {
      // Closing first returns focus to the button that opened it.
      dialog.current?.close();
      return onDone();
    }
    setMessage(errorText(result.error.code));
    // Show the state that refused it; what was typed stays.
    if (result.error.code !== "invalid_input") {
      setConfirmed(false);
      setTo("");
      setLoads((n) => n + 1);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="panel decision-dialog"
      aria-labelledby="decision-heading"
      onClose={onClose}
    >
      <h2 id="decision-heading">
        {found ? `Change stage of ${found.name}` : "Change stage"}
      </h2>
      {!found ? (
        <p>{message ? "" : "Loading…"}</p>
      ) : (
        <form
          className="opportunity-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <p>Current stage: {STAGE_LABELS[found.stage]}</p>
          <label>
            New stage
            <select
              value={to}
              required
              onChange={(event) => {
                setTo(event.target.value as Stage | "");
                setConfirmed(false);
              }}
            >
              <option value="">Choose…</option>
              {found.targets.map((stage) => (
                <option key={stage} value={stage}>
                  {STAGE_LABELS[stage]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Rationale
            <textarea
              value={rationale}
              required
              maxLength={5000}
              rows={3}
              onChange={(event) => setRationale(event.target.value)}
            />
          </label>
          <label>
            Alternatives considered
            <textarea
              value={alternatives}
              maxLength={5000}
              rows={2}
              onChange={(event) => setAlternatives(event.target.value)}
            />
          </label>
          {to === "venture" && (
            <p>
              This starts the project’s venture with the name and business model
              recorded here. The opportunity, its evidence, experiments and
              decisions stay readable but can no longer change.
              {unfinished > 0 &&
                ` Experiments that are not finished and will stay so: ${unfinished}.`}
            </p>
          )}
          {validating && (
            <fieldset>
              <legend>Evidence</legend>
              {evidence.length === 0 ? (
                <p>No completed experiment with an observation.</p>
              ) : (
                <>
                  <ul>
                    {evidence.map((experiment) => (
                      <li key={experiment.id}>
                        {TYPE_LABELS[experiment.type]}: {experiment.measure}.
                        Threshold: {experiment.successThreshold}. Outcome:{" "}
                        {OUTCOME_LABELS[experiment.outcome!]}.
                        <ul>
                          {experiment.observations.map((observation) => (
                            <li key={observation.id}>
                              {observation.observedOn} ({observation.kind}):{" "}
                              {observation.what}
                            </li>
                          ))}
                        </ul>
                      </li>
                    ))}
                  </ul>
                  <label className="inline">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(event) => setConfirmed(event.target.checked)}
                    />{" "}
                    I have reviewed this evidence and decide it is validated
                  </label>
                </>
              )}
            </fieldset>
          )}
          {blocked && <p id="decision-blocked">{blocked}</p>}
          <div className="onboarding-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={busy || blocked !== ""}
              aria-describedby={blocked ? "decision-blocked" : undefined}
            >
              {busy ? "Saving…" : "Record decision"}
            </button>
          </div>
        </form>
      )}
      <p className="form-message" role="alert">
        {message}
      </p>
      <button
        type="button"
        className="secondary-button"
        onClick={() => dialog.current?.close()}
      >
        Cancel
      </button>
    </dialog>
  );
}
