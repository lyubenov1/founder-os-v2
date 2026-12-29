"use client";

import { useCallback, useEffect, useState } from "react";
import { documentRequest } from "../../src/documents/client";
import {
  DIMENSION_LABELS,
  label,
  signalErrorText,
  modelText,
  type Claim,
  type Detail,
} from "../../src/signals/client";
import type { ChatProviderOption } from "../../src/chat/provider-options";
import { AnalysisPanel } from "./analysis-panel";
import { AssessmentForm } from "./assessment-form";
import { ClaimForm } from "./claim-form";
import { InsightForm } from "./insight-form";
import { InsightItem } from "./insight-item";
import { LinkedOpportunities, useLinks } from "./linked-opportunities";

function ClaimText({
  claimId,
  projectId,
  version,
}: {
  claimId: string;
  projectId: string;
  version: Claim["versions"][number];
}) {
  return (
    <>
      <p className="signal-text">{version.statement}</p>
      <p>
        {label(version.kind)} · {label(version.status)}
        {version.excerptStart !== null &&
          ` · characters ${version.excerptStart}–${version.excerptEnd}`}
      </p>
      {modelText(version) && <p>{modelText(version)}</p>}
      {version.excerpt && (
        <blockquote className="signal-text">{version.excerpt}</blockquote>
      )}
      {version.evidence.length > 0 && (
        <ul>
          {version.evidence.map((entry, index) => (
            <li key={index} className="signal-text">
              {entry.stance && `${entry.stance}: `}
              {entry.note}{" "}
              {entry.url && (
                <a
                  className="provider-link"
                  href={entry.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {entry.url}
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      {version.reason && (
        <p>
          Corrected because: {version.reason}{" "}
          <a
            className="provider-link"
            href={`/memory?project=${projectId}&record=claim&id=${claimId}&seq=${version.version}`}
            aria-label={`Propose as knowledge: version ${version.version} of ${version.statement}`}
          >
            Propose as knowledge
          </a>
        </p>
      )}
    </>
  );
}

export function SignalDetailView({
  signalId,
  projectId = "",
  duplicate,
  providers,
}: {
  providers: ChatProviderOption[];
  signalId: string;
  projectId?: string;
  duplicate: boolean;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [message, setMessage] = useState(
    duplicate
      ? "This text was already captured. This is the existing signal; nothing new was stored."
      : "",
  );
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const [correcting, setCorrecting] = useState<string | null>(null);

  const linked = useLinks(detail?.projectId ?? "");

  const base = `/api/signals/${encodeURIComponent(signalId)}`;
  const query = projectId ? `?project=${projectId}` : "";

  const load = useCallback(async () => {
    const result = await documentRequest<Detail>("GET", `${base}${query}`);
    if (result.ok) {
      setDetail(result.data);
      setFailed("");
    } else setFailed(signalErrorText(result.error.code));
  }, [base, query]);

  useEffect(() => {
    // Loading sets state only after the request answers.
    void Promise.resolve().then(load);
  }, [load]);

  /** Sends one change. Answers the error code, or null when it was saved. */
  async function send(path: string, body: unknown, note: string) {
    setBusy(true);
    setMessage("");
    const result = await documentRequest(
      "POST",
      `${base}${path}${query}`,
      body,
    );
    const error = result.ok ? null : result.error.code;
    // A refused entry also needs what was saved instead on the page.
    if (!error || error === "stale" || error === "conflict") await load();
    setMessage(
      !error
        ? note
        : error === "stale" && path === "/assessments"
          ? "A newer assessment was saved since you loaded this page. Nothing was saved."
          : signalErrorText(error),
    );
    setBusy(false);
    return error;
  }

  const back = `/signals${query}`;
  if (!detail) {
    return (
      <div className="onboarding documents signals">
        <h1>Signal</h1>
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
        <a className="provider-link" href={back}>
          All signals
        </a>
      </div>
    );
  }
  const { signal, claims, assessments, insights } = detail;
  const exportUrl = `${base}/export?project=${detail.projectId}&format=`;

  return (
    <div className="onboarding documents signals">
      <div className="page-heading">
        <h1 className="signal-text">{signal.title || "Untitled signal"}</h1>
        <p>
          <a className="provider-link" href={back}>
            All signals
          </a>
        </p>
      </div>

      <p className="form-message" role="status">
        {message}
      </p>
      {failed && <p role="alert">{failed}</p>}

      <div className="signal-compare">
        <section
          className="panel detail-panel"
          aria-labelledby="original-heading"
        >
          <h2 id="original-heading">Original</h2>
          <p>
            <span className="status-badge">{label(signal.state)}</span> Captured{" "}
            <time dateTime={signal.createdAt}>
              {new Date(signal.createdAt).toLocaleDateString()}
            </time>
            {signal.author && ` · ${signal.author}`}
            {signal.publishedOn && ` · published ${signal.publishedOn}`}
          </p>
          {signal.sourceUrl && (
            <p className="signal-text">
              Source (not fetched):{" "}
              <a
                className="provider-link"
                href={signal.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {signal.sourceUrl}
              </a>
            </p>
          )}
          {signal.question && (
            <p className="signal-text">Your question: {signal.question}</p>
          )}
          <pre
            className="search-passage"
            tabIndex={0}
            aria-label="Original text"
          >
            {signal.content}
          </pre>
          <p className="signal-text">
            SHA-256 <code>{signal.sha256}</code>
          </p>
          <div className="onboarding-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => {
                const archived = signal.state !== "archived";
                void send(
                  "/archive",
                  { archived },
                  archived ? "Archived. Nothing was deleted." : "Restored.",
                );
              }}
            >
              {signal.state === "archived" ? "Restore" : "Archive"}
            </button>
            <a className="provider-link" href={`${exportUrl}md`} download>
              Export Markdown
            </a>
            <a className="provider-link" href={`${exportUrl}json`} download>
              Export JSON
            </a>
          </div>
          <LinkedOpportunities
            {...linked}
            projectId={detail.projectId}
            signalId={signal.id}
            insightId={null}
            proposed={{
              name: signal.title || signal.content.split("\n")[0]!,
              problem: signal.question || signal.content,
            }}
          />
        </section>
        <AnalysisPanel
          base={base}
          detail={detail}
          providers={providers}
          busy={busy}
          send={send}
        />
      </div>

      <section className="panel detail-panel" aria-labelledby="claims-heading">
        <h2 id="claims-heading">Claims</h2>
        {claims.length === 0 && <p>No claims yet.</p>}
        <ul className="document-list">
          {claims.map((claim) => (
            <li key={claim.id}>
              <ClaimText
                claimId={claim.id}
                projectId={detail.projectId}
                version={claim.versions[0]!}
              />
              {claim.versions.length > 1 && (
                <details>
                  <summary>Earlier versions</summary>
                  {claim.versions.slice(1).map((version) => (
                    <div key={version.version}>
                      <h3>Version {version.version}</h3>
                      <ClaimText
                        claimId={claim.id}
                        projectId={detail.projectId}
                        version={version}
                      />
                    </div>
                  ))}
                </details>
              )}
              <button
                type="button"
                className="secondary-button"
                aria-expanded={correcting === claim.id}
                onClick={() =>
                  setCorrecting(correcting === claim.id ? null : claim.id)
                }
              >
                {correcting === claim.id ? "Cancel correction" : "Correct"}
              </button>
              {correcting === claim.id && (
                <ClaimForm
                  claim={claim}
                  busy={busy}
                  onSave={async (input) => {
                    const error = await send(
                      `/claims/${claim.id}`,
                      input,
                      "Correction saved. The earlier version is kept.",
                    );
                    if (!error) setCorrecting(null);
                    return error;
                  }}
                />
              )}
            </li>
          ))}
        </ul>
        <h3>New claim</h3>
        <ClaimForm
          busy={busy}
          onSave={(input) => send("/claims", input, "Claim added.")}
        />
      </section>

      <section
        className="panel detail-panel"
        aria-labelledby="assessment-heading"
      >
        <h2 id="assessment-heading">Assessment</h2>
        <p>
          The score is your judgment of this signal, not a probability of
          success.
        </p>
        {assessments.length === 0 && <p>Not assessed yet.</p>}
        {assessments.map((assessment, index) => (
          <details key={assessment.version} open={index === 0}>
            <summary>
              Version {assessment.version}: {label(assessment.verdict)}
              {index === 0 && " (current)"}
            </summary>
            <p>
              {assessment.mean === null
                ? "Not scored."
                : `Weighted score ${assessment.mean} of 10, over ${assessment.coverage}% of the weight.`}
            </p>
            {modelText(assessment) && <p>{modelText(assessment)}</p>}
            <p className="signal-text">{assessment.summary}</p>
            {assessment.limitations && (
              <p className="signal-text">
                Limitations: {assessment.limitations}
              </p>
            )}
            <ul>
              {Object.entries(DIMENSION_LABELS).map(([key, name]) => {
                const entry =
                  assessment.scores[key as keyof typeof DIMENSION_LABELS];
                return (
                  <li key={key} className="signal-text">
                    {name} ({assessment.weights[key]}%):{" "}
                    {entry ? `${entry.score}. ${entry.reason}` : "unknown"}
                  </li>
                );
              })}
            </ul>
          </details>
        ))}
        <h3>{assessments.length ? "New version" : "Assess"}</h3>
        <AssessmentForm
          weights={detail.weights}
          current={assessments[0]?.version ?? 0}
          busy={busy}
          onSave={(input) => send("/assessments", input, "Assessment saved.")}
        />
      </section>

      <section
        className="panel detail-panel"
        aria-labelledby="insights-heading"
      >
        <h2 id="insights-heading">Insights</h2>
        {insights.length === 0 && <p>No insights saved yet.</p>}
        <ul className="document-list">
          {insights.map((insight) => (
            <li key={insight.id}>
              <InsightItem
                insight={insight}
                projectId={detail.projectId}
                linked={linked}
              />
            </li>
          ))}
        </ul>
        <h3>New insight</h3>
        <InsightForm
          claims={claims}
          busy={busy}
          onSave={(input) => send("/insights", input, "Insight saved.")}
        />
      </section>
    </div>
  );
}
