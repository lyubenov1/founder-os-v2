"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ProposalDetail } from "../../src/knowledge/client";
import { kindLabels, SHARED_NOTICE } from "./proposal-form";
import { hiddenCharacters, Revealed } from "./revealed";

export const stateLabels = {
  proposed: "Proposed",
  rejected: "Rejected",
  approved: "Approved, not applied",
  applied: "Applied",
  conflicted: "Conflicted",
  undone: "Undone",
};

const eventLabels: Record<string, string> = {
  approved: "Approved",
  rejected: "Rejected",
  apply_failed: "Writing failed",
  applied: "Applied",
  conflicted: "Found conflicted",
  undone: "Undone",
};

export type Action = "approve" | "reject" | "apply" | "undo" | "edit";

export function ProposalReview({
  detail,
  busy,
  onAction,
  projectId,
}: {
  projectId: string;
  detail: ProposalDetail;
  busy: boolean;
  onAction: (action: Action, reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const { state, target, before, after } = detail;
  const heading = useRef<HTMLHeadingElement>(null);
  // Opened below the list: the keyboard and a screen reader go along.
  useEffect(() => heading.current?.focus(), [detail]);
  // The document after the change is only partly the proposal's.
  const { proposed, inDocument } = useMemo(
    () => ({
      proposed: [
        detail.text,
        detail.target.title,
        detail.target.path,
        detail.reason,
        detail.target.passage ?? "",
      ].reduce((sum, text) => sum + hiddenCharacters(text), 0),
      inDocument: Math.max(
        hiddenCharacters(detail.before ?? ""),
        hiddenCharacters(detail.after ?? ""),
      ),
    }),
    [detail],
  );
  const open = state === "proposed" || state === "conflicted";
  const blocked =
    detail.targetChanged || before === null || after === null
      ? "The destination changed. Review it against the current document first."
      : "";
  const button = (action: Action, label: string, disabled = false) => (
    <button
      type="button"
      className={
        action === "approve" || action === "apply"
          ? "primary-button"
          : "secondary-button"
      }
      disabled={busy || disabled}
      onClick={() => onAction(action, reason)}
    >
      {label}
    </button>
  );

  return (
    <section className="panel detail-panel" aria-labelledby="review-heading">
      <h2 id="review-heading" ref={heading} tabIndex={-1}>
        Review: <Revealed text={target.title} />
      </h2>
      <p>
        <strong>
          {detail.laterChanged && state === "applied"
            ? "Applied, then changed"
            : stateLabels[state]}
        </strong>{" "}
        · {kindLabels[detail.kind]} · version {detail.version}
      </p>
      <p>
        {detail.author === "model"
          ? "This may contain a model’s words, unverified. The written document says so."
          : "No model is recorded as a source of this text. It can still hold words that you took from elsewhere."}
      </p>
      {detail.outside && (
        <p>
          {detail.automatic
            ? "An assessment of the app after web research. FounderOS does not verify its sources."
            : "From a captured signal or web research, not verified by FounderOS."}{" "}
          The written document says so.
        </p>
      )}
      {(proposed > 0 || inDocument > 0) && (
        <p role="note">
          <strong>
            This has invisible or misleading characters: {proposed} in the
            proposal and {inDocument} in the document.
          </strong>{" "}
          They are shown below as highlighted codes in bold. They are written as
          they are if you approve.
        </p>
      )}
      <dl>
        <dt>Source</dt>
        <dd>
          {detail.source.record ? (
            <>
              {detail.source.record.href ? (
                <a
                  className="provider-link"
                  href={`${detail.source.record.href}?project=${projectId}`}
                >
                  <Revealed text={detail.source.record.label ?? ""} />
                </a>
              ) : (
                "A record that is no longer available"
              )}
              {detail.source.record.changed &&
                " · the source has changed since this proposal was made"}
            </>
          ) : detail.source.messageId ? (
            <>
              Chat message <code>{detail.source.messageId}</code>
              {detail.source.runId && (
                <>
                  {" "}
                  of run <code>{detail.source.runId}</code>
                </>
              )}
            </>
          ) : (
            <>
              Document <code>{detail.source.documentId}</code> at revision{" "}
              <code>{detail.source.sha256?.slice(0, 12)}</code>
            </>
          )}
        </dd>
        <dt>Destination</dt>
        <dd>
          <code>
            <Revealed text={target.path} />
          </code>{" "}
          ·{" "}
          {target.mode === "create"
            ? "new document"
            : target.mode === "append"
              ? "appended"
              : "replaces a passage"}
          {target.expectedRevision && (
            <>
              {" "}
              · written against revision{" "}
              <code>{target.expectedRevision.slice(0, 12)}</code>
            </>
          )}
        </dd>
        <dt>Visible to</dt>
        <dd>
          {target.scope === "owner" ? SHARED_NOTICE : "This project only."}
        </dd>
        {detail.reason && (
          <>
            <dt>Reason given</dt>
            <dd>
              <Revealed text={detail.reason} />
            </dd>
          </>
        )}
      </dl>
      {detail.automatic && open && (
        <p role="note">
          You changed the research document, so the app did not write this
          update. Approving replaces the whole text, your edits included. They
          stay in the document’s history.
        </p>
      )}
      {state === "conflicted" &&
        detail.events.at(-1)?.note === "path_taken" && (
          <p role="note">
            A document is already at this path and was not recorded as written
            by this proposal. It was left unchanged. Open it: if it already has
            this text, reject this proposal; otherwise choose another path.
          </p>
        )}
      {state === "conflicted" &&
        detail.events.at(-1)?.note === "created_moved" && (
          <p role="note">
            The document this created has since been moved or renamed. Nothing
            more was written.
          </p>
        )}
      {state === "rejected" && detail.leftBehind && (
        <p role="note">
          {target.mode === "create" ? (
            <>
              A file at{" "}
              <code>
                <Revealed text={target.path} />
              </code>
            </>
          ) : (
            "The destination document"
          )}{" "}
          holds this text. Rejecting did not remove it.
        </p>
      )}
      {detail.alreadyPresent && (
        <p role="note">The destination already contains this exact text.</p>
      )}
      <h3>Exact text</h3>
      <pre className="search-passage" aria-label="Exact text" tabIndex={0}>
        <Revealed text={detail.text} />
      </pre>
      {target.passage !== null && (
        <>
          <h3>Passage replaced</h3>
          <pre className="search-passage" tabIndex={0}>
            <Revealed text={target.passage} />
          </pre>
        </>
      )}
      <h3>Before</h3>
      <pre className="search-passage" aria-label="Before" tabIndex={0}>
        <Revealed
          text={
            target.mode === "create"
              ? "(no document)"
              : (before ?? "(not available)")
          }
        />
      </pre>
      <h3>After</h3>
      <pre className="search-passage" aria-label="After" tabIndex={0}>
        <Revealed text={after ?? "(not available)"} />
      </pre>

      {state !== "rejected" && state !== "undone" && (
        <div className="proposal-form">
          {(open || state === "approved") && (
            <label>
              Decision reason
              <input
                maxLength={1000}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
          )}
          <div className="onboarding-actions">
            {state === "proposed" &&
              button("approve", "Approve and apply", blocked !== "")}
            {state === "approved" && button("apply", "Retry writing")}
            {open &&
              button(
                "edit",
                state === "conflicted" || detail.targetChanged
                  ? "Review against the current document"
                  : "Edit",
              )}
            {(open || state === "approved") && button("reject", "Reject")}
            {state === "applied" && button("undo", "Undo", detail.laterChanged)}
          </div>
          {state === "proposed" && blocked && <p role="note">{blocked}</p>}
          {state === "approved" && (
            <p role="note">
              You approved this, but there is no record that it was written.
              Retrying checks first and cannot write it twice.
            </p>
          )}
          {state === "applied" && detail.laterChanged && (
            <p role="note">
              This was written and the document changed afterwards, so it cannot
              be undone here. Edit it on the Documents page.
            </p>
          )}
          {state === "applied" && !detail.laterChanged && (
            <p role="note">
              Undo works only while the document is as this change left it.
              {target.mode === "create" &&
                " It excludes the new document; no file is deleted."}
            </p>
          )}
        </div>
      )}

      {detail.events.length > 0 && (
        <>
          <h3>Decisions</h3>
          <ul className="document-list">
            {detail.events.map((event, index) => (
              <li key={index}>
                {eventLabels[event.type]} (version {event.version}),{" "}
                {new Date(event.at).toLocaleString()}
                {event.note &&
                  (event.type === "approved" || event.type === "rejected") &&
                  `: ${event.note}`}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
