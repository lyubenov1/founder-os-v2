"use client";

import { useEffect, useState } from "react";
import { documentErrorText, documentRequest } from "../../src/documents/client";

type Preference = {
  file: string;
  text: string;
  used: boolean;
  conflict: boolean;
};

/** Offers editable starter texts for the initial project. Optional. */
export function StarterPreferences() {
  const [preferences, setPreferences] = useState<Preference[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void documentRequest<{ preferences: Preference[] }>(
      "GET",
      "/api/documents/preferences",
    ).then((result) => {
      if (result.ok) setPreferences(result.data.preferences);
      else setMessage(documentErrorText(result.error.code));
    });
  }, []);

  const offered = preferences.filter((preference) => !preference.used);

  async function apply() {
    setBusy(true);
    const result = await documentRequest<{ created: string[] }>(
      "POST",
      "/api/documents/preferences",
      Object.fromEntries(offered.map(({ file, text }) => [file, text])),
    );
    if (result.ok) {
      setPreferences(
        preferences.map((preference) => ({ ...preference, used: true })),
      );
      setMessage("Saved your preferences. Edit them under Documents.");
    } else setMessage(documentErrorText(result.error.code));
    setBusy(false);
  }

  return (
    <section
      className="panel detail-panel"
      aria-labelledby="starter-preferences"
    >
      <h2 id="starter-preferences">Starter preferences</h2>
      {preferences.length > 0 && offered.length === 0 ? (
        <p>
          Your initial project&apos;s preference files are not offered again.
        </p>
      ) : (
        <p>
          Optional files for your initial project. Edit them before adding, or
          skip this.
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
      {message && (
        <p className="form-message" role="status">
          {message}
        </p>
      )}
    </section>
  );
}
