"use client";

import { useRef, useState, type FormEvent } from "react";
import { errorText } from "../../src/opportunities/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import type { Act } from "./opportunity-detail";

/** One value of a form, empty when it has none. */
export const text = (data: FormData, name: string) =>
  (data.get(name) as string | null) ?? "";

/**
 * Sends a form's values once at a time and clears it on success. The ID stays
 * the same when one entry is sent again, so a changed resend is refused and
 * cannot become a second record.
 */
export function useAddForm(
  act: Act,
  build: (data: FormData, id: string) => Record<string, unknown>,
) {
  const sending = useRef(false);
  const id = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");
  /** Another refusal, shown at the form. */
  const [problem, setProblem] = useState("");
  const [typed, setTyped] = useState(false);
  useUnsavedWarning(typed);

  async function send(form: HTMLFormElement) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    id.current ??= crypto.randomUUID();
    const error = await act(build(new FormData(form), id.current));
    if (!error) {
      form.reset();
      id.current = null;
      setTyped(false);
    }
    const kept = error?.code === "conflict" || error?.code === "already_added";
    setRefused(kept ? error.code : "");
    setProblem(error && !kept ? errorText(error.code) : "");
    sending.current = false;
    setBusy(false);
  }

  return {
    busy,
    refused,
    problem,
    onChange: () => setTyped(true),
    /** With the form emptied, what is typed next is a new entry. */
    clear: () => {
      id.current = null;
      setRefused("");
      setProblem("");
      setTyped(false);
    },
    onSubmit: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void send(event.currentTarget);
    },
  };
}

export function Refused({ form }: { form: ReturnType<typeof useAddForm> }) {
  if (!form.refused) {
    return form.problem ? (
      <p className="form-message" role="alert">
        {form.problem}
      </p>
    ) : null;
  }
  return (
    <>
      <p role="alert">
        {form.refused === "already_added"
          ? "This was already added and may have been edited since. It is shown on this page."
          : "An earlier attempt was already saved with different content, and is shown on this page."}{" "}
        Your changes were not saved; they are still here.
      </p>
      {/* Not type="reset": the button is gone before that would take effect. */}
      <button
        type="button"
        className="secondary-button"
        onClick={(event) => {
          event.currentTarget.form?.reset();
          form.clear();
        }}
      >
        Clear and start a new entry
      </button>
    </>
  );
}
