"use client";

import { runStateLabels, type RunState } from "../../src/chat/view";
import {
  conversationUrl,
  runDuration,
  runsApiPath,
  runsPageUrl,
  stateFilters,
  type RunFilters,
  type StateFilter,
} from "../../src/history/view";
import { useHistory } from "../use-history";

type RunRow = {
  id: string;
  state: RunState;
  providerId: string;
  conversationId: string | null;
  branchId: string | null;
  conversationTitle: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
};

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

const filterLabel = (state: StateFilter) =>
  state === "active" ? "Active" : runStateLabels[state];

export function RunsList({
  project,
  filters,
  providers,
}: {
  project: string;
  filters: RunFilters;
  providers: Record<string, string>;
}) {
  const { state, reload } = useHistory<{
    runs: RunRow[];
    next: string | null;
  }>(runsApiPath(filters));
  const filtered = Boolean(filters.state || filters.from || filters.to);
  const first = { ...filters, before: "" };

  return (
    <div className="history-page">
      <div className="page-heading">
        <h1>Runs</h1>
        <p>Every run of this project, newest first.</p>
      </div>
      <form className="history-filters" action="/runs" method="get">
        <input type="hidden" name="project" value={project} />
        <label>
          <span>State</span>
          <select name="state" defaultValue={filters.state}>
            <option value="">All</option>
            {stateFilters.map((value) => (
              <option key={value} value={value}>
                {filterLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>From</span>
          <input type="date" name="from" defaultValue={filters.from} />
        </label>
        <label>
          <span>To</span>
          <input type="date" name="to" defaultValue={filters.to} />
        </label>
        <button type="submit" className="secondary-button">
          Apply
        </button>
        {filtered && (
          <a className="provider-link" href={`/runs?project=${project}`}>
            Clear filters
          </a>
        )}
        <button
          type="button"
          className="link-button"
          onClick={() => void reload()}
        >
          Refresh
        </button>
      </form>

      {state.status === "loading" && <p role="status">Loading runs…</p>}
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
          {state.data.runs.length === 0 ? (
            <p>
              {filtered || filters.before
                ? "No runs match."
                : "No runs yet. Send a message in AI Chat to start one."}
            </p>
          ) : (
            <ul className="history-list" role="list" aria-label="Runs">
              {state.data.runs.map((run) => (
                <li key={run.id} className="panel">
                  <p className="history-line">
                    <a
                      className="provider-link"
                      href={`/runs/${run.id}?project=${project}`}
                    >
                      Run of {dateFormat.format(new Date(run.createdAt))}
                    </a>
                    <span className="run-state" data-state={run.state}>
                      {runStateLabels[run.state]}
                    </span>
                  </p>
                  <dl className="history-facts">
                    <div>
                      <dt>Started</dt>
                      <dd>
                        {run.startedAt
                          ? dateFormat.format(new Date(run.startedAt))
                          : "Not started"}
                      </dd>
                    </div>
                    <div>
                      <dt>Duration</dt>
                      <dd>{runDuration(run)}</dd>
                    </div>
                    <div>
                      <dt>Provider</dt>
                      <dd>{providers[run.providerId] ?? run.providerId}</dd>
                    </div>
                    <div>
                      <dt>Conversation</dt>
                      <dd>
                        {run.conversationId ? (
                          <a
                            className="provider-link"
                            href={conversationUrl(
                              project,
                              run.conversationId,
                              run.branchId,
                            )}
                          >
                            {run.conversationTitle ?? "Conversation"}
                          </a>
                        ) : (
                          "None"
                        )}
                      </dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ul>
          )}
          <nav className="history-paging" aria-label="Pages">
            {filters.before && (
              <a className="provider-link" href={runsPageUrl(project, first)}>
                Newest runs
              </a>
            )}
            {state.data.next && (
              <a
                className="provider-link"
                href={runsPageUrl(project, {
                  ...filters,
                  before: state.data.next,
                })}
              >
                Older runs
              </a>
            )}
          </nav>
        </>
      )}
    </div>
  );
}
