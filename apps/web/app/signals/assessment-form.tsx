"use client";

import { useState } from "react";
import { DIMENSION_LABELS, label, type Detail } from "../../src/signals/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";

const VERDICTS = [
  "actionable",
  "worth_investigating",
  "already_known",
  "promotional",
  "insufficient_evidence",
];

/** What an assessment is written from: a draft of the reply of a run. */
export type AssessmentStart = {
  sourceRunId: string;
  verdict: string;
  summary: string;
  scores: Record<string, { score: string; reason: string }>;
};

export function AssessmentForm({
  weights,
  current,
  start,
  busy,
  onSave,
}: {
  start?: AssessmentStart;
  /** The newest version shown, or 0. */
  current: number;
  weights: Detail["weights"];
  busy: boolean;
  onSave: (input: unknown) => Promise<string | null>;
}) {
  const [verdict, setVerdict] = useState(start?.verdict ?? "");
  const [summary, setSummary] = useState(start?.summary ?? "");
  const [limitations, setLimitations] = useState("");
  const [scores, setScores] = useState<
    Record<string, { score: string; reason: string }>
  >(start?.scores ?? {});
  /**
   * The version this was started from; null until something is entered. It
   * stays when the page refreshes: after a lost answer the same request must be
   * sent again. Only a stale answer moves it to the version then shown.
   */
  const [started, setStarted] = useState<number | null>(null);
  const [stale, setStale] = useState(false);
  useUnsavedWarning(
    start
      ? started !== null
      : Boolean(verdict || summary || limitations) ||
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
          ...(start && { sourceRunId: start.sourceRunId }),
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
