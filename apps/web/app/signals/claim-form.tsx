"use client";

import { useRef, useState } from "react";
import { label, type Claim } from "../../src/signals/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";

const KINDS = [
  "fact",
  "anecdote",
  "forecast",
  "promotion",
  "opinion",
  "recommendation",
];
const STATUSES = ["unverified", "supported", "contradicted", "mixed"];
type Note = Claim["versions"][number]["evidence"][number];
const NOTE: Note = { note: "", url: "", stance: "" };

/**
 * The ID of the entry being typed. It stays the same when the entry is sent
 * again, so a changed resend is refused and cannot become a second record.
 */
export function useEntry() {
  const id = useRef<string | null>(null);
  const [refused, setRefused] = useState(false);
  const clear = () => {
    id.current = null;
    setRefused(false);
  };
  return {
    refused,
    /** With the form emptied, what is typed next is a new entry. */
    clear,
    /** Resolves true when it was saved. */
    async send(save: (id: string) => Promise<string | null>) {
      id.current ??= crypto.randomUUID();
      const error = await save(id.current);
      if (error) setRefused(error === "conflict");
      else clear();
      return !error;
    },
  };
}

export function RefusedEntry({ onClear }: { onClear: () => void }) {
  return (
    <>
      <p role="alert">
        An earlier attempt was already saved with different content, and is
        shown above. Your changes were not saved; they are still here.
      </p>
      <button type="button" className="secondary-button" onClick={onClear}>
        Clear and start a new entry
      </button>
    </>
  );
}

/** A new claim, or a correction of `claim`. `onSave` answers an error code or null. */
export function ClaimForm({
  claim,
  busy,
  onSave,
}: {
  claim?: Claim;
  busy: boolean;
  onSave: (input: unknown) => Promise<string | null>;
}) {
  const current = claim?.versions[0];
  const initial = () => ({
    statement: current?.statement ?? "",
    excerpt: current?.excerpt ?? "",
    kind: current?.kind ?? "fact",
    status: current?.status ?? "unverified",
    evidence: current?.evidence.map((entry) => ({ ...entry })) ?? [],
    reason: "",
  });
  const [form, setForm] = useState(initial);
  // The version these fields were copied from, not the newest one loaded since.
  const [openedVersion] = useState(current?.version);
  const entry = useEntry();
  useUnsavedWarning(JSON.stringify(form) !== JSON.stringify(initial()));
  const set = (change: Partial<typeof form>) =>
    setForm((previous) => ({ ...previous, ...change }));
  const setNote = (index: number, change: Partial<Note>) =>
    set({
      evidence: form.evidence.map((entry, at) =>
        at === index ? { ...entry, ...change } : entry,
      ),
    });
  const needsEvidence =
    form.status !== "unverified" && form.evidence.length === 0;

  return (
    <form
      className="signal-form"
      onSubmit={(event) => {
        event.preventDefault();
        const { reason, ...fields } = form;
        if (claim) {
          void onSave({ ...fields, reason, expectedVersion: openedVersion });
          return;
        }
        void entry
          .send((id) => onSave({ id, ...fields }))
          .then((saved) => {
            if (saved) setForm(initial());
          });
      }}
    >
      <label>
        Statement
        <textarea
          rows={2}
          required
          maxLength={2000}
          value={form.statement}
          onChange={(event) => set({ statement: event.target.value })}
        />
      </label>
      <label>
        Exact excerpt from the text (optional)
        <textarea
          rows={2}
          maxLength={4000}
          value={form.excerpt}
          onChange={(event) => set({ excerpt: event.target.value })}
        />
      </label>
      <label>
        Kind
        <select
          value={form.kind}
          onChange={(event) =>
            set({ kind: event.target.value as typeof form.kind })
          }
        >
          {KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {label(kind)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Check status
        <select
          value={form.status}
          onChange={(event) =>
            set({ status: event.target.value as typeof form.status })
          }
        >
          {STATUSES.map((status) => (
            <option key={status} value={status}>
              {label(status)}
            </option>
          ))}
        </select>
      </label>
      {form.evidence.map((entry, index) => (
        <fieldset key={index}>
          <legend>Evidence {index + 1}</legend>
          <label>
            Note
            <textarea
              rows={2}
              required
              maxLength={2000}
              value={entry.note}
              onChange={(event) => setNote(index, { note: event.target.value })}
            />
          </label>
          <label>
            Address (optional)
            <input
              type="url"
              maxLength={2048}
              value={entry.url}
              onChange={(event) => setNote(index, { url: event.target.value })}
            />
          </label>
          <label>
            Stance
            <select
              value={entry.stance}
              onChange={(event) =>
                setNote(index, {
                  stance: event.target.value as Note["stance"],
                })
              }
            >
              <option value="">Not stated</option>
              <option value="supports">supports</option>
              <option value="contradicts">contradicts</option>
              <option value="context">context</option>
            </select>
          </label>
          <button
            type="button"
            className="secondary-button"
            onClick={() =>
              set({ evidence: form.evidence.filter((_, at) => at !== index) })
            }
          >
            Remove evidence {index + 1}
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        className="secondary-button"
        disabled={form.evidence.length >= 20}
        onClick={() => set({ evidence: [...form.evidence, { ...NOTE }] })}
      >
        Add evidence note
      </button>
      {form.evidence.length >= 20 && <p>A claim takes up to 20 notes.</p>}
      {claim && (
        <label>
          Reason for the correction
          <input
            required
            maxLength={1000}
            value={form.reason}
            onChange={(event) => set({ reason: event.target.value })}
          />
        </label>
      )}
      {current && current.version !== openedVersion && (
        <p role="alert">
          This claim was corrected after you opened this form. The newer text is
          shown above and yours is kept here. To correct the newer one, cancel
          and open the correction again.
        </p>
      )}
      {needsEvidence && (
        <p>A status other than unverified needs an evidence note.</p>
      )}
      <button
        type="submit"
        className="primary-button"
        disabled={busy || needsEvidence}
      >
        {claim ? "Save correction" : "Add claim"}
      </button>
      {entry.refused && (
        <RefusedEntry
          onClear={() => {
            setForm(initial());
            entry.clear();
          }}
        />
      )}
    </form>
  );
}
