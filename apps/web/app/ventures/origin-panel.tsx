"use client";

import { useCallback, useEffect, useState } from "react";
import {
  dateTime,
  errorText,
  opportunityRequest,
  OUTCOME_LABELS,
  STAGE_LABELS,
  TYPE_LABELS,
  type OpportunityDetail,
} from "../../src/opportunities/client";
import { ExperimentSummary } from "../opportunities/experiments-panel";

/** The opportunity the venture came from, read from its own record. */
export function OriginPanel({
  opportunityId,
  query,
}: {
  opportunityId: string;
  query: string;
}) {
  const [found, setFound] = useState<OpportunityDetail | null>(null);
  const [failed, setFailed] = useState("");
  const load = useCallback(async () => {
    setFailed("");
    const result = await opportunityRequest<OpportunityDetail>(
      "GET",
      `/api/opportunities/${opportunityId}${query}`,
    );
    if (result.ok) setFound(result.data);
    else setFailed(errorText(result.error.code));
  }, [opportunityId, query]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="panel detail-panel" aria-label="Origin">
      {failed ? (
        <p role="alert">
          {failed}{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => void load()}
          >
            Retry
          </button>
        </p>
      ) : !found ? (
        <p>Loading…</p>
      ) : (
        <>
          <p>
            From the opportunity{" "}
            <a
              className="provider-link"
              href={`/opportunities/${opportunityId}${query}`}
            >
              {found.name}
            </a>
            , with its record, evidence, scores and history.
          </p>
          <h2>Decisions</h2>
          <ol className="document-list">
            {found.decisions.map((item) => (
              <li key={item.seq}>
                <time dateTime={item.createdAt}>
                  {dateTime(item.createdAt)}
                </time>
                <p>
                  {STAGE_LABELS[item.from]} to {STAGE_LABELS[item.to]}
                </p>
                <p className="signal-text">Rationale: {item.rationale}</p>
              </li>
            ))}
          </ol>
          <h2>Experiments</h2>
          {found.experiments.map((item) => (
            <details key={item.id}>
              <summary>
                {TYPE_LABELS[item.type]}:{" "}
                {
                  found.hypotheses.find((h) => h.id === item.hypothesisId)
                    ?.statement
                }{" "}
                ({item.state}
                {item.outcome && `, ${OUTCOME_LABELS[item.outcome]}`})
              </summary>
              <ExperimentSummary experiment={item} />
            </details>
          ))}
        </>
      )}
    </section>
  );
}
