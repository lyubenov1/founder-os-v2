"use client";

import { useEffect, useRef, useState } from "react";
import { documentRequest } from "../../src/documents/client";
import {
  errorText,
  evidenceLinks,
  ROLE_LABELS,
  type LinkOverview,
} from "../../src/opportunities/client";
import { originLabels } from "../../src/signals/client";
import { cut } from "../../src/opportunities/cut";

/** The project's links, or null until read; `failed` when they cannot be. */
export function useLinks(projectId: string) {
  const [links, setLinks] = useState<LinkOverview["links"] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!projectId) return;
    let current = true;
    void documentRequest<LinkOverview>(
      "GET",
      `/api/opportunities/links?project=${projectId}`,
    ).then((result) => {
      if (!current) return;
      setLinks(result.ok ? result.data.links : null);
      setFailed(!result.ok);
    });
    return () => {
      current = false;
    };
  }, [projectId]);
  return { links, failed };
}

/**
 * The opportunities linked to a signal or an insight, and a form to create one.
 * The proposed text is the owner's to edit; nothing is saved before Create.
 */
export function LinkedOpportunities({
  projectId,
  signalId,
  insightId,
  proposed,
  links,
  failed,
}: ReturnType<typeof useLinks> & {
  projectId: string;
  signalId: string;
  insightId: string | null;
  proposed: { name: string; problem: string };
}) {
  const [form, setForm] = useState<{
    name: string;
    problem: string;
    role: string;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  /** An earlier attempt that was saved with other content. */
  const [saved, setSaved] = useState<string | null>(null);
  // Kept across retries, so a repeated submit creates one.
  const id = useRef<string | null>(null);
  const { own, through } = links
    ? evidenceLinks(links, signalId, insightId)
    : { own: undefined, through: [] };
  const about = insightId ? "this insight" : "this signal";

  async function create() {
    if (!form) return;
    setBusy(true);
    setMessage("");
    id.current ??= crypto.randomUUID();
    const result = await documentRequest(
      "POST",
      `/api/opportunities/links?project=${projectId}`,
      {
        id: id.current,
        fields: { name: form.name, problem: form.problem },
        link: { signalId, insightId, role: form.role, note: "" },
      },
    );
    if (result.ok) {
      window.location.assign(
        `/opportunities/${id.current}?project=${projectId}`,
      );
      return;
    }
    setBusy(false);
    // The ID is kept, so another press cannot make a second record.
    if (result.error.code === "conflict") {
      setSaved(id.current);
      setMessage(
        "An earlier attempt was already saved with different content. Your changes were not saved; they are still here.",
      );
    } else setMessage(errorText(result.error.code));
  }

  return (
    <div>
      {failed ? (
        <p>Linked opportunities are unavailable.</p>
      ) : own?.length ? (
        <p>
          Linked opportunities:{" "}
          {own.map((link, index) => (
            <span key={link.id}>
              {index > 0 && ", "}
              <a
                className="provider-link"
                href={`/opportunities/${link.opportunityId}?project=${projectId}`}
              >
                {link.name}
              </a>{" "}
              ({ROLE_LABELS[link.role]?.toLowerCase()}
              {originLabels(link.origin).map(
                (text) => `; ${text.toLowerCase()}`,
              )}
              )
            </span>
          ))}
        </p>
      ) : (
        own && (
          <p>
            No opportunity is linked to {about}
            {through.length > 0 && " itself"}.
          </p>
        )
      )}
      {through.length > 0 && (
        <p>
          Linked through its insights:{" "}
          {through.map((link, index) => (
            <span key={link.opportunityId}>
              {index > 0 && ", "}
              <a
                className="provider-link"
                href={`/opportunities/${link.opportunityId}?project=${projectId}`}
              >
                {link.name}
              </a>
              {link.origin &&
                ` (${originLabels(link.origin).join("; ").toLowerCase()})`}
            </span>
          ))}
        </p>
      )}
      {!form ? (
        <button
          type="button"
          className="secondary-button"
          disabled={!projectId}
          onClick={() => {
            id.current = null;
            setSaved(null);
            setForm({
              name: cut(proposed.name.replace(/\s+/g, " ").trim(), 200),
              problem: cut(proposed.problem, 500),
              role: "supports",
            });
          }}
        >
          Create opportunity
        </button>
      ) : (
        <form
          className="signal-form"
          aria-label={`New opportunity from ${about}`}
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label>
            Opportunity name
            <input
              autoFocus
              required
              maxLength={200}
              value={form.name}
              onChange={(event) =>
                setForm({ ...form, name: event.target.value })
              }
            />
          </label>
          <label>
            Problem
            <textarea
              rows={3}
              maxLength={5000}
              value={form.problem}
              onChange={(event) =>
                setForm({ ...form, problem: event.target.value })
              }
            />
          </label>
          <label>
            This evidence
            <select
              value={form.role}
              onChange={(event) =>
                setForm({ ...form, role: event.target.value })
              }
            >
              {Object.entries(ROLE_LABELS).map(([key, name]) => (
                <option key={key} value={key}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <div className="onboarding-actions">
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? "Creating…" : "Create"}
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setForm(null);
                setSaved(null);
                setMessage("");
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <p className="form-message" role="alert">
        {message}
      </p>
      {saved && (
        <a
          className="provider-link"
          href={`/opportunities/${saved}?project=${projectId}`}
          target="_blank"
          rel="noopener"
        >
          Open the saved opportunity in a new tab
        </a>
      )}
    </div>
  );
}
