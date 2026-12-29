import { useRef, useState } from "react";
import { documentRequest } from "../../src/documents/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";

const EMPTY = {
  content: "",
  title: "",
  sourceUrl: "",
  author: "",
  publishedOn: "",
  question: "",
};

/** What is typed for a new signal. It stays until it is saved or cleared, also while the form is hidden. */
export function useSignalCapture(
  /** Whether leaving the page would lose the text, so that it asks first. */
  asks = true,
) {
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const unsaved = Object.values(form).some(Boolean);
  const leave = useUnsavedWarning(asks && unsaved);
  return {
    form,
    busy,
    unsaved,
    /** Call just before the page navigates itself after a save. */
    leave,
    change: (name: keyof typeof EMPTY, value: string) =>
      setForm((current) => ({ ...current, [name]: value })),
    /** Puts back text that was kept elsewhere; anything unknown is left out. */
    restore: (kept: Record<string, unknown>) =>
      setForm((current) => {
        const next = { ...current };
        for (const name of Object.keys(EMPTY) as (keyof typeof EMPTY)[]) {
          const value = kept[name];
          if (typeof value === "string") next[name] = value;
        }
        return next;
      }),
    clear: () => {
      setForm(EMPTY);
      setBusy(false);
    },
    /**
     * The same text is kept once per project, so a repeat is safe. After a
     * save the form stays locked until it is cleared or the page is left.
     */
    async save(projectId: string) {
      setBusy(true);
      const result = await documentRequest<{
        status: "captured" | "existing";
        id: string;
      }>("POST", `/api/signals?project=${projectId}`, form);
      if (!result.ok) setBusy(false);
      return result;
    },
  };
}

export type SignalCapture = ReturnType<typeof useSignalCapture>;

/** The fields of a new signal, on the Signals page and in quick capture. */
export function CaptureForm({
  capture,
  ready,
  onSubmit,
}: {
  capture: SignalCapture;
  /** Whether the project is known; before that, typed text could be lost. */
  ready: boolean;
  onSubmit: () => void;
}) {
  const optional = useRef<HTMLDetailsElement>(null);
  const field = (name: keyof typeof EMPTY) => ({
    value: capture.form[name],
    disabled: !ready,
    // What is being saved must be what is shown.
    readOnly: capture.busy,
    onChange: (event: { target: { value: string } }) =>
      capture.change(name, event.target.value),
  });

  return (
    <form
      className="signal-form"
      // A field the browser refuses must be visible to be reported.
      onInvalidCapture={() => {
        if (optional.current) optional.current.open = true;
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!capture.busy) onSubmit();
      }}
    >
      <label>
        Text
        <textarea rows={8} required {...field("content")} />
      </label>
      <label>
        Title (optional)
        <input maxLength={200} {...field("title")} />
      </label>
      {/* Closed, its fields keep their values. */}
      <details ref={optional}>
        <summary>Source and question (optional)</summary>
        <label>
          Source address (optional, stored and never fetched)
          <input type="url" maxLength={2048} {...field("sourceUrl")} />
        </label>
        <label>
          Author (optional)
          <input maxLength={200} {...field("author")} />
        </label>
        <label>
          Publication date (optional)
          <input type="date" {...field("publishedOn")} />
        </label>
        <label>
          Your question (optional)
          <input maxLength={2000} {...field("question")} />
        </label>
      </details>
      <p>The text can be at most 200 KiB. It cannot be changed later.</p>
      <button
        type="submit"
        className="primary-button"
        disabled={!ready}
        // Keeps the focus, unlike a disabled button.
        aria-disabled={capture.busy}
      >
        Capture
      </button>
    </form>
  );
}
