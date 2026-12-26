"use client";

import { useCallback, useEffect, useState } from "react";
import { documentRequest } from "../../src/documents/client";
import {
  DIMENSION_LABELS,
  label,
  signalErrorText,
  type Claim,
  type Detail,
} from "../../src/signals/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import { ClaimForm, RefusedEntry, useEntry } from "./claim-form";
import { InsightItem } from "./insight-item";
import { LinkedOpportunities, useLinks } from "./linked-opportunities";

const VERDICTS = [
  "actionable",
  "worth_investigating",
  "already_known",
  "promotional",
  "insufficient_evidence",
];

function ClaimText({ version }: { version: Claim["versions"][number] }) {
  return (
    <>
      <p className="signal-text">{version.statement}</p>
      <p>
        {label(version.kind)} · {label(version.status)}
        {version.excerptStart !== null &&
          ` · characters ${version.excerptStart}–${version.excerptEnd}`}
      </p>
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
      {version.reason && <p>Corrected because: {version.reason}</p>}
    </>
  );
}

function AssessmentForm({
  weights,
  current,
  busy,
  onSave,
}: {
  /** The newest version shown, or 0. */
  current: number;
  weights: Detail["weights"];
  busy: boolean;
  onSave: (input: unknown) => Promise<string | null>;
}) {
  const [verdict, setVerdict] = useState("");
  const [summary, setSummary] = useState("");
  const [limitations, setLimitations] = useState("");
  const [scores, setScores] = useState<
    Record<string, { score: string; reason: string }>
  >({});
  /**
   * The version this was started from; null until something is entered. It
   * stays when the page refreshes: after a lost answer the same request must be
   * sent again. Only a stale answer moves it to the version then shown.
   */
  const [started, setStarted] = useState<number | null>(null);
  const [stale, setStale] = useState(false);
  useUnsavedWarning(
    Boolean(verdict || summary || limitations) ||
      Object.values(scores).some((entry) => entry.score || entry.reason),
  );
  return (
    <form
      className="signal-form"
      onChange={() => setStarted((kept) => kept ?? current)}
      onSubmit={(event) => {
        event.preventDefault();
        const expectedVersion = started ?? current;
        setStarted(expectedVersion);
        void onSave({
          expectedVersion,
          verdict,
          summary,
          limitations,
          scores: Object.fromEntries(
            Object.entries(scores)
              .filter(([, entry]) => entry.score !== "")
              .map(([key, entry]) => [
                key,
                { score: Number(entry.score), reason: entry.reason },
              ]),
          ),
        }).then((error) => {
          setStale(error === "stale");
          if (!error || error === "stale") setStarted(null);
          if (error) return;
          setVerdict("");
          setSummary("");
          setLimitations("");
          setScores({});
        });
      }}
    >
      <label>
        Verdict
        <select
          required
          value={verdict}
          onChange={(event) => setVerdict(event.target.value)}
        >
          <option value="">Choose…</option>
          {VERDICTS.map((entry) => (
            <option key={entry} value={entry}>
              {label(entry)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Summary
        <textarea
          rows={3}
          required
          maxLength={4000}
          value={summary}
          onChange={(event) => setSummary(event.target.value)}
        />
      </label>
      <label>
        Limitations (optional)
        <textarea
          rows={2}
          maxLength={4000}
          value={limitations}
          onChange={(event) => setLimitations(event.target.value)}
        />
      </label>
      {Object.entries(DIMENSION_LABELS).map(([key, name]) => {
        const entry = scores[key] ?? { score: "", reason: "" };
        const change = (next: Partial<typeof entry>) =>
          setScores((all) => ({ ...all, [key]: { ...entry, ...next } }));
        return (
          <fieldset key={key}>
            <legend>
              {name} ({weights[key as keyof typeof weights]}%)
            </legend>
            <label>
              {name} score
              <select
                value={entry.score}
                onChange={(event) => change({ score: event.target.value })}
              >
                <option value="">Unknown</option>
                {Array.from({ length: 11 }, (_, value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            {entry.score !== "" && (
              <label>
                {name} reason
                <input
                  required
                  maxLength={1000}
                  value={entry.reason}
                  onChange={(event) => change({ reason: event.target.value })}
                />
              </label>
            )}
          </fieldset>
        );
      })}
      {stale && !busy && (
        <p role="alert">
          A newer assessment was saved after you started this one. It is shown
          above; your entries are kept here.
        </p>
      )}
      <button type="submit" className="primary-button" disabled={busy}>
        {stale ? "Save as a new version" : "Save assessment"}
      </button>
    </form>
  );
}

function InsightForm({
  claims,
  busy,
  onSave,
}: {
  claims: Claim[];
  busy: boolean;
  onSave: (input: unknown) => Promise<string | null>;
}) {
  const [statement, setStatement] = useState("");
  const [implications, setImplications] = useState("");
  const [tags, setTags] = useState("");
  const [claimIds, setClaimIds] = useState<string[]>([]);
  const entry = useEntry();
  useUnsavedWarning(
    Boolean(statement || implications || tags) || claimIds.length > 0,
  );
  function clear() {
    setStatement("");
    setImplications("");
    setTags("");
    setClaimIds([]);
  }
  return (
    <form
      className="signal-form"
      onSubmit={(event) => {
        event.preventDefault();
        void entry
          .send((id) =>
            onSave({
              id,
              statement,
              implications,
              tags: tags
                .split(",")
                .map((tag) => tag.trim())
                .filter(Boolean),
              claimIds,
            }),
          )
          .then((saved) => {
            if (saved) clear();
          });
      }}
    >
      <label>
        Insight
        <textarea
          rows={2}
          required
          maxLength={2000}
          value={statement}
          onChange={(event) => setStatement(event.target.value)}
        />
      </label>
      <label>
        What it implies
        <textarea
          rows={2}
          required
          maxLength={4000}
          value={implications}
          onChange={(event) => setImplications(event.target.value)}
        />
      </label>
      <label>
        Tags, separated by commas (up to 10)
        <input value={tags} onChange={(event) => setTags(event.target.value)} />
      </label>
      {claims.length > 0 && (
        <fieldset>
          <legend>Claims it rests on</legend>
          {claims.map((claim) => (
            <label key={claim.id} className="signal-check">
              <input
                type="checkbox"
                checked={claimIds.includes(claim.id)}
                onChange={(event) =>
                  setClaimIds((all) =>
                    event.target.checked
                      ? [...all, claim.id]
                      : all.filter((id) => id !== claim.id),
                  )
                }
              />{" "}
              {claim.versions[0]!.statement}
            </label>
          ))}
        </fieldset>
      )}
      <button type="submit" className="primary-button" disabled={busy}>
        Save insight
      </button>
      {entry.refused && (
        <RefusedEntry
          onClear={() => {
            clear();
            entry.clear();
          }}
        />
      )}
    </form>
  );
}

export function SignalDetailView({
  signalId,
  projectId = "",
  duplicate,
}: {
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
        <pre className="search-passage" tabIndex={0} aria-label="Original text">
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

      <section className="panel detail-panel" aria-labelledby="claims-heading">
        <h2 id="claims-heading">Claims</h2>
        {claims.length === 0 && <p>No claims yet.</p>}
        <ul className="document-list">
          {claims.map((claim) => (
            <li key={claim.id}>
              <ClaimText version={claim.versions[0]!} />
              {claim.versions.length > 1 && (
                <details>
                  <summary>Earlier versions</summary>
                  {claim.versions.slice(1).map((version) => (
                    <div key={version.version}>
                      <h3>Version {version.version}</h3>
                      <ClaimText version={version} />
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
