"use client";

import { CircleStop, Download } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { chatRequest, requestErrorText } from "../../../src/chat/client";
import type { BrowserEvent } from "../../../src/chat/projection";
import {
  activityText,
  approvalOutcomeText,
  interruptCauseText,
  isTerminal,
  openApprovals,
  runStateLabels,
  sideEffectsText,
  usageSummary,
  waitingRunText,
  type ChatApproval,
  type ChatRun,
} from "../../../src/chat/view";
import {
  addToTimeline,
  conversationUrl,
  durationText,
  elapsed,
  emptyTimeline,
  failureText,
  versionText,
} from "../../../src/history/view";
import { ContextUsed } from "../../chat/context-used";
import { ApprovalPrompt, ToolList, useRunStream } from "../../chat/run-block";
import { Markdown } from "../../markdown";
import { approvalsChanged } from "../../pending-count";
import { useHistory } from "../../use-history";

type Detail = {
  run: ChatRun & {
    billingMode: string;
    agentVersionId: string;
    skillVersionIds: string[];
    policyVersionId: string;
    conversationTitle: string | null;
  };
  approvals: ChatApproval[];
};

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

const time = (value: string | null, missing: string) =>
  value ? dateFormat.format(new Date(value)) : missing;

export function RunDetail({
  project,
  runId,
  providers,
}: {
  project: string;
  runId: string;
  providers: Record<string, string>;
}) {
  const { state, reload, refresh } = useHistory<Detail>(
    `/api/history/runs/${runId}`,
  );
  if (state.status === "loading")
    return (
      <p className="history-page" role="status">
        Loading run…
      </p>
    );
  if (state.status === "error")
    return (
      <div className="history-page" role="alert">
        <p>{state.message}</p>
        <button
          type="button"
          className="link-button"
          onClick={() => void reload()}
        >
          Retry
        </button>{" "}
        <a className="provider-link" href={`/runs?project=${project}`}>
          All runs
        </a>
      </div>
    );
  return (
    <RunView
      project={project}
      detail={state.data}
      stale={state.stale}
      providers={providers}
      reload={reload}
      refresh={refresh}
    />
  );
}

function RunView({
  project,
  detail: { run, approvals },
  stale,
  providers,
  reload,
  refresh,
}: {
  project: string;
  detail: Detail;
  stale: string;
  providers: Record<string, string>;
  reload: () => Promise<void>;
  refresh: () => Promise<void>;
}) {
  const [timeline, setTimeline] = useState(emptyTimeline);
  const onEvent = useCallback(
    (event: BrowserEvent) =>
      setTimeline((current) => addToTimeline(current, event)),
    [],
  );
  const { activity, connection, ended, retry } = useRunStream(
    run.id,
    true,
    onEvent,
  );
  const [announcement, setAnnouncement] = useState("");
  const [stopRequested, setStopRequested] = useState(false);
  const [stopMessage, setStopMessage] = useState("");

  const open = openApprovals(activity, ended !== null || isTerminal(run.state));
  const current =
    ended?.state ??
    (isTerminal(run.state)
      ? run.state
      : open.length > 0
        ? "awaiting_approval"
        : activity.lastSeq > 0
          ? "running"
          : run.state);
  const terminal = isTerminal(current);
  const stopping = run.stopping || stopRequested;

  // Read what was stored when the run ends or its approvals change.
  const resolved = activity.approvals.filter((a) => a.outcome !== null).length;
  useEffect(() => {
    if (ended || activity.approvals.length > 0) {
      void reload();
      window.dispatchEvent(new Event(approvalsChanged));
    }
  }, [ended, activity.approvals.length, resolved, reload]);
  // A queued run has no events to announce its start.
  useEffect(() => {
    if (terminal) return;
    const timer = setInterval(() => void refresh(), 3_000);
    return () => clearInterval(timer);
  }, [terminal, refresh]);

  async function stop() {
    setStopRequested(true);
    setStopMessage("");
    const result = await chatRequest<{ status: string }>(
      "POST",
      `/api/runs/${run.id}/cancel`,
    );
    if (!result.ok) {
      setStopRequested(false);
      setStopMessage(requestErrorText(result));
      return;
    }
    setStopMessage("Stop recorded.");
    void reload();
  }

  const usage = usageSummary(
    activity.terminal ? activity.usage : (run.usage ?? activity.usage),
  );
  const failure =
    activity.terminal?.type === "run.failed"
      ? activity.terminal.error
      : run.error;
  const sideEffects = sideEffectsText(
    activity.terminal && activity.terminal.type !== "run.completed"
      ? activity.terminal.sideEffects
      : run.sideEffects,
  );
  const cause =
    activity.terminal?.type === "run.interrupted"
      ? activity.terminal.cause
      : run.interruptCause;
  const toStart = elapsed(run.createdAt, run.startedAt);
  const toEnd = elapsed(run.createdAt, run.endedAt);
  const text = activityText(activity);
  const conversation = run.conversationId
    ? conversationUrl(project, run.conversationId, run.branchId)
    : null;
  const facts: [string, string][] = [
    ["Provider", providers[run.providerId] ?? run.providerId],
    ["Model", activity.modelId ?? run.modelId ?? "Provider default"],
    ["Billing mode", run.billingMode],
    ["Agent version", versionText(run.agentVersionId)],
    ["Skill versions", run.skillVersionIds.join(", ") || "None"],
    ["Policy version", versionText(run.policyVersionId)],
    ["Queued", time(run.createdAt, "")],
    ["Started", time(run.startedAt, "Not started")],
    ["Ended", time(run.endedAt, "Not ended")],
    [
      "Queued to start",
      toStart === null ? "Not started" : durationText(toStart),
    ],
    ["Queued to end", toEnd === null ? "Not ended" : durationText(toEnd)],
    ["Usage", `${usage.tokens} · ${usage.cost}`],
  ];

  return (
    <div className="history-page">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      <div className="page-heading">
        <h1>Run of {time(run.createdAt, "")}</h1>
        <p>
          <span className="run-state" data-state={current}>
            {stopping && !terminal ? "Stopping…" : runStateLabels[current]}
          </span>
        </p>
      </div>
      <div className="history-actions">
        <a className="provider-link" href={`/runs?project=${project}`}>
          All runs
        </a>
        {conversation && (
          <a className="provider-link" href={conversation}>
            Open conversation: {run.conversationTitle ?? "Conversation"}
          </a>
        )}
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
      </div>
      <p className="form-message" role="status">
        {stopMessage || stale}
      </p>
      {run.state === "queued" && run.waitsForProject && (
        <p>{waitingRunText(run.waitsForProject)}</p>
      )}

      <dl className="history-facts panel">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>

      {terminal && current !== "succeeded" && (
        <section className="run-notice" aria-label="Outcome">
          <div>
            {current === "failed" && failure ? (
              <>
                <p>
                  Error category: <code>{failure.code}</code>
                </p>
                <p>{failureText(failure)}</p>
              </>
            ) : (
              <p>{interruptCauseText(cause, current, activity.approvals)}</p>
            )}
            <p>Side effects: {sideEffects ?? "Not recorded."}</p>
            {run.reconciliation && (
              <p>FounderOS settled this run itself after it lost contact.</p>
            )}
          </div>
        </section>
      )}

      <section aria-labelledby="run-approvals">
        <h2 id="run-approvals">Approvals</h2>
        {open.map((approval) => (
          <ApprovalPrompt
            key={approval.approvalId}
            approval={approval}
            runId={run.id}
            announce={setAnnouncement}
          />
        ))}
        {approvals.length === 0 ? (
          <p>No approvals were requested.</p>
        ) : (
          <ul role="list">
            {approvals.map((approval) => (
              <li key={approval.id}>
                {approval.summary}:{" "}
                <strong>
                  {approval.state === "pending"
                    ? "Waiting for a decision"
                    : approvalOutcomeText(approval.state)}
                </strong>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="run-tools">
        <h2 id="run-tools">Tools</h2>
        {activity.tools.length === 0 ? (
          <p>No tool activity.</p>
        ) : (
          <ToolList tools={activity.tools} />
        )}
      </section>

      <section aria-labelledby="run-output">
        <h2 id="run-output">Reply</h2>
        {text ? <Markdown text={text} /> : <p>No reply text.</p>}
      </section>

      <section aria-labelledby="run-context">
        <h2 id="run-context">Context</h2>
        <ContextUsed
          run={run}
          projectId={project}
          terminal={terminal}
          {...(conversation
            ? { onRerun: () => window.location.assign(conversation) }
            : {})}
        />
      </section>

      <section aria-labelledby="run-timeline">
        <h2 id="run-timeline">Timeline</h2>
        {connection === "connecting" || connection === "reconnecting" ? (
          <p role="status">
            {connection === "connecting"
              ? "Connecting to the run…"
              : "Connection lost. Reconnecting…"}
          </p>
        ) : null}
        {connection === "error" && (
          <p role="alert">
            The events could not be read. The run is not affected.{" "}
            <button type="button" className="link-button" onClick={retry}>
              Reconnect
            </button>
          </p>
        )}
        {timeline.entries.length === 0 ? (
          <p>No events stored.</p>
        ) : (
          <ol className="history-list">
            {timeline.entries.map((entry) => (
              <li key={entry.seq}>
                <time dateTime={entry.timestamp}>
                  {time(entry.timestamp, "")}
                </time>{" "}
                <strong>{entry.title}</strong>
                {entry.detail && <p>{entry.detail}</p>}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section aria-labelledby="run-export">
        <h2 id="run-export">Export</h2>
        <p>
          A JSON file with this run’s state, versions, timing, usage, context
          titles, approvals and events. The app leaves out provider session and
          request IDs, sign-in data and known local folders. Reply, tool and
          approval text is otherwise exported as it was written and can hold
          anything, including secrets or other paths, so read the file before
          sharing it. A file over 2 MiB is cut and says so.
        </p>
        <a
          className="secondary-button"
          href={`/api/history/runs/${run.id}/export?project=${project}`}
          download
        >
          <Download size={15} aria-hidden="true" /> Export JSON
        </a>
      </section>
    </div>
  );
}
