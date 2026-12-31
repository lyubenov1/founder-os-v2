"use client";

import {
  CircleStop,
  GitBranch,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import {
  approvalDenyOnlyReason,
  type ApprovalDenyOnlyReason,
} from "@founderos/providers/approval-preview";
import { useEffect, useRef, useState } from "react";
import { Markdown } from "../markdown";
import { approvalsChanged } from "../pending-count";
import { ContextUsed } from "./context-used";
import {
  chatRequest,
  requestErrorText,
  scopedPath,
} from "../../src/chat/client";
import type { BrowserEvent } from "../../src/chat/projection";
import { createThrottle } from "../../src/chat/throttle";
import { failureText } from "../../src/history/view";
import {
  activityText,
  applyEvent,
  approvalOutcomeText,
  decisionErrorText,
  emptyActivity,
  interruptCauseText,
  isFailClosedWarning,
  isTerminal,
  openApprovals,
  runStateLabels,
  sideEffectsText,
  waitingRunText,
  usageSummary,
  type ApprovalActivity,
  type ChatMessage,
  type ChatRun,
  type RunActivity,
  type RunState,
  type ToolActivity,
} from "../../src/chat/view";

type Connection =
  "idle" | "connecting" | "live" | "reconnecting" | "ended" | "error";

/**
 * Follows a run's server-sent event stream. The stream replays from the
 * first event, so the text and tools are rebuilt the same way after a
 * refresh. The browser's own reconnect sends Last-Event-ID, and events
 * already applied are ignored. Closing the stream never affects the run.
 */
export function useRunStream(
  runId: string,
  enabled: boolean,
  /** Sees every event, including replays. Must be stable across renders. */
  onEvent?: (event: BrowserEvent) => void,
) {
  const [activity, setActivity] = useState<RunActivity>(() =>
    emptyActivity(runId),
  );
  const [connection, setConnection] = useState<Connection>("idle");
  const [ended, setEnded] = useState<{
    state: RunState;
    lastSeq: number;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    setActivity(emptyActivity(runId));
    setEnded(null);
    setConnection("connecting");
    const source = new EventSource(
      scopedPath(`/api/runs/${encodeURIComponent(runId)}/events`),
    );
    source.onopen = () => setConnection("live");
    source.addEventListener("run_event", (message) => {
      const event = JSON.parse(
        (message as MessageEvent<string>).data,
      ) as BrowserEvent;
      setActivity((current) => applyEvent(current, event));
      onEvent?.(event);
    });
    source.addEventListener("end", (message) => {
      source.close();
      setEnded(
        JSON.parse((message as MessageEvent<string>).data) as {
          state: RunState;
          lastSeq: number;
        },
      );
      setConnection("ended");
    });
    source.addEventListener("stream_error", () => {
      source.close();
      setConnection("error");
    });
    source.onerror = () => {
      // EventSource retries by itself unless the server refused the stream.
      setConnection(
        source.readyState === EventSource.CLOSED ? "error" : "reconnecting",
      );
    };
    return () => source.close();
  }, [runId, enabled, attempt, onEvent]);

  return {
    activity,
    connection,
    ended,
    retry: () => setAttempt((count) => count + 1),
  };
}

/**
 * The text of a reply that is still streaming, refreshed at intervals so that
 * it is not parsed again for every delta. Once the reply ends it passes through.
 */
function useThrottled(value: string, live: boolean) {
  const [shown, setShown] = useState(value);
  const [throttle] = useState(() => createThrottle(setShown));
  useEffect(() => {
    if (live) throttle.push(value);
    else throttle.cancel();
  }, [value, live, throttle]);
  useEffect(() => () => throttle.cancel(), [throttle]);
  return live ? shown : value;
}

const toolStates: Record<ToolActivity["state"], string> = {
  requested: "Requested",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
};

function kindLabel(kind: string) {
  const text = kind.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

const changeLabels = {
  add: "Add",
  update: "Change",
  delete: "Delete",
  move: "Move",
};

/** The action itself, as text only. Long content scrolls inside this box. */
export function ActionPreview({
  preview,
}: {
  preview: NonNullable<ApprovalActivity["preview"]>;
}) {
  return (
    <div
      className="approval-preview"
      role="group"
      aria-label="Action to approve"
      tabIndex={0}
    >
      {preview.kind === "command" ? (
        <dl>
          <dt>Command</dt>
          <dd>
            <pre>{preview.command}</pre>
          </dd>
          <dt>Folder</dt>
          <dd>
            <pre>{preview.cwd}</pre>
          </dd>
        </dl>
      ) : (
        <>
          {preview.truncated && <p>Some changes are longer than shown here.</p>}
          <ul role="list">
            {preview.files.map((file) => (
              <li key={file.path}>
                {file.movePath === null ? (
                  <p className="approval-file">
                    <strong>{changeLabels[file.change]}</strong> {file.path}
                  </p>
                ) : (
                  // Apart and labelled: a name can hold an arrow itself.
                  <>
                    <strong>{changeLabels[file.change]}</strong>
                    <dl>
                      <dt>From</dt>
                      <dd className="approval-file">{file.path}</dd>
                      <dt>To</dt>
                      <dd className="approval-file">{file.movePath}</dd>
                    </dl>
                  </>
                )}
                <p>
                  {file.addedLines} lines added, {file.removedLines} removed
                </p>
                {file.excerpt !== null && <pre>{file.excerpt}</pre>}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** How often, and how many times, the page asks whether an assessment is saved. */
const SAVE_CHECK_MS = 1_500;
const SAVE_CHECKS = 10;
/** Every save is a proposal for a moment; one that stays so waits for review. */
const PROPOSED_CHECKS = 3;

/** Where the assessment of a research run was saved, shortly after its end. */
function SavedResearch({
  run: { saved },
  projectId,
  onCheck,
}: {
  run: ChatRun;
  projectId: string;
  /** Reads the conversation again. */
  onCheck: () => void;
}) {
  const [checks, setChecks] = useState(0);
  const proposed = saved?.state === "proposed";
  const waiting =
    (!saved || proposed || saved.state === "approved") && checks < SAVE_CHECKS;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      setChecks((count) => count + 1);
      onCheck();
    }, SAVE_CHECK_MS);
    return () => clearTimeout(timer);
  }, [waiting, checks, onCheck]);
  if (waiting && !(proposed && checks >= PROPOSED_CHECKS))
    return <p>Saving the assessment…</p>;
  const query = new URLSearchParams({ project: projectId });
  if (saved?.state === "applied" && saved.documentId) {
    query.set("document", saved.documentId);
    return (
      <p>
        Saved in this project’s{" "}
        <a className="provider-link" href={`/documents?${query}`}>
          research assessment
        </a>
        . Later messages use it.
      </p>
    );
  }
  const review = (
    <a className="provider-link" href={`/memory?${query}`}>
      Memory
    </a>
  );
  if (saved?.state === "applied")
    return <p>You edited this assessment before it was saved. See {review}.</p>;
  if (saved?.state === "undone" || saved?.state === "rejected")
    return (
      <p>This assessment is not in the research document. See {review}.</p>
    );
  if (saved && saved.state !== "approved")
    return (
      <p>
        Not saved over your edits of the research document. Review the update in{" "}
        {review}.
      </p>
    );
  return (
    <p>
      The assessment is not saved as a document. The app tries again after the
      next research and when the worker starts.
    </p>
  );
}

/** Why Approve is unavailable, in words. */
const denyOnlyText: Record<ApprovalDenyOnlyReason, string> = {
  no_preview: "the action cannot be shown in full and safely.",
  cut: "a change is longer than shown here.",
  empty:
    "a change has no content, and an empty file looks the same as missing content.",
  binary: "a change is to a binary file, which cannot be shown.",
  mode: "a change sets a file mode, which is not shown.",
  unknown_field: "the provider sent details of a change that are not shown.",
  move: "a file is moved, and it is not known whether that replaces an existing file.",
  unjudged: "this request was recorded before complete previews were checked.",
};

export function ApprovalPrompt({
  approval,
  runId,
  announce,
  onDecided,
}: {
  approval: ApprovalActivity;
  runId: string;
  announce: (text: string) => void;
  onDecided?: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [pending, setPending] = useState<"approve_once" | "deny" | null>(null);
  const [recorded, setRecorded] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const headingId = `approval-${approval.approvalId}`;

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  const parsedExpiry = approval.expiresAt ? new Date(approval.expiresAt) : null;
  // An unreadable expiry is shown as missing, never as a time.
  const expiresAt =
    parsedExpiry && !Number.isNaN(parsedExpiry.getTime()) ? parsedExpiry : null;
  const expired = expiresAt !== null && expiresAt.getTime() <= now;
  const minutesLeft = expiresAt
    ? Math.max(0, Math.ceil((expiresAt.getTime() - now) / 60_000))
    : null;

  async function decide(decision: "approve_once" | "deny") {
    setPending(decision);
    setMessage("");
    const result = await chatRequest<unknown>(
      "POST",
      `/api/approvals/${encodeURIComponent(approval.approvalId)}/decision`,
      { runId, actionHash: approval.actionHash, decision },
    );
    setPending(null);
    if (result.ok) {
      const text = decision === "deny" ? "Denied" : "Approved once";
      setRecorded(text);
      announce(`${text}. Waiting for the run to continue.`);
      window.dispatchEvent(new Event(approvalsChanged));
      onDecided?.();
      return;
    }
    setMessage(
      result.status === 409
        ? decisionErrorText(result.code)
        : requestErrorText(result),
    );
  }

  const disabled = pending !== null || recorded !== null || expired;
  const denyOnly = approvalDenyOnlyReason(approval.preview);
  return (
    <section className="approval-prompt" aria-labelledby={headingId}>
      <div className="approval-heading">
        <ShieldAlert size={16} aria-hidden="true" />
        <h4 id={headingId}>Approval needed · {kindLabel(approval.kind)}</h4>
      </div>
      <p className="approval-summary">{approval.summary}</p>
      {approval.preview && <ActionPreview preview={approval.preview} />}
      <dl className="approval-facts">
        <div>
          <dt>Action ID</dt>
          <dd>
            <code title={approval.actionHash}>
              {approval.actionHash.slice(0, 12)}
            </code>
          </dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>
            {expiresAt ? (
              <time dateTime={expiresAt.toISOString()}>
                {expired
                  ? "Expired"
                  : `${timeFormat.format(expiresAt)} (in ${minutesLeft} min)`}
              </time>
            ) : (
              "No expiry reported"
            )}
          </dd>
        </div>
      </dl>
      <p className="approval-note" id={`${headingId}-note`}>
        {denyOnly
          ? `Approve is unavailable: ${denyOnlyText[denyOnly]} You can only deny it.`
          : "Approving runs this exact action once. Anything else needs a new approval."}
      </p>
      <div className="approval-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={disabled}
          onClick={() => void decide("deny")}
        >
          {pending === "deny" ? "Denying…" : "Deny"}
        </button>
        <button
          type="button"
          className="primary-button"
          disabled={disabled || denyOnly !== null}
          aria-describedby={`${headingId}-note`}
          onClick={() => void decide("approve_once")}
        >
          {pending === "approve_once" ? "Approving…" : "Approve once"}
        </button>
      </div>
      <p className="form-message" role="status">
        {expired && !recorded
          ? "This approval expired. The action was not run."
          : recorded
            ? `${recorded}. Waiting for the run to continue.`
            : message}
      </p>
    </section>
  );
}

export function ToolList({ tools }: { tools: ToolActivity[] }) {
  return (
    <ul className="tool-list" role="list">
      {tools.map((tool) => (
        <li key={tool.toolCallId} data-state={tool.state}>
          <div className="tool-line">
            <Wrench size={14} aria-hidden="true" />
            <span className="tool-name">{tool.toolName}</span>
            <span className="tool-state">{toolStates[tool.state]}</span>
          </div>
          {tool.summary && <p>{tool.summary}</p>}
          {tool.result && <p className="tool-result">{tool.result}</p>}
          {tool.error && (
            <p className="tool-result">
              {tool.error.message}
              {tool.error.retryable ? " This can be retried." : ""}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

const connectionText: Partial<Record<Connection, string>> = {
  connecting: "Connecting to the run…",
  reconnecting: "Connection lost. Reconnecting…",
};

/** An assistant reply and the run that writes it. */
export function RunBlock({
  run,
  message,
  providerName,
  onEnded,
  onBranch,
  branching,
  announce,
  projectId,
}: {
  run: ChatRun;
  projectId: string;
  message: ChatMessage;
  providerName: string;
  /** The run ended: reload the branch to read what was stored. */
  onEnded: () => void;
  onBranch: (messageId: string) => void;
  branching: boolean;
  announce: (text: string) => void;
}) {
  const live = !isTerminal(run.state);
  const [showActivity, setShowActivity] = useState(false);
  // A failed or interrupted run may carry warnings (such as a fail-closed
  // approval stop) that only its events hold, so its activity loads at once.
  const replay =
    live ||
    showActivity ||
    run.state === "failed" ||
    run.state === "interrupted";
  const { activity, connection, ended, retry } = useRunStream(run.id, replay);
  const [stopRequested, setStopRequested] = useState(false);
  const [stopMessage, setStopMessage] = useState("");
  const reported = useRef(false);

  useEffect(() => {
    if (ended && live && !reported.current) {
      reported.current = true;
      announce(`Reply ${runStateLabels[ended.state].toLowerCase()}.`);
      onEnded();
    }
  }, [ended, live, onEnded, announce]);

  const open = openApprovals(activity, !live || ended !== null);
  const announcedApprovals = useRef(new Set<string>());
  useEffect(() => {
    for (const approval of open) {
      if (announcedApprovals.current.has(approval.approvalId)) continue;
      announcedApprovals.current.add(approval.approvalId);
      announce("The run is asking for your approval.");
    }
  }, [open, announce]);

  const state: RunState =
    ended?.state ??
    (!live
      ? run.state
      : open.length > 0
        ? "awaiting_approval"
        : activity.lastSeq > 0
          ? "running"
          : run.state);
  const terminal = isTerminal(state);
  const streamedText = activityText(activity);
  const text =
    !live || (terminal && !streamedText) ? message.content : streamedText;
  const shownText = useThrottled(text, !terminal);
  const stopping = run.stopping || stopRequested;
  const failClosed = activity.warnings.filter((warning) =>
    isFailClosedWarning(warning.code),
  );
  const otherWarnings = activity.warnings.filter(
    (warning) => !isFailClosedWarning(warning.code),
  );
  const usage = usageSummary(
    activity.terminal ? activity.usage : (run.usage ?? activity.usage),
  );
  const modelId = activity.modelId ?? run.modelId;
  const failure =
    activity.terminal?.type === "run.failed"
      ? activity.terminal.error
      : run.error;
  const interruptCause =
    activity.terminal?.type === "run.interrupted"
      ? activity.terminal.cause
      : run.interruptCause;
  const sideEffects = sideEffectsText(
    activity.terminal && activity.terminal.type !== "run.completed"
      ? activity.terminal.sideEffects
      : run.sideEffects,
  );

  async function stop() {
    setStopRequested(true);
    setStopMessage("");
    const result = await chatRequest<{ status: string }>(
      "POST",
      `/api/runs/${encodeURIComponent(run.id)}/cancel`,
    );
    if (!result.ok) {
      setStopRequested(false);
      setStopMessage(requestErrorText(result));
      return;
    }
    if (
      result.data.status === "cancelled" ||
      result.data.status === "already_ended"
    )
      onEnded();
    else announce("Stopping the run.");
  }

  return (
    <article
      className="chat-message"
      data-role="assistant"
      data-state={state}
      aria-labelledby={`message-${message.id}-label`}
      aria-busy={!terminal}
    >
      <header className="message-meta">
        <span className="message-author" id={`message-${message.id}-label`}>
          Assistant
        </span>
        <span className="run-state" data-state={state}>
          {stopping && !terminal ? "Stopping…" : runStateLabels[state]}
        </span>
        <span className="message-provider">
          {providerName}
          {modelId ? ` · ${modelId}` : " · provider default model"}
        </span>
      </header>

      {text ? (
        <Markdown text={shownText} />
      ) : open.length > 0 || activity.tools.length > 0 ? null : (
        <p className="message-placeholder">
          {state === "queued"
            ? run.waitsForProject
              ? waitingRunText(run.waitsForProject)
              : "Queued. Waiting for the background worker to start this run."
            : terminal
              ? "No reply text was written."
              : "Waiting for the first words…"}
        </p>
      )}

      {connectionText[connection] && !terminal && (
        <p className="run-connection" role="status">
          <RefreshCw size={13} aria-hidden="true" />
          {connectionText[connection]}
        </p>
      )}
      {connection === "error" && (
        <p className="run-connection">
          The live view stopped. The run itself is not affected. If your session
          ended, sign in again in another tab first.{" "}
          <button type="button" className="link-button" onClick={retry}>
            Reconnect
          </button>
        </p>
      )}

      {failClosed.map((warning, index) => (
        <div className="run-notice" data-tone="warning" key={`fc-${index}`}>
          <ShieldCheck size={16} aria-hidden="true" />
          <div>
            <strong>Stopped without approving anything</strong>
            <p>{warning.message}</p>
            <p className="notice-code">Reason code: {warning.code}</p>
          </div>
        </div>
      ))}
      {otherWarnings.map((warning, index) => (
        <div className="run-notice" key={`w-${index}`}>
          <div>
            <strong>Warning</strong>
            <p>{warning.message}</p>
          </div>
        </div>
      ))}

      {open.map((approval) => (
        <ApprovalPrompt
          key={approval.approvalId}
          approval={approval}
          runId={run.id}
          announce={announce}
        />
      ))}

      {activity.approvals
        .filter((approval) => !open.includes(approval))
        .map((approval) => (
          <p className="approval-resolved" key={approval.approvalId}>
            <ShieldCheck size={14} aria-hidden="true" />
            Approval for “{approval.summary}”:{" "}
            <strong>{approvalOutcomeText(approval.outcome)}</strong>
          </p>
        ))}

      {activity.tools.length > 0 && (
        <details className="tool-activity" open={!terminal}>
          <summary>Tool activity ({activity.tools.length})</summary>
          <ToolList tools={activity.tools} />
        </details>
      )}

      {terminal && state === "failed" && failure && (
        <div className="run-notice" data-tone="error">
          <div>
            <strong>The run failed</strong>
            <p>
              {failureText(failure)}
              {failure.retryable ? " You can send the message again." : ""}
            </p>
            {sideEffects && <p>{sideEffects}</p>}
          </div>
        </div>
      )}
      {terminal && (state === "cancelled" || state === "interrupted") && (
        <div className="run-notice">
          <div>
            <strong>
              {state === "cancelled" ? "Cancelled" : "Interrupted"}
            </strong>
            <p>
              {interruptCauseText(interruptCause, state, activity.approvals)}
              {text ? " The partial reply is kept." : ""}
            </p>
            {sideEffects && <p>{sideEffects}</p>}
            {run.reconciliation && <p>{run.reconciliation}</p>}
          </div>
        </div>
      )}

      {run.research && state === "succeeded" && (
        <SavedResearch run={run} projectId={projectId} onCheck={onEnded} />
      )}

      <ContextUsed
        run={run}
        projectId={projectId}
        terminal={terminal}
        onRerun={onEnded}
      />

      <footer className="message-footer">
        <span className="usage" title="Usage the provider reported">
          {usage.tokens} · {usage.cost}
        </span>
        <div className="message-actions">
          {!terminal && (
            <button
              type="button"
              className="secondary-button"
              disabled={stopping}
              onClick={() => void stop()}
            >
              <CircleStop size={15} aria-hidden="true" />
              {stopping ? "Stopping…" : "Stop"}
            </button>
          )}
          {terminal && !replay && (
            <button
              type="button"
              className="link-button"
              onClick={() => setShowActivity(true)}
            >
              Show activity
            </button>
          )}
          {terminal &&
            !live &&
            replay &&
            activity.lastSeq === 0 &&
            connection !== "error" && (
              <span className="usage">Loading activity…</span>
            )}
          {terminal &&
            !live &&
            replay &&
            connection === "ended" &&
            activity.tools.length === 0 &&
            activity.approvals.length === 0 && (
              <span className="usage">No tool activity</span>
            )}
          {terminal && (
            <button
              type="button"
              className="secondary-button"
              disabled={branching}
              onClick={() => onBranch(message.id)}
              aria-label="Branch from this reply"
            >
              <GitBranch size={15} aria-hidden="true" />
              Branch
            </button>
          )}
        </div>
        <p className="form-message" role="status">
          {stopMessage}
        </p>
      </footer>
    </article>
  );
}
