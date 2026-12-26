"use client";

import { useRef, useState } from "react";
import {
  documentAt,
  documentRequest,
  type DocumentDetail,
} from "../../src/documents/client";
import {
  dateTime,
  DIMENSION_LABELS,
  errorText,
  UNKNOWN,
  type Dimension,
  type OpportunityDetail,
} from "../../src/opportunities/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import { MarkdownPreview } from "../documents/markdown-preview";
import type { Act } from "./opportunity-detail";

const DIMENSIONS = Object.keys(DIMENSION_LABELS) as Dimension[];

export function ScoreView({
  score,
}: {
  score: OpportunityDetail["scores"][number];
}) {
  return (
    <>
      <p>
        {score.mean === null
          ? "No dimension is scored."
          : `Weighted mean ${score.mean.toFixed(1)} of 10 over ${score.scoredWeight}% of the weight.`}{" "}
        This is a judgment, not a probability.
      </p>
      {score.unknown.length > 0 && (
        <p>
          Unknown: {score.unknown.map((d) => DIMENSION_LABELS[d]).join(", ")}
        </p>
      )}
      <ul>
        {DIMENSIONS.map((d) => (
          <li key={d}>
            {DIMENSION_LABELS[d]} ({score.weights[d]}%):{" "}
            {score.dimensions[d].score ?? UNKNOWN}
            {score.dimensions[d].reason && `. ${score.dimensions[d].reason}`}
          </li>
        ))}
      </ul>
    </>
  );
}

const STRATEGY = "brain/strategy.md";

/**
 * The project's strategy, read when opened, for the owner to score against.
 * Nothing records that it was read.
 */
function StrategyView({ projectId }: { projectId: string }) {
  const [shown, setShown] = useState<
    | { state: "loading" }
    | { state: "missing" }
    | { state: "failed" }
    | { state: "found"; id: string; content: string }
    | null
  >(null);
  /** Only the latest read may show its answer. */
  const latest = useRef(0);

  async function load() {
    const ticket = ++latest.current;
    setShown({ state: "loading" });
    const found = await documentAt(projectId, STRATEGY);
    if (ticket !== latest.current) return;
    if (!found.ok) return setShown({ state: "failed" });
    if (!found.data) return setShown({ state: "missing" });
    const id = found.data.id;
    const read = await documentRequest<DocumentDetail>(
      "GET",
      `/api/documents/${id}?project=${projectId}`,
    );
    if (ticket !== latest.current) return;
    if (!read.ok)
      return setShown({
        state: read.error.code === "not_found" ? "missing" : "failed",
      });
    setShown(
      read.data.content === null
        ? { state: "missing" }
        : { state: "found", id, content: read.data.content },
    );
  }

  const documents = `/documents?project=${projectId}`;
  return (
    <details
      onToggle={(event) => {
        if (event.currentTarget.open && shown?.state !== "found") void load();
      }}
    >
      <summary>Project strategy</summary>
      {!shown || shown.state === "loading" ? (
        <p role="status">Loading the strategy…</p>
      ) : shown.state === "failed" ? (
        <p role="alert">
          The strategy could not be read. Close and open this to try again.
        </p>
      ) : shown.state === "missing" ? (
        <p>
          This project has no {STRATEGY}.{" "}
          <a className="provider-link" href={documents}>
            Create it in Documents
          </a>
        </p>
      ) : (
        <>
          <p>
            Read only.{" "}
            <a
              className="provider-link"
              href={`${documents}&document=${shown.id}`}
            >
              Edit the strategy
            </a>
          </p>
          <MarkdownPreview label="Project strategy" text={shown.content} />
        </>
      )}
    </details>
  );
}

export function ScorePanel({
  projectId,
  found,
  act,
}: {
  projectId: string;
  found: OpportunityDetail;
  act: Act;
}) {
  const latest = found.scores.at(-1);
  const version = latest?.version ?? 0;
  const weights = found.weights.version;
  /** Typed entries and the versions they started from; null until edited. */
  const [draft, setDraft] = useState<{
    base: number;
    weights: number;
    entries: Record<Dimension, { score: string; reason: string }>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  /** Why the last save was refused, shown at the form. */
  const [problem, setProblem] = useState("");
  useUnsavedWarning(draft !== null);
  const entries =
    draft?.entries ??
    (Object.fromEntries(
      DIMENSIONS.map((d) => [
        d,
        {
          score: String(latest?.dimensions[d].score ?? ""),
          reason: latest?.dimensions[d].reason ?? "",
        },
      ]),
    ) as Record<Dimension, { score: string; reason: string }>);
  const behind = draft !== null && draft.base !== version;
  const reweighted = draft !== null && draft.weights !== weights;
  const setEntries = (next: typeof entries) =>
    setDraft({
      base: draft?.base ?? version,
      weights: draft?.weights ?? weights,
      entries: next,
    });

  async function save() {
    setBusy(true);
    const error = await act({
      action: "score",
      // The versions shown now: the button and a note name any newer one.
      expectedVersion: version,
      expectedWeights: weights,
      dimensions: Object.fromEntries(
        DIMENSIONS.map((d) => [
          d,
          {
            score: entries[d].score === "" ? null : Number(entries[d].score),
            reason: entries[d].reason,
          },
        ]),
      ),
    });
    if (!error) setDraft(null);
    setProblem(error ? errorText(error.code) : "");
    setBusy(false);
  }

  return (
    <section className="panel detail-panel" aria-label="Score">
      <h2>Current score</h2>
      {latest ? (
        <>
          <p>
            Version {latest.version}, {dateTime(latest.createdAt)}, weights
            version {latest.weightsVersion}
          </p>
          <ScoreView score={latest} />
        </>
      ) : (
        <p>Not scored.</p>
      )}
      <h2>New score version</h2>
      <p>
        Uses weights version {found.weights.version}. A known score needs a
        reason.
      </p>
      <StrategyView projectId={projectId} />
      <form
        className="opportunity-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {DIMENSIONS.map((d) => (
          <fieldset key={d}>
            <legend>
              {DIMENSION_LABELS[d]} ({found.weights.weights[d]}%)
            </legend>
            <label>
              Score
              <select
                value={entries[d].score}
                onChange={(event) =>
                  setEntries({
                    ...entries,
                    [d]: { ...entries[d], score: event.target.value },
                  })
                }
              >
                <option value="">{UNKNOWN}</option>
                {Array.from({ length: 11 }, (_, n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Reason
              <input
                value={entries[d].reason}
                required={entries[d].score !== ""}
                maxLength={1000}
                onChange={(event) =>
                  setEntries({
                    ...entries,
                    [d]: { ...entries[d], reason: event.target.value },
                  })
                }
              />
            </label>
          </fieldset>
        ))}
        <div className="onboarding-actions">
          <button type="submit" className="primary-button" disabled={busy}>
            {behind
              ? "Save mine instead"
              : reweighted
                ? "Save with the new weights"
                : "Save score"}
          </button>
          {behind && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => setDraft(null)}
            >
              Use the saved version
            </button>
          )}
        </div>
        {reweighted && (
          <p role="alert">
            The weights changed to version {weights} since you started. The new
            ones are shown; your entries are kept here.
          </p>
        )}
        {behind && (
          <p role="alert">
            Version {version} was saved since you started. It is shown above;
            your entries are kept here.
          </p>
        )}
        <p className="form-message" role="alert">
          {problem}
        </p>
      </form>
    </section>
  );
}
