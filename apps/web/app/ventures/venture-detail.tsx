"use client";

import { useCallback, useEffect, useState } from "react";
import {
  dateTime,
  errorText,
  opportunityRequest,
} from "../../src/opportunities/client";
import {
  projectQuery,
  VENTURE_LABELS,
  type VentureDetail,
} from "../../src/ventures/client";
import type { Act } from "../opportunities/opportunity-detail";
import { ModelOriginNote } from "../opportunities/model-origin";
import { FieldList, RecordPanel } from "../opportunities/record-panel";
import { Tabs } from "../tabs";
import { DecisionsPanel } from "./decisions-panel";
import { MetricsPanel } from "./metrics-panel";
import { OriginPanel } from "./origin-panel";
import { PlanPanel } from "./plan-panel";

const TABS = {
  record: "Record",
  plan: "Tasks and milestones",
  decisions: "Decisions",
  metrics: "Metrics",
  origin: "Origin",
  history: "History",
};
type Tab = keyof typeof TABS;

export function VentureDetailView({
  projectId,
  id,
}: {
  projectId: string | undefined;
  id: string;
}) {
  const [found, setFound] = useState<VentureDetail | null>(null);
  const [failed, setFailed] = useState("");
  const [tab, setTab] = useState<Tab>("record");
  const [message, setMessage] = useState("");
  const query = projectQuery(projectId);
  const path = `/api/ventures/${encodeURIComponent(id)}`;

  const load = useCallback(async () => {
    const result = await opportunityRequest<VentureDetail>(
      "GET",
      `${path}${query}`,
    );
    if (result.ok) {
      setFound(result.data);
      setFailed("");
    } else setFailed(errorText(result.error.code));
  }, [path, query]);
  useEffect(() => {
    void load();
  }, [load]);

  const act: Act = async (input) => {
    setMessage("");
    const result = await opportunityRequest(
      "POST",
      `${path}/actions${query}`,
      input,
    );
    if (result.ok || result.error.code !== "invalid_input") await load();
    setMessage(result.ok ? "Saved." : errorText(result.error.code));
    return result.ok ? null : result.error;
  };

  const back = (
    <a className="provider-link" href={`/ventures${query}`}>
      Ventures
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
        <h1>{found.fields.name}</h1>
        <p>Venture since {dateTime(found.createdAt)}</p>
        <ModelOriginNote origin={found.modelOrigin} query={query} />
      </div>
      {failed && <p role="alert">{failed}</p>}
      <Tabs
        label="Venture"
        names={TABS}
        selected={tab}
        onSelect={(name) => {
          setTab(name);
          setMessage("");
        }}
        message={message}
        panel={(name) =>
          name === "record" ? (
            <RecordPanel
              labels={VENTURE_LABELS}
              found={found}
              path={`${path}${query}`}
              reload={load}
            />
          ) : name === "plan" ? (
            <PlanPanel found={found} act={act} />
          ) : name === "decisions" ? (
            <DecisionsPanel found={found} act={act} />
          ) : name === "metrics" ? (
            <MetricsPanel
              found={found}
              act={act}
              path={path}
              query={query}
              onImported={async (added) => {
                await load();
                setMessage(`Values imported: ${added}.`);
              }}
            />
          ) : name === "origin" ? (
            <OriginPanel opportunityId={found.opportunityId} query={query} />
          ) : (
            <section className="panel detail-panel" aria-label="History">
              <ol className="document-list">
                {found.revisions.map((revision) => (
                  <li key={revision.seq}>
                    <time dateTime={revision.createdAt}>
                      {dateTime(revision.createdAt)}
                    </time>
                    <details>
                      <summary>Record revision {revision.seq}</summary>
                      <FieldList
                        labels={VENTURE_LABELS}
                        fields={revision.fields}
                      />
                    </details>
                  </li>
                ))}
              </ol>
            </section>
          )
        }
      />
    </div>
  );
}
