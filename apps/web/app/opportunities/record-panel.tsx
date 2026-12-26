"use client";

import { useState } from "react";
import {
  errorText,
  FIELD_LABELS,
  opportunityRequest,
  UNKNOWN,
  type FieldName,
  type Fields,
  type OpportunityDetail,
} from "../../src/opportunities/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";

const NAMES = Object.keys(FIELD_LABELS) as FieldName[];

export function FieldList({ fields }: { fields: Fields }) {
  return (
    <dl className="record-fields">
      {NAMES.map((name) => (
        <div key={name}>
          <dt>{FIELD_LABELS[name]}</dt>
          <dd>{fields[name] || UNKNOWN}</dd>
        </div>
      ))}
    </dl>
  );
}

export function RecordPanel({
  projectId,
  found,
  reload,
}: {
  projectId: string;
  found: OpportunityDetail;
  reload: () => Promise<void>;
}) {
  /** The text being edited and the revision it replaces. */
  const [draft, setDraft] = useState<{
    fields: Fields;
    revision: number;
  } | null>(null);
  const [stale, setStale] = useState<{
    fields: Fields;
    revision: number;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  useUnsavedWarning(
    draft !== null &&
      JSON.stringify(draft.fields) !== JSON.stringify(found.fields),
  );

  async function save(revision: number) {
    if (!draft) return;
    setBusy(true);
    setMessage("");
    const result = await opportunityRequest(
      "PUT",
      `/api/opportunities/${found.id}?project=${projectId}`,
      { expectedRevision: revision, fields: draft.fields },
    );
    setBusy(false);
    if (result.ok) {
      setDraft(null);
      setStale(null);
      setMessage("Saved.");
      await reload();
      return;
    }
    const { code } = result.error;
    const current = result.error as {
      code: string;
      currentRevision?: unknown;
      currentFields?: Fields;
    };
    if (code === "stale" && current.currentFields) {
      setStale({
        fields: current.currentFields,
        revision: Number(current.currentRevision),
      });
      await reload();
    }
    setMessage(errorText(code));
  }

  return (
    <section className="panel detail-panel" aria-label="Record">
      {!draft ? (
        <>
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              setMessage("");
              setDraft({ fields: found.fields, revision: found.revision });
            }}
          >
            Edit record
          </button>
          <p>Revision {found.revision}</p>
          <FieldList fields={found.fields} />
        </>
      ) : (
        <form
          className="opportunity-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save(stale?.revision ?? draft.revision);
          }}
        >
          <p>Leave a field empty when you do not know.</p>
          {NAMES.map((name) => {
            const props = {
              value: draft.fields[name],
              onChange: (event: { target: { value: string } }) =>
                setDraft({
                  ...draft,
                  fields: { ...draft.fields, [name]: event.target.value },
                }),
            };
            return (
              <label key={name}>
                {FIELD_LABELS[name]}
                {name === "name" ? (
                  <input {...props} required maxLength={200} />
                ) : (
                  <textarea {...props} rows={2} maxLength={5000} />
                )}
              </label>
            );
          })}
          {stale && (
            <section aria-label="Saved version">
              <h3>Saved meanwhile: revision {stale.revision}</h3>
              <p>
                Your text is above. Saving replaces this version, which stays in
                History.
              </p>
              <FieldList fields={stale.fields} />
            </section>
          )}
          <div className="onboarding-actions">
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? "Saving…" : stale ? "Save mine instead" : "Save"}
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setDraft(null);
                setStale(null);
                setMessage("");
              }}
            >
              {stale ? "Keep the saved version" : "Cancel"}
            </button>
          </div>
        </form>
      )}
      <p className="form-message" role="status">
        {message}
      </p>
    </section>
  );
}
