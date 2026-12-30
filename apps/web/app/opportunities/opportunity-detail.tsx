"use client";

import { useCallback, useEffect, useState } from "react";
import {
  errorText,
  FIELD_LABELS,
  opportunityRequest,
  STAGE_LABELS,
  type ApiError,
  type OpportunityDetail,
} from "../../src/opportunities/client";
import { Tabs } from "../tabs";
import { DecisionDialog } from "./decision-dialog";
import { EvidencePanel } from "./evidence-panel";
import { ExperimentsPanel } from "./experiments-panel";
import { HistoryPanel } from "./history-panel";
import { ModelOriginNote } from "./model-origin";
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
  const converted = found.ventureId !== null;
  return (
    <div className="onboarding documents opportunities">
      <div className="page-heading">
        {back}
        <h1>{found.name}</h1>
        <p>Stage: {STAGE_LABELS[found.stage]}</p>
        <ModelOriginNote
          origin={found.modelOrigin}
          query={`?project=${projectId}`}
        />
        {converted ? (
          <p>
            This opportunity became a venture and no longer changes.{" "}
            <a
              className="provider-link"
              href={`/ventures/${found.ventureId}?project=${projectId}`}
            >
              Open the venture
            </a>
          </p>
        ) : (
          <button
            type="button"
            className="primary-button"
            onClick={() => setDeciding(true)}
          >
            Change stage
          </button>
        )}
      </div>
      {failed && <p role="alert">{failed}</p>}
      <Tabs
        label="Opportunity"
        names={TABS}
        selected={tab}
        onSelect={(name) => {
          setTab(name);
          setMessage("");
        }}
        message={message}
        frozen={converted}
        panel={(name) =>
          name === "record" ? (
            <RecordPanel
              labels={FIELD_LABELS}
              found={found}
              path={`/api/opportunities/${found.id}?project=${projectId}`}
              reload={load}
            />
          ) : name === "score" ? (
            <ScorePanel projectId={projectId} found={found} act={act} />
          ) : name === "experiments" ? (
            <ExperimentsPanel projectId={projectId} found={found} act={act} />
          ) : name === "evidence" ? (
            <EvidencePanel projectId={projectId} found={found} act={act} />
          ) : (
            <HistoryPanel projectId={projectId} found={found} />
          )
        }
      />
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
