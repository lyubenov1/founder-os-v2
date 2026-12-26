"use client";

import { useState } from "react";
import {
  DIMENSION_LABELS,
  errorText,
  opportunityRequest,
  type Dimension,
  type WeightsVersion,
} from "../../src/opportunities/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";

export function WeightsEditor({
  projectId,
  current,
  onSaved,
}: {
  projectId: string;
  current: WeightsVersion;
  onSaved: () => Promise<void>;
}) {
  const dimensions = Object.keys(DIMENSION_LABELS) as Dimension[];
  /** Typed weights and the version they started from; null until edited. */
  const [draft, setDraft] = useState<{
    base: number;
    values: Record<Dimension, string>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  useUnsavedWarning(draft !== null);
  const values =
    draft?.values ??
    (Object.fromEntries(
      dimensions.map((d) => [d, String(current.weights[d])]),
    ) as Record<Dimension, string>);
  const behind = draft !== null && draft.base !== current.version;
  const [message, setMessage] = useState("");
  const total = dimensions.reduce((sum, d) => sum + Number(values[d]), 0);

  async function save() {
    setBusy(true);
    setMessage("");
    const result = await opportunityRequest(
      "PUT",
      `/api/opportunities/weights?project=${projectId}`,
      {
        // Behind, the button says that this replaces the newer version.
        expectedVersion: behind
          ? current.version
          : (draft?.base ?? current.version),
        weights: Object.fromEntries(
          dimensions.map((d) => [d, Number(values[d])]),
        ),
      },
    );
    if (result.ok || result.error.code === "stale") await onSaved();
    if (result.ok) setDraft(null);
    setMessage(result.ok ? "Saved." : errorText(result.error.code));
    setBusy(false);
  }

  return (
    <details className="panel detail-panel">
      <summary>Scoring weights (version {current.version})</summary>
      <p>Earlier scores keep the weights they were made with.</p>
      <form
        className="opportunity-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {dimensions.map((dimension) => (
          <label key={dimension}>
            {DIMENSION_LABELS[dimension]} (%)
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              required
              value={values[dimension]}
              onChange={(event) =>
                setDraft({
                  base: draft?.base ?? current.version,
                  values: { ...values, [dimension]: event.target.value },
                })
              }
            />
          </label>
        ))}
        <p id="weights-total">
          Total: {total}%{total !== 100 && ". The weights must total 100."}
        </p>
        <div className="onboarding-actions">
          <button
            type="submit"
            className="secondary-button"
            disabled={busy || total !== 100}
            aria-describedby="weights-total"
          >
            {behind ? "Save mine instead" : "Save weights"}
          </button>
          {behind && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setDraft(null);
                setMessage("");
              }}
            >
              Use the saved version
            </button>
          )}
        </div>
        {behind && (
          <p role="alert">
            Version {current.version} was saved since you started:{" "}
            {dimensions
              .map((d) => `${DIMENSION_LABELS[d]} ${current.weights[d]}%`)
              .join(", ")}
            . Your entries are kept above.
          </p>
        )}
        <p className="form-message" role="status">
          {message}
        </p>
      </form>
    </details>
  );
}
