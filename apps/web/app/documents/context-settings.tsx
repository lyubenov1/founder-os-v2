"use client";

import { useCallback, useEffect, useState } from "react";
import { requestErrorText } from "../../src/chat/client";
import {
  contextRequest,
  sizeText,
  type ContextSettings,
} from "../../src/context/client";

/** Which documents of a project go into its chat turns. */
export function ContextSettingsPanel({ projectId }: { projectId: string }) {
  const [settings, setSettings] = useState<ContextSettings | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const request = useCallback(
    async (change?: unknown) => {
      const result = await contextRequest(projectId, change);
      if (result.ok) setSettings(result.data);
      setMessage(
        result.ok
          ? change === undefined
            ? ""
            : "Context settings saved."
          : requestErrorText(result),
      );
    },
    [projectId],
  );

  useEffect(() => {
    // Loading sets state only after the request answers.
    void Promise.resolve().then(() => request());
  }, [request]);

  async function change(value: unknown) {
    setBusy(true);
    await request(value);
    setBusy(false);
  }

  const role = new Map(settings?.marks.map((m) => [m.documentId, m.role]));
  const unavailable = settings?.marks.filter((mark) => !mark.available) ?? [];

  return (
    <section className="panel detail-panel" aria-labelledby="context-heading">
      <h2 id="context-heading">Chat context</h2>
      <p>
        Constraints are sent with every turn of this project. Preferences are
        sent unless you leave them out of a turn. Chat also adds this project’s
        research and documents that match a message, unless you turn that off
        for the message.
      </p>
      <p className="form-message" role="status">
        {message}
      </p>
      {!settings ? (
        <p>Loading context settings…</p>
      ) : (
        <>
          <label>
            <input
              type="checkbox"
              checked={settings.ownerProfile}
              disabled={busy}
              onChange={(event) =>
                void change({ ownerProfile: event.target.checked })
              }
            />{" "}
            Use the owner profile in this project
            {!settings.profile && " (no owner profile is available yet)"}
          </label>
          <label>
            <input
              type="checkbox"
              checked={settings.research}
              disabled={busy}
              onChange={(event) =>
                void change({ research: event.target.checked })
              }
            />{" "}
            Allow web research in this project
          </label>
          <p>
            Research starts only when you ask for it in a message. Its search
            questions are written from your message and documents and can be
            seen by outside search services.
          </p>
          {settings.documents.length === 0 && (
            <p>This project has no active documents.</p>
          )}
          <ul className="document-list">
            {settings.documents.map((document) => (
              <li key={document.documentId}>
                <label>
                  {document.title} ({sizeText(document.size)}){" "}
                  {document.documentId === settings.recordId &&
                    "· research, kept by the app "}
                  <select
                    value={role.get(document.documentId) ?? ""}
                    disabled={busy || document.documentId === settings.recordId}
                    onChange={(event) =>
                      void change({
                        documentId: document.documentId,
                        role: event.target.value || null,
                      })
                    }
                  >
                    <option value="">Not marked</option>
                    <option value="constraint">Constraint</option>
                    <option value="preference">Preference</option>
                  </select>
                </label>
              </li>
            ))}
            {unavailable.map((mark) => (
              <li key={mark.documentId}>
                {mark.title}: marked as {mark.role}, but not available.{" "}
                {mark.role === "constraint" &&
                  "No turn can start until it is restored or unmarked. "}
                <button
                  type="button"
                  className="link-button"
                  disabled={busy}
                  onClick={() =>
                    void change({ documentId: mark.documentId, role: null })
                  }
                >
                  Unmark {mark.title}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
