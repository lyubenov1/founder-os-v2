import { useState } from "react";
import { chatRequest, requestErrorText } from "../../src/chat/client";
import type { ChatRun } from "../../src/chat/view";

const omitted = {
  owner: "you left it out",
  limit: "it did not fit the limit",
  unavailable: "it was not available",
};

const automatic = {
  record: "added by the app: this project's research",
  match: "added by the app: it matches your message",
};

const withheld = {
  excluded: "it was excluded",
  conflict: "it is in conflict",
  missing: "its file is missing",
  unavailable: "it is no longer available",
  unreadable: "its revision could not be read",
};

const problems: Record<string, string> = {
  missing: "file missing: it will be left out",
  excluded: "excluded: it will be left out",
  unavailable: "not available: it will be left out",
  changed: "changed since: the earlier revision will be used",
  added: "a new constraint: it will be included",
  limit: "no longer fits the limit: it will be left out",
};

type Problem = {
  documentId: string;
  title: string;
  problem: string;
};

/** The documents a run was given, and running it again with them. */
export function ContextUsed({
  run,
  projectId,
  terminal,
  onRerun,
}: {
  run: ChatRun;
  projectId: string;
  terminal: boolean;
  /** Absent where no new turn may start. */
  onRerun?: () => void;
}) {
  const [found, setFound] = useState<Problem[] | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const context = run.context;

  async function rerun(confirmed: string[]) {
    setBusy(true);
    setMessage("");
    const result = await chatRequest<{ runId: string }>(
      "POST",
      `/api/runs/${encodeURIComponent(run.id)}/rerun`,
      { confirmed },
    );
    setBusy(false);
    if (result.ok) {
      setFound(null);
      onRerun?.();
    } else if (result.code === "context_changed") {
      setFound(result.problems as Problem[]);
    } else setMessage(result.message ?? requestErrorText(result));
  }

  return (
    <div className="context-used">
      <details className="sent-history">
        <summary>Context used</summary>
        {!context ? (
          <p>Not recorded.</p>
        ) : (
          <>
            {context.items.length === 0 ? (
              <p>No documents were included.</p>
            ) : (
              <ul role="list">
                {context.items.map((item) => (
                  <li key={item.documentId}>
                    <a
                      href={`/documents?project=${projectId}&document=${item.documentId}&revision=${item.revision}`}
                    >
                      {item.title}
                    </a>{" "}
                    · {item.role} · revision {item.revision}
                    {item.automatic && ` · ${automatic[item.automatic]}`}
                    {item.withheld
                      ? ` · withheld, not sent: ${withheld[item.withheld]}`
                      : context.checked && !context.sentCount && " · not sent"}
                  </li>
                ))}
              </ul>
            )}
            {!context.checked && context.items.length > 0 && (
              <p>Not yet checked by the worker.</p>
            )}
            {context.omitted.length > 0 && (
              <ul role="list" aria-label="Left out">
                {context.omitted.map((item) => (
                  <li key={item.documentId}>
                    Left out: {item.title} ({item.role}), {omitted[item.reason]}
                  </li>
                ))}
              </ul>
            )}
            {context.unmatched > 0 && (
              <p>
                {context.unmatched === 1
                  ? "1 other document of this project did not match your message."
                  : `${context.unmatched} other documents of this project did not match your message.`}
              </p>
            )}
            {context.changes.length > 0 && (
              <>
                <p>Changed since this run:</p>
                <ul role="list">
                  {context.changes.map((change) => (
                    <li key={change}>{change}</li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </details>
      {terminal && context && onRerun && (
        <button
          type="button"
          className="link-button"
          disabled={busy}
          onClick={() => void rerun([])}
        >
          Run again
        </button>
      )}
      {found && (
        <div className="run-notice" data-tone="warning">
          <div>
            <strong>The context has changed</strong>
            <ul role="list">
              {found.map((item) => (
                <li key={`${item.documentId}:${item.problem}`}>
                  {item.title}: {problems[item.problem]}
                </li>
              ))}
            </ul>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() =>
                void rerun(
                  found.map((item) => `${item.documentId}:${item.problem}`),
                )
              }
            >
              Run again anyway
            </button>{" "}
            <button
              type="button"
              className="link-button"
              onClick={() => setFound(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      <p className="form-message" role="status">
        {message}
      </p>
    </div>
  );
}
