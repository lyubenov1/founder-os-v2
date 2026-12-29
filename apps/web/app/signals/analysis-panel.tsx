"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { chatRequest, requestErrorText } from "../../src/chat/client";
import type { ChatProviderOption } from "../../src/chat/provider-options";
import { documentRequest } from "../../src/documents/client";
import {
  label,
  signalErrorText,
  type Analyses,
  type Analysis,
  type Detail,
} from "../../src/signals/client";
import {
  ContextPicker,
  includedDocuments,
  noContextChoice,
  useContextChoice,
} from "../chat/context-picker";
import { DraftView } from "./analysis-draft";

const number = new Intl.NumberFormat();

/** Sends the signal to a model in a new chat, after showing what is sent. */
function StartForm({
  base,
  detail,
  providers,
  request,
  onStarted,
  onSend,
}: {
  base: string;
  detail: Detail;
  providers: ChatProviderOption[];
  request: Analyses["request"];
  /** Without an ID, an earlier request was started; the notice says so. */
  onStarted: (runId: string | null, notice?: string) => Promise<void>;
  /** A request is about to be sent. */
  onSend: () => void;
}) {
  const [providerId, setProviderId] = useState(
    () => providers.find((option) => option.selectable)?.providerId ?? "",
  );
  const [choice, setChoice] = useState(noContextChoice);
  const [refresh, setRefresh] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  /** Kept until an answer arrives, so sending again starts no second run. */
  const id = useRef<string>(undefined);
  const context = useContextChoice({
    projectId: detail.projectId,
    draft: detail.signal.id,
    choice,
    refresh: String(refresh),
  });
  const provider = providers.find((option) => option.providerId === providerId);
  const over = request.size > request.limit;

  async function start() {
    if (!context.settings) return;
    const { add, leaveOut } = context.choice;
    setSending(true);
    setError("");
    onSend();
    id.current ??= crypto.randomUUID();
    const result = await chatRequest<{ runId: string }>(
      "POST",
      `${base}/analyses?project=${detail.projectId}`,
      {
        id: id.current,
        providerId,
        context: {
          add,
          leaveOut,
          // The server refuses when it would send others than these.
          documents: includedDocuments(context.settings, context.choice),
        },
      },
    );
    if (result.ok) {
      id.current = undefined;
      await onStarted(result.data.runId);
    } else {
      const text = result.message ?? requestErrorText(result);
      setRefresh((count) => count + 1);
      if (result.code === "already_started") {
        id.current = undefined;
        await onStarted(null, text);
      } else setError(text);
    }
    setSending(false);
  }

  return (
    <form
      className="signal-form"
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      <label>
        Provider
        <select
          value={providerId}
          onChange={(event) => setProviderId(event.target.value)}
        >
          {!providers.some((option) => option.selectable) && (
            <option value="">No provider available</option>
          )}
          {providers.map((option) => (
            <option
              key={option.providerId}
              value={option.providerId}
              disabled={!option.selectable}
            >
              {option.displayName} · {option.status}
            </option>
          ))}
        </select>
      </label>
      {provider ? (
        <p>
          {provider.detail}
          {provider.billingMode && ` Billing: ${provider.billingMode}.`}
        </p>
      ) : (
        <p>
          No provider can be used now.{" "}
          <a className="provider-link" href="/settings#providers">
            See provider settings
          </a>
        </p>
      )}
      <p>
        {provider?.test
          ? "With a real provider, this would leave this Mac:"
          : "This leaves this Mac when you send it:"}{" "}
        the request below, with the whole signal, and the documents listed under
        Context. It starts a new chat in this project, with the same approvals
        and limits as any chat.
      </p>
      <ContextPicker
        settings={context.settings}
        error={context.error}
        choice={context.choice}
        locked={sending}
        overLimit="nothing can be sent until they fit."
        onChange={setChoice}
        onToggle={() => setRefresh((count) => count + 1)}
      />
      {context.error && (
        <button
          type="button"
          className="link-button"
          onClick={() => setRefresh((count) => count + 1)}
        >
          Load the context again
        </button>
      )}
      {context.note && <p role="alert">{context.note}</p>}
      <details>
        <summary>
          The request: {number.format(request.size)} of at most{" "}
          {number.format(request.limit)} characters
        </summary>
        <pre className="search-passage" tabIndex={0} aria-label="The request">
          {request.text}
        </pre>
      </details>
      {over && (
        <p role="alert">
          The request is too long by{" "}
          {number.format(request.size - request.limit)} characters, so it cannot
          be sent. It is never shortened for you.
        </p>
      )}
      <button
        type="submit"
        className="primary-button"
        disabled={
          sending ||
          over ||
          !provider?.selectable ||
          !context.settings ||
          context.error !== ""
        }
      >
        {sending ? "Sending…" : "Send for analysis"}
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

/** Analyses of the signal: start one, and read a finished reply as a draft. */
export function AnalysisPanel({
  base,
  detail,
  providers,
  busy,
  send,
}: {
  base: string;
  detail: Detail;
  providers: ChatProviderOption[];
  busy: boolean;
  send: (path: string, body: unknown, note: string) => Promise<string | null>;
}) {
  const query = `?project=${detail.projectId}`;
  const [overview, setOverview] = useState<Analyses | null>(null);
  const [failed, setFailed] = useState("");
  /** Shown outside the form, which closes once there is an analysis. */
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [chosen, setChosen] = useState<string | null>(null);
  const [shown, setShown] = useState<{
    runId: string;
    analysis: Analysis;
  } | null>(null);

  const load = useCallback(async () => {
    const result = await documentRequest<Analyses>(
      "GET",
      `${base}/analyses${query}`,
    );
    if (result.ok) {
      setOverview(result.data);
      setFailed("");
    } else setFailed(signalErrorText(result.error.code));
  }, [base, query]);

  useEffect(() => {
    // Loading sets state only after the request answers.
    void Promise.resolve().then(load);
  }, [load]);

  const run =
    overview?.runs.find((entry) => entry.runId === chosen) ??
    overview?.runs[0] ??
    null;
  const runId = run?.runId;

  // Reads the run until it has ended.
  useEffect(() => {
    if (!runId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const result = await documentRequest<Analysis>(
        "GET",
        `${base}/analyses/${runId}${query}`,
      );
      if (!current) return;
      if (result.ok) {
        setShown({ runId, analysis: result.data });
        setFailed("");
        if (result.data.ended) return;
      } else {
        setFailed(signalErrorText(result.error.code));
        if (result.error.code !== "unavailable") return;
      }
      timer = setTimeout(() => void read(), 2_000);
    };
    void read();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [base, query, runId, attempt]);

  const analysis = shown && shown.runId === runId ? shown.analysis : null;

  return (
    <section
      className="panel detail-panel"
      aria-labelledby="analysis-heading"
      data-draft={analysis?.draft ? "" : undefined}
    >
      <h2 id="analysis-heading">Analysis</h2>
      <p>
        A model can draft claims, an assessment and insights from this text.
        Nothing is checked against outside sources, and nothing is stored in the
        signal until you save it.
      </p>
      {failed && (
        <p role="alert">
          {failed}{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              void load();
              setAttempt((count) => count + 1);
            }}
          >
            Retry
          </button>
        </p>
      )}
      {overview && (
        <details open={run === null}>
          <summary>{run ? "Start another analysis" : "Start one"}</summary>
          <StartForm
            base={base}
            detail={detail}
            providers={providers}
            request={overview.request}
            onSend={() => setNotice("")}
            onStarted={async (started, text = "") => {
              setNotice(text);
              await load();
              if (started) setChosen(started);
            }}
          />
        </details>
      )}
      {notice && <p role="alert">{notice}</p>}
      {overview && run && (
        <>
          {overview.runs.length > 1 && (
            <label>
              Analysis{" "}
              <select
                value={run.runId}
                onChange={(event) => setChosen(event.target.value)}
              >
                {overview.runs.map((entry) => (
                  <option key={entry.runId} value={entry.runId}>
                    {new Date(entry.createdAt).toLocaleString()} ·{" "}
                    {label(
                      analysis && entry === run ? analysis.state : entry.state,
                    )}
                  </option>
                ))}
              </select>
            </label>
          )}
          <p>
            <a
              className="provider-link"
              href={`/chat/${run.conversationId}${query}`}
            >
              {analysis?.ended
                ? "Open the chat with the full reply"
                : "Open the chat"}
            </a>
            {run.providerId === "fixture" &&
              " · scripted test reply, not a real analysis"}
          </p>
          <p role="status">
            {!analysis
              ? "Loading…"
              : analysis.state === "queued"
                ? "Queued. Waiting for the background worker."
                : !analysis.ended
                  ? `The analysis is ${label(analysis.state)}. You can leave this page; it goes on.`
                  : analysis.state !== "succeeded"
                    ? `This analysis ended without a complete reply (${label(analysis.state)}), so there is no draft. The chat shows what happened.`
                    : analysis.draft
                      ? "The draft is ready."
                      : "The reply is incomplete or not in the expected form, so there is no draft. Nothing was stored. You can read the reply in the chat, or start another analysis."}
          </p>
          {analysis?.draft && (
            <DraftView
              key={run.runId}
              runId={run.runId}
              draft={analysis.draft}
              detail={detail}
              busy={busy}
              send={send}
            />
          )}
        </>
      )}
    </section>
  );
}
