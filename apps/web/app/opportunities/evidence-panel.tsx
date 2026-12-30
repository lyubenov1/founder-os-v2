"use client";

import { useCallback, useEffect, useState } from "react";
import {
  dateTime,
  errorText,
  opportunityRequest,
  ROLE_LABELS,
  type LinkOverview,
  type OpportunityDetail,
} from "../../src/opportunities/client";
import { insightLabels, label, supportLabels } from "../../src/signals/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import type { Act } from "./opportunity-detail";

export const linkName = (link: OpportunityDetail["links"][number]) =>
  link.statement === null
    ? `Signal: ${link.signalTitle || "Untitled signal"}`
    : `Insight: ${link.statement}`;

export function EvidencePanel({
  projectId,
  found,
  act,
}: {
  projectId: string;
  found: OpportunityDetail;
  act: Act;
}) {
  const [available, setAvailable] = useState<LinkOverview | null>(null);
  const [target, setTarget] = useState("");
  const [role, setRole] = useState("supports");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  /** Why the last link was refused, shown at the form. */
  const [problem, setProblem] = useState("");
  useUnsavedWarning(note !== "");
  const load = useCallback(async () => {
    setFailed(false);
    const result = await opportunityRequest<LinkOverview>(
      "GET",
      `/api/opportunities/links?project=${projectId}`,
    );
    if (result.ok) setAvailable(result.data);
    else setFailed(true);
  }, [projectId]);
  useEffect(() => {
    void load();
  }, [load]);

  const active = found.links.filter((link) => link.removedAt === null);
  const targets = available && [
    ...available.signals.map((s) => ({
      value: `${s.id}:`,
      name: `Signal: ${s.title || "Untitled signal"}`,
    })),
    ...available.insights.map((i) => ({
      value: `${i.signalId}:${i.id}`,
      name: `Insight: ${i.statement}`,
    })),
  ];

  async function add() {
    const [signalId, insightId] = target.split(":");
    setBusy(true);
    const error = await act({
      action: "link",
      signalId,
      insightId: insightId || null,
      role,
      note,
    });
    if (!error) {
      setTarget("");
      setNote("");
    }
    setProblem(error ? errorText(error.code) : "");
    setBusy(false);
  }

  return (
    <section className="panel detail-panel" aria-label="Evidence">
      <h2>Linked signals and insights</h2>
      {active.length === 0 && <p>Nothing is linked yet.</p>}
      <ul className="document-list">
        {active.map((link) => (
          <li key={link.id} className="experiment">
            <a
              className="provider-link"
              href={`/signals/${link.signalId}?project=${projectId}`}
            >
              {linkName(link)}
            </a>
            <p>
              {ROLE_LABELS[link.role]}. Verdict:{" "}
              {link.verdict ? label(link.verdict) : "not assessed"}. Claim
              support:{" "}
              <span className="status-badge">
                {supportLabels[link.support]}
              </span>
            </p>
            {insightLabels(link.labels) && <p>{insightLabels(link.labels)}</p>}
            {link.note && <p>Note: {link.note}</p>}
            {link.changes.length > 0 && (
              <p>Changed since it was linked: {link.changes.join(", ")}.</p>
            )}
            <p>Linked {dateTime(link.createdAt)}</p>
            <button
              type="button"
              className="secondary-button"
              aria-label={`Remove link to ${linkName(link)}`}
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void act({ action: "unlink", linkId: link.id }).finally(() =>
                  setBusy(false),
                );
              }}
            >
              Remove link
            </button>
          </li>
        ))}
      </ul>
      <h3>Add a link</h3>
      {failed ? (
        <p role="alert">
          Signals and insights could not be loaded.{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => void load()}
          >
            Retry
          </button>
        </p>
      ) : !targets ? (
        <p>Loading…</p>
      ) : targets.length === 0 ? (
        <p>
          This project has no signals yet.{" "}
          <a className="provider-link" href={`/signals?project=${projectId}`}>
            Capture one
          </a>
          .
        </p>
      ) : (
        <form
          className="opportunity-form"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <label>
            Signal or insight
            <select
              required
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value="">Choose…</option>
              {targets.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Role
            <select
              value={role}
              onChange={(event) => setRole(event.target.value)}
            >
              {Object.entries(ROLE_LABELS).map(([key, name]) => (
                <option key={key} value={key}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Note (optional)
            <input
              value={note}
              maxLength={1000}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <div className="onboarding-actions">
            <button type="submit" className="secondary-button" disabled={busy}>
              Link
            </button>
          </div>
          <p className="form-message" role="alert">
            {problem}
          </p>
        </form>
      )}
    </section>
  );
}
