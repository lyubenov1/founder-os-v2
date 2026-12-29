"use client";

import { createContext, useEffect, useRef, useState } from "react";
import { signalErrorText } from "../src/signals/client";
import { CaptureForm, useSignalCapture } from "./signals/capture-form";
import { useModal } from "./use-modal";
import { useProjects } from "./use-projects";

/** Grows with each quick capture, so that a page can read its list again. */
export const CapturedCount = createContext(0);

type Saved = { id: string; projectId: string; name: string; before: boolean };

const DRAFT = "founderos.capture.draft";

/** The text kept in this tab, as chat drafts are, or null. */
function readDraft(): { form: Record<string, unknown>; chosen: string } | null {
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(DRAFT) ?? "null") as {
      form?: unknown;
      chosen?: unknown;
    } | null;
    if (!kept?.form || typeof kept.form !== "object") return null;
    return {
      form: kept.form as Record<string, unknown>,
      chosen: typeof kept.chosen === "string" ? kept.chosen : "",
    };
  } catch {
    return null;
  }
}

/**
 * What quick capture holds. It lives in the shell, so closing the dialog
 * loses neither typed text nor the answer to a save under way. The text is
 * also kept in the tab, so that it survives another page and signing in again.
 */
export function useQuickCapture() {
  /** False when the browser refused to keep the text: then leaving asks. */
  const [kept, setKept] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const capture = useSignalCapture(!kept);
  /** The project chosen for the typed text, or empty for the page's. */
  const [chosen, setChosen] = useState("");
  const [message, setMessage] = useState("");
  const [saved, setSaved] = useState<Saved | null>(null);
  const [count, setCount] = useState(0);

  const { form, unsaved, restore } = capture;
  useEffect(() => {
    if (!loaded) {
      const draft = readDraft();
      if (draft) {
        restore(draft.form);
        setChosen(draft.chosen);
      }
      setLoaded(true);
      return;
    }
    try {
      if (unsaved)
        window.sessionStorage.setItem(DRAFT, JSON.stringify({ form, chosen }));
      else window.sessionStorage.removeItem(DRAFT);
      setKept(true);
    } catch {
      setKept(false);
    }
    // `restore` is new on every render and only used once.
  }, [loaded, form, chosen, unsaved]);

  return {
    capture,
    kept,
    chosen,
    setChosen,
    message,
    saved,
    count,
    /** What the button beside its name says while the dialog is closed. */
    badge: capture.busy
      ? "Saving…"
      : capture.unsaved
        ? "Unsaved"
        : saved
          ? "Saved"
          : "",
    forgetSaved: () => setSaved(null),
    discard() {
      capture.clear();
      setChosen("");
      setMessage("");
    },
    async save(project: { id: string; name: string }) {
      setMessage("");
      // Kept with the text, so that a repeat goes to the same project.
      setChosen(project.id);
      const answer = await capture.save(project.id);
      if (!answer.ok) {
        setMessage(
          answer.error.code === "unavailable"
            ? "No clear answer arrived, so the signal may be saved already. Your text is still here. Capture it again without changes: the same text is kept only once."
            : `${signalErrorText(answer.error.code)} Your text is still here.`,
        );
        return;
      }
      capture.clear();
      setChosen("");
      setCount((current) => current + 1);
      setSaved({
        id: answer.data.id,
        projectId: project.id,
        name: project.name,
        before: answer.data.status === "existing",
      });
    },
  };
}

/** Captures a signal from any page through the signal route. Mounted only while open. */
export function QuickCapture({
  state,
  selected,
  onClose,
}: {
  state: ReturnType<typeof useQuickCapture>;
  /** The project of the page, or empty. */
  selected: string;
  onClose: () => void;
}) {
  const { capture, chosen, message, saved } = state;
  const modal = useModal(() => {
    // An answer that was seen is not announced again.
    if (saved) state.forgetSaved();
    // A project chosen for no text does not outlast the dialog.
    if (!capture.unsaved) state.setChosen("");
    onClose();
  });
  const { projects, projectsFailed, loadProjects } = useProjects("");
  const result = useRef<HTMLParagraphElement>(null);
  const project =
    projects.find(({ id }) => id === chosen) ??
    projects.find(({ id }) => id === selected) ??
    projects.find(({ isInitial }) => isInitial);

  const ready = project !== undefined;
  const dialog = modal.props.ref;
  useEffect(() => {
    // The fields take text only once the project is known.
    if (saved) result.current?.focus();
    else if (ready) dialog.current?.querySelector("textarea")?.focus();
  }, [saved, ready, dialog]);

  const { setChosen } = state;
  const shown = project?.id;
  useEffect(() => {
    // Typed text stays with the project it was shown with, also on another page.
    if (capture.unsaved && !chosen && shown) setChosen(shown);
  }, [capture.unsaved, chosen, shown, setChosen]);

  return (
    <dialog
      {...modal.props}
      className="panel decision-dialog"
      aria-labelledby="quick-capture-heading"
    >
      <h2 id="quick-capture-heading">Capture a signal</h2>
      {saved ? (
        <>
          <p ref={result} tabIndex={-1}>
            {saved.before
              ? `This text was already captured in the project “${saved.name}”. The first capture stays as it was.`
              : `Captured in the project “${saved.name}”.`}{" "}
            <a
              className="provider-link"
              href={`/signals/${saved.id}?project=${saved.projectId}`}
            >
              Open the signal
            </a>
          </p>
          <div className="onboarding-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={state.forgetSaved}
            >
              Capture another
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={modal.close}
            >
              Close
            </button>
          </div>
        </>
      ) : (
        <>
          <p>
            An outside text you want to judge later. Capturing sends it to no AI
            and fetches no address.
          </p>
          {projectsFailed ? (
            <p role="alert">
              The projects could not be loaded.{" "}
              <button
                type="button"
                className="link-button"
                onClick={() => void loadProjects()}
              >
                Retry
              </button>
            </p>
          ) : (
            <label className="capture-project">
              Goes to the project{" "}
              <select
                value={project?.id ?? ""}
                disabled={!project || capture.busy}
                onChange={(event) => state.setChosen(event.target.value)}
              >
                {!project && <option value="">Loading…</option>}
                {projects.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <CaptureForm
            capture={capture}
            ready={ready}
            onSubmit={() => project && void state.save(project)}
          />
          <p className="form-message" role="alert">
            {message}
          </p>
          {capture.unsaved && (
            <p>
              {state.kept
                ? "Closing keeps this text in this browser tab, also on other pages."
                : "Closing keeps this text until you leave or reload the page."}
            </p>
          )}
          <div className="onboarding-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={modal.close}
            >
              Close
            </button>
            {capture.unsaved && !capture.busy && (
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  state.discard();
                  modal.close();
                }}
              >
                Discard text
              </button>
            )}
          </div>
        </>
      )}
    </dialog>
  );
}
