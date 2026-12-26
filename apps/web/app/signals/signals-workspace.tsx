"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { documentRequest } from "../../src/documents/client";
import {
  label,
  listAddress,
  rangeText,
  signalErrorText,
  STATE_FILTERS,
  type InsightList,
  type ListView,
  type SignalList,
  type StateFilter,
} from "../../src/signals/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import { InsightItem } from "./insight-item";
import { useLinks } from "./linked-opportunities";
import { useProjects } from "../use-projects";

type Tab = ListView["tab"];

const EMPTY = {
  content: "",
  title: "",
  sourceUrl: "",
  author: "",
  publishedOn: "",
  question: "",
};

export function SignalsWorkspace({
  initialProjectId = "",
  initial,
}: {
  initialProjectId?: string;
  /** Read from the address, already checked. */
  initial: ListView;
}) {
  const { projects, projectId, setProjectId, projectsFailed, loadProjects } =
    useProjects(initialProjectId);
  const [tab, setTab] = useState<Tab>(initial.tab);
  const [form, setForm] = useState(EMPTY);
  const [state, setState] = useState<StateFilter>(initial.state);
  const [query, setQuery] = useState(initial.query);
  const [applied, setApplied] = useState({
    query: initial.query,
    offset: initial.offset,
  });
  const [signals, setSignals] = useState<SignalList | null>(null);
  const [insights, setInsights] = useState<InsightList | null>(null);
  const [message, setMessage] = useState("");
  const [listFailed, setListFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const linked = useLinks(tab === "insights" ? projectId : "");
  /** Answers to anything but the latest list request are dropped. */
  const latest = useRef(0);
  const optional = useRef<HTMLDetailsElement>(null);
  const leave = useUnsavedWarning(Object.values(form).some(Boolean));

  const load = useCallback(async () => {
    if (!projectId) return;
    const ticket = (latest.current += 1);
    setListFailed(false);
    const params = new URLSearchParams({
      project: projectId,
      q: applied.query,
      offset: String(applied.offset),
    });
    if (tab === "signals") params.set("state", state);
    const result = await documentRequest<SignalList & InsightList>(
      "GET",
      `/api/signals${tab === "insights" ? "/insights" : ""}?${params}`,
    );
    if (ticket !== latest.current) return;
    if (!result.ok) {
      // What was listed before may not match the filters now shown.
      setSignals(null);
      setInsights(null);
      setListFailed(true);
    } else if (tab === "signals") setSignals(result.data);
    else setInsights(result.data);
  }, [projectId, tab, state, applied]);

  useEffect(() => {
    // Loading sets state only after the request answers.
    void Promise.resolve().then(load);
  }, [load]);

  function reset() {
    latest.current += 1;
    setSignals(null);
    setInsights(null);
    setListFailed(false);
    setMessage("");
  }

  useEffect(() => {
    // Keeps the address and the sidebar links on this project, and the view
    // when the owner comes back to this page.
    if (!projectId) return;
    window.history.replaceState(
      null,
      "",
      listAddress(projectId, { tab, state, ...applied }),
    );
  }, [projectId, tab, state, applied]);

  function show(next: Tab) {
    if (next === tab) return;
    reset();
    setTab(next);
    setQuery("");
    setApplied({ query: "", offset: 0 });
  }

  async function capture() {
    setBusy(true);
    setMessage("");
    const result = await documentRequest<{ status: string; id: string }>(
      "POST",
      `/api/signals?project=${projectId}`,
      form,
    );
    if (result.ok) {
      leave();
      window.location.assign(
        `/signals/${result.data.id}?project=${projectId}${result.data.status === "existing" ? "&captured=before" : ""}`,
      );
      return;
    }
    setBusy(false);
    setMessage(signalErrorText(result.error.code));
  }

  const field = (name: keyof typeof EMPTY) => ({
    value: form[name],
    // Text typed before the page is ready would be lost.
    disabled: !projectId,
    onChange: (event: { target: { value: string } }) =>
      setForm((current) => ({ ...current, [name]: event.target.value })),
  });

  const found = tab === "signals" ? signals : insights;

  return (
    <div className="onboarding documents signals">
      <div className="page-heading">
        <h1>Signals</h1>
        <p>
          Outside texts you want to judge. You do the judging: nothing here is
          analyzed by AI, and no address is ever fetched.
        </p>
      </div>

      {projectsFailed && (
        <p role="alert">
          The projects could not be loaded.{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => void loadProjects()}
          >
            Retry
          </button>
        </p>
      )}

      <label>
        Project{" "}
        <select
          value={projectId}
          onChange={(event) => {
            reset();
            setApplied({ query: applied.query, offset: 0 });
            setProjectId(event.target.value);
          }}
        >
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </label>
      <div className="onboarding-actions">
        {(["signals", "insights"] as const).map((entry) => (
          <button
            key={entry}
            type="button"
            className="secondary-button"
            aria-pressed={tab === entry}
            onClick={() => show(entry)}
          >
            {entry === "signals" ? "Signals" : "Insights"}
          </button>
        ))}
      </div>

      <p className="form-message" role="status">
        {message}
      </p>

      {tab === "signals" && (
        <section
          className="panel detail-panel"
          aria-labelledby="capture-heading"
        >
          <h2 id="capture-heading">Capture</h2>
          <form
            className="signal-form"
            // A field the browser refuses must be visible to be reported.
            onInvalidCapture={() => {
              if (optional.current) optional.current.open = true;
            }}
            onSubmit={(event) => {
              event.preventDefault();
              void capture();
            }}
          >
            <label>
              Text
              <textarea rows={8} required {...field("content")} />
            </label>
            <label>
              Title (optional)
              <input maxLength={200} {...field("title")} />
            </label>
            {/* Closed, its fields keep their values. */}
            <details ref={optional}>
              <summary>Source and question (optional)</summary>
              <label>
                Source address (optional, stored and never fetched)
                <input type="url" maxLength={2048} {...field("sourceUrl")} />
              </label>
              <label>
                Author (optional)
                <input maxLength={200} {...field("author")} />
              </label>
              <label>
                Publication date (optional)
                <input type="date" {...field("publishedOn")} />
              </label>
              <label>
                Your question (optional)
                <input maxLength={2000} {...field("question")} />
              </label>
            </details>
            <p>The text can be at most 200 KiB. It cannot be changed later.</p>
            <button
              type="submit"
              className="primary-button"
              disabled={busy || !projectId}
            >
              Capture
            </button>
          </form>
        </section>
      )}

      <section className="panel detail-panel" aria-labelledby="list-heading">
        <h2 id="list-heading">
          {tab === "signals" ? "Captured signals" : "Saved insights"}
        </h2>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setMessage("");
            setApplied({ query, offset: 0 });
          }}
        >
          <label>
            Search text{" "}
            <input
              type="search"
              maxLength={200}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>{" "}
          {tab === "signals" && (
            <label>
              State{" "}
              <select
                value={state}
                onChange={(event) => {
                  setState(event.target.value as StateFilter);
                  setApplied({ query: applied.query, offset: 0 });
                }}
              >
                {Object.entries(STATE_FILTERS).map(([value, name]) => (
                  <option key={value} value={value}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}{" "}
          <button type="submit" className="secondary-button">
            Search
          </button>
        </form>

        {listFailed ? (
          <p role="alert">
            The list could not be loaded.{" "}
            <button
              type="button"
              className="link-button"
              onClick={() => void load()}
            >
              Retry
            </button>
          </p>
        ) : (
          !found && !(projectsFailed && !projectId) && <p>Loading…</p>
        )}
        {found && found.total === 0 && (
          <p>
            {applied.query || (tab === "signals" && state)
              ? "No matches."
              : tab === "signals"
                ? "No signals captured in this project yet."
                : "No insights saved in this project yet. Open a signal to add one."}
          </p>
        )}
        {tab === "signals" && signals && (
          <ul className="document-list">
            {signals.signals.map((signal) => (
              <li key={signal.id}>
                <a
                  className="provider-link"
                  href={`/signals/${signal.id}?project=${projectId}`}
                >
                  {signal.title || "Untitled signal"}
                </a>{" "}
                <span className="status-badge">{label(signal.state)}</span>{" "}
                <span>
                  Captured{" "}
                  <time dateTime={String(signal.createdAt)}>
                    {new Date(signal.createdAt).toLocaleDateString()}
                  </time>
                </span>
                {signal.author && <span> · {signal.author}</span>}
                <p className="signal-text">{signal.excerpt}</p>
              </li>
            ))}
          </ul>
        )}
        {tab === "insights" && insights && (
          <ul className="document-list">
            {insights.insights.map((insight) => (
              <li key={insight.id}>
                <InsightItem
                  insight={insight}
                  projectId={projectId}
                  linked={linked}
                />
                <a
                  className="provider-link"
                  href={`/signals/${insight.signalId}?project=${projectId}`}
                >
                  From {insight.signalTitle || "an untitled signal"}
                </a>
              </li>
            ))}
          </ul>
        )}
        {found && found.total > 0 && (
          <p>
            {rangeText(
              found,
              tab === "signals"
                ? (signals?.signals.length ?? 0)
                : (insights?.insights.length ?? 0),
              tab === "signals" ? "signal" : "insight",
            )}
          </p>
        )}
        {found && (
          <div className="onboarding-actions">
            {found.offset > 0 && (
              <button
                type="button"
                className="secondary-button"
                onClick={() =>
                  setApplied({
                    query: applied.query,
                    offset: Math.max(0, found.offset - found.pageSize),
                  })
                }
              >
                Previous
              </button>
            )}
            {found.offset + found.pageSize < found.total && (
              <button
                type="button"
                className="secondary-button"
                onClick={() =>
                  setApplied({
                    query: applied.query,
                    offset: found.offset + found.pageSize,
                  })
                }
              >
                Next
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
