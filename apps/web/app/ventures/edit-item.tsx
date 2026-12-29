"use client";

import { useState, type ReactNode } from "react";
import { errorText } from "../../src/opportunities/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import type { Act } from "../opportunities/opportunity-detail";

/**
 * The form that edits one saved record. When the record changes meanwhile, the
 * typed text stays and saving it says that it replaces the newer version.
 */
export function EditItem<T extends { revision: number }>({
  item,
  title = "Edit",
  label,
  request,
  inputs,
  act,
}: {
  item: T;
  title?: string;
  /** Names the record for the owner. */
  label: string;
  /** The change to send, against the saved record as it is now. */
  request: (data: FormData, saved: T) => Record<string, unknown>;
  inputs: (shown: T) => ReactNode;
  act: Act;
}) {
  /** The record as the form first showed it, once edited. */
  const [pinned, setPinned] = useState<T | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  useUnsavedWarning(pinned !== null);
  const shown = pinned ?? item;
  const behind = shown.revision !== item.revision;

  async function save(data: FormData) {
    setBusy(true);
    const error = await act(request(data, item));
    if (!error) setPinned(null);
    setProblem(error ? errorText(error.code) : "");
    setBusy(false);
  }

  return (
    <details>
      <summary aria-label={`${title} ${label}`}>{title}</summary>
      <form
        key={shown.revision}
        className="opportunity-form"
        aria-label={`${title} ${label}`}
        onChange={() => setPinned((kept) => kept ?? item)}
        onSubmit={(event) => {
          event.preventDefault();
          void save(new FormData(event.currentTarget));
        }}
      >
        {inputs(shown)}
        {behind && (
          <p role="alert">
            This changed since you started. The saved version is shown above;
            your text is kept here.
          </p>
        )}
        <div className="onboarding-actions">
          <button type="submit" className="secondary-button" disabled={busy}>
            {behind ? "Save mine instead" : "Save"}
          </button>
          {pinned && (
            <button
              type="button"
              className="secondary-button"
              onClick={(event) => {
                event.currentTarget.form?.reset();
                setPinned(null);
                setProblem("");
              }}
            >
              Discard my changes
            </button>
          )}
        </div>
        <p className="form-message" role="alert">
          {problem}
        </p>
      </form>
    </details>
  );
}
