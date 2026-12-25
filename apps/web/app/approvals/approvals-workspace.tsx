"use client";

import { useRef, useState } from "react";
import type { ChatApproval } from "../../src/chat/view";
import {
  carriedOutText,
  conversationUrl,
  pastDecisionText,
} from "../../src/history/view";
import { ApprovalPrompt } from "../chat/run-block";
import { useHistory } from "../use-history";

type Item = ChatApproval & {
  conversationId: string | null;
  branchId: string | null;
  conversationTitle: string | null;
  decision: "approved" | "denied" | null;
  decidedAt: string | null;
};

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

const at = (value: string) => dateFormat.format(new Date(value));

function Links({ item, project }: { item: Item; project: string }) {
  return (
    <p className="history-line">
      <a
        className="provider-link"
        href={`/runs/${item.runId}?project=${project}`}
      >
        View run
      </a>
      {item.conversationId && (
        <a
          className="provider-link"
          href={conversationUrl(project, item.conversationId, item.branchId)}
        >
          {item.conversationTitle ?? "Conversation"}
        </a>
      )}
    </p>
  );
}

export function ApprovalsWorkspace({
  project,
  before,
}: {
  project: string;
  before: string;
}) {
  const { state, reload } = useHistory<{
    pending: Item[];
    morePending: boolean;
    past: Item[];
    next: string | null;
  }>(
    `/api/history/approvals${before ? `?before=${encodeURIComponent(before)}` : ""}`,
    3_000,
  );
  const [announcement, setAnnouncement] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);

  function decided() {
    // The decided card goes away: keep the keyboard on the list it was in.
    heading.current?.focus();
    void reload();
  }

  return (
    <div className="history-page">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      <div className="page-heading">
        <h1>Approvals</h1>
        <p>
          Actions that runs of this project asked to take. Each is decided one
          at a time.
        </p>
      </div>
      {state.status === "loading" && <p role="status">Loading approvals…</p>}
      {state.status === "error" && (
        <div role="alert">
          <p>{state.message}</p>
          <button
            type="button"
            className="link-button"
            onClick={() => void reload()}
          >
            Retry
          </button>
        </div>
      )}
      {state.status === "ready" && (
        <>
          <p className="form-message" role="status">
            {state.stale}
          </p>
          <section aria-labelledby="pending-title">
            <h2 id="pending-title" ref={heading} tabIndex={-1}>
              Pending
            </h2>
            {state.data.pending.length === 0 ? (
              <p>Nothing is waiting for a decision.</p>
            ) : (
              <ul className="history-list" role="list" aria-label="Pending">
                {state.data.pending.map((item) => (
                  <li key={item.id} className="panel">
                    <h3>Requested {at(item.requestedAt)}</h3>
                    <Links item={item} project={project} />
                    <ApprovalPrompt
                      approval={{
                        approvalId: item.id,
                        kind: item.kind,
                        summary: item.summary,
                        actionHash: item.actionHash,
                        preview: item.preview,
                        expiresAt: item.expiresAt,
                        outcome: null,
                      }}
                      runId={item.runId}
                      announce={setAnnouncement}
                      onDecided={decided}
                    />
                  </li>
                ))}
              </ul>
            )}
            {state.data.morePending && (
              <p>More are waiting than are shown here.</p>
            )}
          </section>
          <section aria-labelledby="past-title">
            <h2 id="past-title">Past</h2>
            {state.data.past.length === 0 ? (
              <p>No past approvals.</p>
            ) : (
              <ul className="history-list" role="list" aria-label="Past">
                {state.data.past.map((item) => (
                  <li key={item.id} className="panel">
                    <p>{item.summary}</p>
                    <dl className="history-facts">
                      <div>
                        <dt>Decision</dt>
                        <dd>{pastDecisionText(item.state, item.decision)}</dd>
                      </div>
                      <div>
                        <dt>Decided</dt>
                        <dd>
                          {item.decidedAt ? at(item.decidedAt) : "No decision"}
                        </dd>
                      </div>
                      <div>
                        <dt>Expiry</dt>
                        <dd>{at(item.expiresAt)}</dd>
                      </div>
                      <div>
                        <dt>Action</dt>
                        <dd>{carriedOutText(item.state)}</dd>
                      </div>
                    </dl>
                    <Links item={item} project={project} />
                  </li>
                ))}
              </ul>
            )}
            <nav className="history-paging" aria-label="Pages">
              {before && (
                <a
                  className="provider-link"
                  href={`/approvals?project=${project}`}
                >
                  Newest
                </a>
              )}
              {state.data.next && (
                <a
                  className="provider-link"
                  href={`/approvals?project=${project}&before=${encodeURIComponent(state.data.next)}`}
                >
                  Older
                </a>
              )}
            </nav>
          </section>
        </>
      )}
    </div>
  );
}
