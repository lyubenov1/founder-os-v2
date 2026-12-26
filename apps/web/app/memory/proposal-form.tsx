"use client";

import { useCallback, useEffect, useState } from "react";
import type { DocumentList } from "../../src/documents/client";
import { documentRequest } from "../../src/documents/client";

export type Draft = {
  text: string;
  kind: "fact" | "research_note" | "preference" | "strategy";
  reason: string;
  target:
    | {
        mode: "create";
        scope: "project" | "owner";
        path: string;
        title: string;
      }
    | { mode: "append"; scope: "project" | "owner"; documentId: string }
    | {
        mode: "replace";
        scope: "project" | "owner";
        documentId: string;
        passage: string;
      };
};

export const kindLabels = {
  fact: "Fact",
  research_note: "Research note",
  preference: "Preference",
  strategy: "Strategy",
};

export const SHARED_NOTICE =
  "Text in the owner profile is visible to every project whose settings include the profile. The source document stays where it is, and later edits to it do not change the shared text.";

export function ProposalForm({
  projectId,
  heading,
  submit,
  busy,
  canShare,
  initial,
  onSubmit,
  onCancel,
  onEdit,
}: {
  projectId: string;
  heading: string;
  submit: string;
  busy: boolean;
  /** Only a document excerpt may go to the owner profile. */
  canShare: boolean;
  initial: Draft;
  onSubmit: (draft: Draft) => void;
  onCancel: () => void;
  /** Called on every change typed or chosen in the form. */
  onEdit: () => void;
}) {
  const target = initial.target;
  const [text, setText] = useState(initial.text);
  const [kind, setKind] = useState(initial.kind);
  const [reason, setReason] = useState(initial.reason);
  const [scope, setScope] = useState(target.scope);
  const [mode, setMode] = useState(target.mode);
  const [path, setPath] = useState(
    target.mode === "create" && target.scope === "project" ? target.path : "",
  );
  const [title, setTitle] = useState(
    target.mode === "create" ? target.title : "",
  );
  const [documentId, setDocumentId] = useState(
    target.mode === "create" ? "" : target.documentId,
  );
  const [passage, setPassage] = useState(
    target.mode === "replace" ? target.passage : "",
  );
  const [documents, setDocuments] = useState<DocumentList["documents"] | null>(
    null,
  );

  const [failed, setFailed] = useState(false);

  const loadDocuments = useCallback(async () => {
    setFailed(false);
    const result = await documentRequest<DocumentList>(
      "GET",
      `/api/documents?project=${projectId}`,
    );
    if (result.ok) setDocuments(result.data.documents);
    else setFailed(true);
  }, [projectId]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  const choices = (documents ?? []).filter((item) => item.scope === scope);
  const chosen = choices.some((item) => item.id === documentId)
    ? documentId
    : "";
  const ready = mode === "create" || chosen !== "";

  function send() {
    onSubmit({
      text,
      kind,
      reason,
      target:
        mode === "create"
          ? {
              mode,
              scope,
              path: scope === "owner" ? "brain/founder.md" : path,
              title: scope === "owner" ? "Owner profile" : title,
            }
          : mode === "append"
            ? { mode, scope, documentId: chosen }
            : { mode, scope, documentId: chosen, passage },
    });
  }

  return (
    <section className="panel detail-panel" aria-label={heading}>
      <h2>{heading}</h2>
      <form
        className="proposal-form"
        onChange={onEdit}
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <label>
          Exact text to write
          <textarea
            rows={8}
            required
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <label>
          Kind
          <select
            value={kind}
            onChange={(event) => setKind(event.target.value as Draft["kind"])}
          >
            {Object.entries(kindLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {canShare && (
          <label>
            Destination
            <select
              value={scope}
              onChange={(event) => {
                setScope(event.target.value as "project" | "owner");
                setDocumentId("");
              }}
            >
              <option value="project">This project</option>
              <option value="owner">Owner profile (shared)</option>
            </select>
          </label>
        )}
        {scope === "owner" && <p role="note">{SHARED_NOTICE}</p>}
        <label>
          Change
          <select
            value={mode}
            onChange={(event) =>
              setMode(event.target.value as Draft["target"]["mode"])
            }
          >
            <option value="create">New document</option>
            <option value="append">Append to a document</option>
            <option value="replace">Replace a passage</option>
          </select>
        </label>
        {mode === "create" && scope === "project" && (
          <>
            <label>
              Path
              <input
                required
                value={path}
                placeholder="knowledge/notes.md"
                onChange={(event) => setPath(event.target.value)}
              />
            </label>
            <label>
              Title
              <input
                required
                maxLength={200}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
          </>
        )}
        {mode !== "create" && (
          <label>
            Document
            <select
              required
              value={chosen}
              onChange={(event) => setDocumentId(event.target.value)}
            >
              <option value="">
                {failed
                  ? "Not loaded"
                  : documents === null
                    ? "Loading…"
                    : choices.length === 0
                      ? "No document to change"
                      : "Choose a document"}
              </option>
              {choices.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title} ({item.path})
                </option>
              ))}
            </select>
          </label>
        )}
        {mode !== "create" && failed && (
          <p role="alert">
            The documents could not be loaded.{" "}
            <button
              type="button"
              className="link-button"
              onClick={() => void loadDocuments()}
            >
              Retry
            </button>
          </p>
        )}
        {mode === "replace" && (
          <label>
            Exact passage to replace
            <textarea
              rows={4}
              required
              value={passage}
              onChange={(event) => setPassage(event.target.value)}
            />
          </label>
        )}
        <label>
          Reason
          <input
            maxLength={1000}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        <div className="onboarding-actions">
          <button
            type="submit"
            className="primary-button"
            disabled={busy || !ready}
          >
            {submit}
          </button>
          <button type="button" className="secondary-button" onClick={onCancel}>
            Cancel
          </button>
          {!ready && <span>Choose a document first.</span>}
        </div>
      </form>
    </section>
  );
}
