"use client";

import { useState } from "react";
import {
  errorText,
  opportunityRequest,
  UNKNOWN,
} from "../../src/opportunities/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";

type Fields = Record<string, string>;

export function FieldList({
  labels,
  fields,
}: {
  labels: Fields;
  fields: Fields;
}) {
  return (
    <dl className="record-fields">
      {Object.entries(labels).map(([name, label]) => (
        <div key={name}>
          <dt>{label}</dt>
          <dd>{fields[name] || UNKNOWN}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The current record and its editor. `labels` names the fields, in order. */
export function RecordPanel({
  labels,
  found,
  path,
  reload,
}: {
  labels: Fields;
  found: { fields: Fields; revision: number };
  /** Where an edit is sent. */
  path: string;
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
    const result = await opportunityRequest("PUT", path, {
      expectedRevision: revision,
      fields: draft.fields,
    });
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
          <FieldList labels={labels} fields={found.fields} />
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
          {Object.entries(labels).map(([name, label]) => {
            const props = {
              value: draft.fields[name] ?? "",
              onChange: (event: { target: { value: string } }) =>
                setDraft({
                  ...draft,
                  fields: { ...draft.fields, [name]: event.target.value },
                }),
            };
            return (
              <label key={name}>
                {label}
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
              <FieldList labels={labels} fields={stale.fields} />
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
