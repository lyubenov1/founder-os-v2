"use client";

import { useCallback, useEffect, useState } from "react";
import {
  errorText,
  opportunityRequest,
  STAGE_LABELS,
  type ApiError,
  type OpportunityDetail,
} from "../../src/opportunities/client";
import { DecisionDialog } from "./decision-dialog";
import { EvidencePanel } from "./evidence-panel";
import { ExperimentsPanel } from "./experiments-panel";
import { HistoryPanel } from "./history-panel";
import { RecordPanel } from "./record-panel";
import { ScorePanel } from "./score-panel";

const TABS = {
  record: "Record",
  score: "Score",
  experiments: "Hypotheses and experiments",
  evidence: "Evidence",
  history: "History",
};
type Tab = keyof typeof TABS;

/** Sends one change, then reloads. The error is null on success. */
export type Act = (input: Record<string, unknown>) => Promise<ApiError | null>;

export function OpportunityDetailView({
  projectId,
  id,
}: {
  projectId: string;
  id: string;
}) {
  const [found, setFound] = useState<OpportunityDetail | null>(null);
  const [failed, setFailed] = useState("");
  const [tab, setTab] = useState<Tab>("record");
  const [deciding, setDeciding] = useState(false);
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    const result = await opportunityRequest<OpportunityDetail>(
      "GET",
      `/api/opportunities/${encodeURIComponent(id)}?project=${projectId}`,
    );
    if (result.ok) {
      setFound(result.data);
      setFailed("");
    } else setFailed(errorText(result.error.code));
  }, [id, projectId]);
  useEffect(() => {
    void load();
  }, [load]);

  const act: Act = async (input) => {
    setMessage("");
    const result = await opportunityRequest(
      "POST",
      `/api/opportunities/${id}/actions?project=${projectId}`,
      input,
    );
    if (result.ok || result.error.code !== "invalid_input") await load();
    setMessage(result.ok ? "Saved." : errorText(result.error.code));
    return result.ok ? null : result.error;
  };

  function arrows(key: string) {
    const names = Object.keys(TABS) as Tab[];
    const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const next =
      names[(names.indexOf(tab) + step + names.length) % names.length]!;
    setTab(next);
    document.getElementById(`tab-${next}`)?.focus();
  }

  const back = (
    <a className="provider-link" href={`/opportunities?project=${projectId}`}>
      All opportunities
    </a>
  );
  if (!found) {
    return (
      <div className="onboarding documents">
        {failed ? (
          <p role="alert">
            {failed}{" "}
            <button
              type="button"
              className="link-button"
              onClick={() => {
                setFailed("");
                void load();
              }}
            >
              Retry
            </button>
          </p>
        ) : (
          <p role="status">Loading…</p>
        )}
        {back}
      </div>
    );
  }
  return (
    <div className="onboarding documents opportunities">
      <div className="page-heading">
        {back}
        <h1>{found.name}</h1>
        <p>Stage: {STAGE_LABELS[found.stage]}</p>
        <button
          type="button"
          className="primary-button"
          onClick={() => setDeciding(true)}
        >
          Change stage
        </button>
      </div>
      {failed && <p role="alert">{failed}</p>}
      <div role="tablist" aria-label="Opportunity" className="filter-row">
        {(Object.keys(TABS) as Tab[]).map((name) => (
          <button
            key={name}
            id={`tab-${name}`}
            type="button"
            role="tab"
            className="secondary-button"
            aria-selected={tab === name}
            aria-controls={`panel-${name}`}
            tabIndex={tab === name ? 0 : -1}
            onClick={() => {
              setTab(name);
              setMessage("");
            }}
            onKeyDown={(event) => arrows(event.key)}
          >
            {TABS[name]}
          </button>
        ))}
      </div>
      <p className="form-message" role="status">
        {message}
      </p>
      {/* Panels stay mounted, so typed text survives a tab change. */}
      {(Object.keys(TABS) as Tab[]).map((name) => (
        <div
          key={name}
          id={`panel-${name}`}
          role="tabpanel"
          aria-labelledby={`tab-${name}`}
          hidden={tab !== name}
        >
          {name === "record" ? (
            <RecordPanel projectId={projectId} found={found} reload={load} />
          ) : name === "score" ? (
            <ScorePanel projectId={projectId} found={found} act={act} />
          ) : name === "experiments" ? (
            <ExperimentsPanel projectId={projectId} found={found} act={act} />
          ) : name === "evidence" ? (
            <EvidencePanel projectId={projectId} found={found} act={act} />
          ) : (
            <HistoryPanel projectId={projectId} found={found} />
          )}
        </div>
      ))}
      {deciding && (
        <DecisionDialog
          projectId={projectId}
          id={id}
          onClose={() => setDeciding(false)}
          onDone={() => {
            setDeciding(false);
            setMessage("Decision recorded.");
            void load();
          }}
        />
      )}
    </div>
  );
}
