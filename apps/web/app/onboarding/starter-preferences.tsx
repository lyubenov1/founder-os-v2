"use client";

import { useEffect, useRef, useState } from "react";
import { documentErrorText, documentRequest } from "../../src/documents/client";

/** Sent when the owner chose to leave setup with starter edits not added. */
export const leaveConfirmed = "founderos:starter-leave-confirmed";

type Preference = {
  file: string;
  text: string;
  used: boolean;
  conflict: boolean;
};

/** Offers editable starter texts for the initial project. Optional. */
export function StarterPreferences() {
  const [preferences, setPreferences] = useState<Preference[]>([]);
  // The texts as loaded, to tell an edit that was not added yet.
  const [loaded, setLoaded] = useState<Preference[] | "loading" | "failed">(
    "loading",
  );
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    setLoaded("loading");
    setMessage("");
    const result = await documentRequest<{ preferences: Preference[] }>(
      "GET",
      "/api/documents/preferences",
    );
    if (result.ok) {
      setPreferences(result.data.preferences);
      setLoaded(result.data.preferences);
    } else {
      setLoaded("failed");
      setMessage(documentErrorText(result.error.code));
    }
  }

  useEffect(() => {
    void load();
  }, []);

  // Set once finishing or skipping setup has asked and was confirmed.
  const confirmed = useRef(false);
  useEffect(() => {
    const leaving = () => (confirmed.current = true);
    window.addEventListener(leaveConfirmed, leaving);
    return () => window.removeEventListener(leaveConfirmed, leaving);
  }, []);
  const edited =
    Array.isArray(loaded) &&
    preferences.some(
      (preference, index) =>
        !preference.used && preference.text !== loaded[index]?.text,
    );
  // Leaving the page in another way asks too.
  useEffect(() => {
    if (!edited) return;
    const ask = (event: BeforeUnloadEvent) => {
      if (!confirmed.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [edited]);

  const offered = preferences.filter((preference) => !preference.used);

  async function apply() {
    setBusy(true);
    const result = await documentRequest<{
      created: string[];
      unmarked: string[];
    }>(
      "POST",
      "/api/documents/preferences",
      Object.fromEntries(offered.map(({ file, text }) => [file, text])),
    );
    if (result.ok) {
      const { created, unmarked } = result.data;
      // With nothing created the texts stay offered.
      if (created.length > 0) {
        setPreferences(
          preferences.map((preference) => ({ ...preference, used: true })),
        );
      }
      setMessage(
        created.length === 0
          ? "Nothing new was created. Documents shows which files exist and whether they go with chat turns."
          : unmarked.length > 0
            ? `Created without the preference mark, so chat turns leave out: ${unmarked.join(", ")}. Mark under Documents.`
            : "Saved your preferences. Edit them under Documents.",
      );
    } else setMessage(documentErrorText(result.error.code));
    setBusy(false);
  }

  return (
    <section
      className="panel detail-panel"
      aria-labelledby="starter-preferences"
      // Finishing or skipping setup asks first while this is set.
      data-unadded-edits={edited || undefined}
    >
      <h2 id="starter-preferences">Starter preferences</h2>
      {loaded === "loading" ? (
        <p role="status">Loading starter preferences…</p>
      ) : loaded === "failed" ? (
        <button
          type="button"
          className="secondary-button"
          onClick={() => void load()}
        >
          Try again
        </button>
      ) : offered.length === 0 ? (
        <p>
          Your initial project&apos;s preference files are not offered again.
        </p>
      ) : (
        <p>
          Optional files for your initial project. Edit them before adding, or
          skip this. Added files are marked as preferences: they go with each
          chat turn of the project to the provider then chosen, unless you leave
          them out or they are over the size limit. Editing one starts a new
          provider session.
        </p>
      )}
      {preferences
        .filter((preference) => preference.conflict)
        .map(({ file }) => (
          <p key={file} role="alert">
            {file} is in conflict. Resolve it under Documents.
          </p>
        ))}
      {offered.map(({ file, text }) => (
        <label key={file}>
          {file}
          <textarea
            className="document-editor"
            rows={6}
            value={text}
            onChange={(event) =>
              setPreferences(
                preferences.map((preference) =>
                  preference.file === file
                    ? { ...preference, text: event.target.value }
                    : preference,
                ),
              )
            }
          />
        </label>
      ))}
      {offered.length > 0 && (
        <button
          type="button"
          className="secondary-button"
          disabled={busy}
          onClick={() => void apply()}
        >
          Add preferences
        </button>
      )}
      {/* Always present, so that a new message is announced. */}
      <p className="form-message" role="status">
        {message}
      </p>
    </section>
  );
}
