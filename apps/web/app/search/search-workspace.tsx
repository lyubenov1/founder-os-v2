"use client";

import { useEffect, useRef, useState } from "react";
import {
  documentErrorText,
  documentRequest,
  pathInProject,
  searchAddress,
  type DocumentDetail,
  type SearchResponse,
  type SearchResult,
} from "../../src/documents/client";
import {
  MAX_SEARCH_OFFSET,
  SEARCH_PAGE_SIZE,
} from "../../src/documents/search";
import {
  matchesText,
  STAGE_LABELS,
  type OpportunitySummary,
} from "../../src/opportunities/client";
import {
  listAddress as signalsAddress,
  type InsightList,
  type SignalList,
} from "../../src/signals/client";
import { MarkdownPreview } from "../documents/markdown-preview";
import { OriginLabels } from "../opportunities/origin";
import { useProjects } from "../use-projects";

const WHY_TEXT_ONLY = {
  not_configured: "No local embedding model is configured.",
  invalid_configuration: "The embedding settings are not valid.",
  unreachable: "The local embedding service did not answer.",
  rejected: "The embedding service refused the request.",
  invalid_response: "The embedding service returned an unusable answer.",
  wrong_dimension: "The embedding service returned vectors of the wrong size.",
  partly_indexed: "Embeddings are still being made.",
};

const count = (total: number, one: string, many: string) =>
  `${total} ${total === 1 ? one : many}`;

/** One read of records; `null` when it failed. */
type Records = {
  signals: SignalList | null;
  insights: InsightList | null;
  opportunities: OpportunitySummary[] | null;
};

export function SearchWorkspace({
  initialProjectId = "",
  initial = { query: "", owner: false },
}: {
  initialProjectId?: string;
  /** Read from the address, already checked. */
  initial?: { query: string; owner: boolean };
}) {
  const { projects, projectId, setProjectId, projectsFailed, loadProjects } =
    useProjects(initialProjectId);
  const [query, setQuery] = useState(initial.query);
  const [includeOwner, setIncludeOwner] = useState(initial.owner);
  const [found, setFound] = useState<SearchResponse | null>(null);
  const [records, setRecords] = useState<Records | null>(null);
  /** The words the records were read with. */
  const [searched, setSearched] = useState("");
  const [opened, setOpened] = useState<{
    result: SearchResult;
    content: string;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const openedHeading = useRef<HTMLHeadingElement>(null);
  /** Answers to anything but the latest request are dropped. */
  const latest = useRef(0);

  /** The search of the address runs once, when the page is ready. */
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !initial.query || !projectId) return;
    if (projects.length === 0) return;
    restored.current = true;
    // Searching sets state only after this effect.
    void Promise.resolve().then(() => search(0));
    // Only the first moment the projects are known.
  }, [projectId, projects.length]);

  // The document opens below the results, so the keyboard goes to it.
  useEffect(() => {
    if (opened) openedHeading.current?.focus();
  }, [opened]);

  function clear() {
    latest.current += 1;
    setFound(null);
    setRecords(null);
    setOpened(null);
    setMessage("");
    setBusy(false);
    setOpening(false);
  }

  async function search(offset: number) {
    clear();
    const ticket = latest.current;
    setBusy(true);
    window.history.replaceState(
      null,
      "",
      searchAddress(projectId, query.trim(), includeOwner),
    );
    const params = new URLSearchParams({
      project: projectId,
      q: query,
      owner: includeOwner ? "1" : "0",
      offset: String(offset),
    });
    const words = new URLSearchParams({ project: projectId, q: query });
    // Records are read beside the passages and never ranked with them.
    const [result, signals, insights, opportunities] = await Promise.all([
      documentRequest<SearchResponse>("GET", `/api/search?${params}`),
      documentRequest<SignalList>("GET", `/api/signals?${words}`),
      documentRequest<InsightList>("GET", `/api/signals/insights?${words}`),
      documentRequest<{ opportunities: OpportunitySummary[] }>(
        "GET",
        `/api/opportunities?project=${projectId}`,
      ),
    ]);
    if (ticket !== latest.current) return;
    setBusy(false);
    setSearched(query.trim());
    setRecords({
      signals: signals.ok ? signals.data : null,
      insights: insights.ok ? insights.data : null,
      opportunities: opportunities.ok
        ? opportunities.data.opportunities.filter((item) =>
            matchesText(item, query),
          )
        : null,
    });
    if (result.ok) setFound(result.data);
    else
      setMessage(
        result.error.code === "invalid_input"
          ? "Enter 1 to 200 characters."
          : documentErrorText(result.error.code),
      );
  }

  async function open(result: SearchResult) {
    latest.current += 1;
    const ticket = latest.current;
    setOpened(null);
    setMessage("");
    setOpening(true);
    const response = await documentRequest<DocumentDetail>(
      "GET",
      `/api/documents/${result.documentId}?project=${projectId}&revision=${result.revision}`,
    );
    if (ticket !== latest.current) return;
    setOpening(false);
    const content = response.ok ? response.data.content : null;
    if (content !== null) setOpened({ result, content });
    else setMessage("This document is no longer available. Search again.");
  }

  function statusText() {
    if (!records) return message;
    const total =
      (records.signals?.total ?? 0) +
      (records.insights?.total ?? 0) +
      (records.opportunities?.length ?? 0);
    const failed =
      !records.signals || !records.insights || !records.opportunities;
    if (!message && !failed && found?.total === 0 && total === 0)
      return "No matches.";
    return [
      message ||
        (found &&
          `${count(found.total, "matching passage", "matching passages")}.`),
      total > 0 && `${count(total, "matching record", "matching records")}.`,
    ]
      .filter(Boolean)
      .join(" ");
  }

  return (
    <div className="onboarding documents">
      <div className="page-heading">
        <h1>Search</h1>
        {/* The mode is known only from an answer. */}
        {found && (
          <p>
            {found.mode === "hybrid"
              ? "Searching by words and by meaning."
              : "Text search only: it finds the words you type, not similar meanings."}
          </p>
        )}
        {found?.reason && (
          <p>
            {WHY_TEXT_ONLY[found.reason]}
            {found.reason === "partly_indexed" &&
              found.embeddings &&
              ` ${found.embeddings.embedded} of ${count(found.embeddings.total, "passage is", "passages are")} ready. Search again to see progress.`}
          </p>
        )}
      </div>

      {projectsFailed && (
        <p role="alert">
          The projects could not be loaded, so search is not available.{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => void loadProjects()}
          >
            Retry
          </button>
        </p>
      )}

      <section className="panel detail-panel" aria-label="Search form">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void search(0);
          }}
        >
          <label>
            Project{" "}
            <select
              value={projectId}
              onChange={(event) => {
                clear();
                setProjectId(event.target.value);
                // Keeps the address and the sidebar links on this project.
                window.history.replaceState(
                  null,
                  "",
                  `/search?project=${event.target.value}`,
                );
              }}
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>{" "}
          <label>
            Words{" "}
            <input
              type="search"
              value={query}
              maxLength={200}
              required
              // Text typed before the page is ready would be lost.
              disabled={projects.length === 0}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>{" "}
          <label>
            <input
              type="checkbox"
              checked={includeOwner}
              disabled={projects.length === 0}
              onChange={(event) => {
                clear();
                setIncludeOwner(event.target.checked);
              }}
            />{" "}
            Include owner profile
          </label>{" "}
          <button
            type="submit"
            className="primary-button"
            disabled={!projectId || projects.length === 0}
          >
            Search
          </button>
        </form>
      </section>

      {found?.mode === "hybrid" && !!found.embeddings?.refused && (
        <p role="alert">
          {count(
            found.embeddings.refused,
            "passage has no embedding and is",
            "passages have no embedding and are",
          )}{" "}
          found by words only.
        </p>
      )}

      <p className="form-message" role="status">
        {busy ? "Searching…" : opening ? "Opening the document…" : statusText()}
      </p>
      {found && found.index.pending > 0 && (
        <p role="alert">
          {count(found.index.pending, "document is", "documents are")} not
          indexed yet, so results may be incomplete.
        </p>
      )}
      {found && found.index.partial > 0 && (
        <p role="alert">
          {count(found.index.partial, "document is", "documents are")} over the
          size limit for search: only the first part is searched.
        </p>
      )}
      {found && found.index.failed > 0 && (
        <p role="alert">
          {count(found.index.failed, "document", "documents")} could not be
          indexed. Reindex from Documents.
        </p>
      )}

      {found && found.results.length > 0 && (
        <section
          className="panel detail-panel"
          aria-labelledby="results-heading"
        >
          <h2 id="results-heading">Results</h2>
          <ol className="document-list" start={found.offset + 1}>
            {found.results.map((result) => (
              <li key={`${result.documentId}:${result.start}`}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => void open(result)}
                >
                  {result.title}
                </button>{" "}
                <code>{pathInProject(result.path)}</code>
                {result.heading && <span> · {result.heading}</span>}
                <p>{result.snippet}</p>
                <p>
                  {result.matched.terms.length > 0
                    ? `Matched ${result.matched.terms.join(", ")} in ${result.matched.fields.join(", ")}`
                    : result.by.includes("meaning")
                      ? "Similar in meaning"
                      : "Matched the query"}
                  {" · "}characters {result.start}–{result.end}
                </p>
              </li>
            ))}
          </ol>
          <div className="onboarding-actions">
            {found.offset > 0 && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => void search(found.offset - SEARCH_PAGE_SIZE)}
              >
                Previous
              </button>
            )}
            {found.offset + SEARCH_PAGE_SIZE < found.total &&
              found.offset + SEARCH_PAGE_SIZE <= MAX_SEARCH_OFFSET && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void search(found.offset + SEARCH_PAGE_SIZE)}
                >
                  Next
                </button>
              )}
          </div>
        </section>
      )}

      {records && (
        <RecordGroups
          projectId={projectId}
          query={searched}
          records={records}
        />
      )}

      {opened && (
        <section
          className="panel detail-panel"
          aria-labelledby="opened-heading"
        >
          <h2 id="opened-heading" ref={openedHeading} tabIndex={-1}>
            {opened.result.title}
          </h2>
          <p>
            <a
              className="provider-link"
              href={`/documents?project=${projectId}&document=${opened.result.documentId}`}
            >
              Open in Documents
            </a>
          </p>
          <h3>Matching passage</h3>
          <pre className="search-passage">
            {opened.content.slice(opened.result.start, opened.result.end)}
          </pre>
          <h3>Whole document</h3>
          <MarkdownPreview label="Document" text={opened.content} />
        </section>
      )}
    </div>
  );
}

/** Signals, insights and opportunities that hold the words, by kind. */
function RecordGroups({
  projectId,
  query,
  records,
}: {
  projectId: string;
  query: string;
  records: Records;
}) {
  const { signals, insights, opportunities } = records;
  const signalHref = (id: string) => `/signals/${id}?project=${projectId}`;
  const cut = (
    page: { total: number },
    shown: number,
    noun: string,
    href: string,
  ) =>
    page.total > shown && (
      <p>
        {shown} of {page.total} {noun} shown.{" "}
        <a className="provider-link" href={href}>
          See all on Signals
        </a>
      </p>
    );
  if (
    signals?.total === 0 &&
    insights?.total === 0 &&
    opportunities?.length === 0
  )
    return null;
  return (
    <section className="panel detail-panel" aria-labelledby="records-heading">
      <h2 id="records-heading">Records</h2>
      <p>Records that hold the words, newest first. They are not ranked.</p>
      <h3>Signals</h3>
      {!signals ? (
        <p role="alert">Signals could not be read.</p>
      ) : signals.total === 0 ? (
        <p>No matching signal.</p>
      ) : (
        <>
          <ul className="document-list">
            {signals.signals.map((signal) => (
              <li key={signal.id}>
                Signal:{" "}
                <a href={signalHref(signal.id)}>
                  {signal.title || "Untitled signal"}
                </a>
                <p className="signal-text">{signal.excerpt}</p>
              </li>
            ))}
          </ul>
          {cut(
            signals,
            signals.signals.length,
            "signals",
            signalsAddress(projectId, {
              tab: "signals",
              state: "",
              query,
              offset: 0,
            }),
          )}
        </>
      )}
      <h3>Insights</h3>
      {!insights ? (
        <p role="alert">Insights could not be read.</p>
      ) : insights.total === 0 ? (
        <p>No matching insight.</p>
      ) : (
        <>
          <ul className="document-list">
            {insights.insights.map((insight) => (
              <li key={insight.id}>
                Insight:{" "}
                <a href={signalHref(insight.signalId)}>{insight.statement}</a>
                <p>From {insight.signalTitle || "an untitled signal"}</p>
                <OriginLabels origin={insight} />
              </li>
            ))}
          </ul>
          {cut(
            insights,
            insights.insights.length,
            "insights",
            signalsAddress(projectId, {
              tab: "insights",
              state: "",
              query,
              offset: 0,
            }),
          )}
        </>
      )}
      <h3>Opportunities</h3>
      {!opportunities ? (
        <p role="alert">Opportunities could not be read.</p>
      ) : opportunities.length === 0 ? (
        <p>No matching opportunity.</p>
      ) : (
        <ul className="document-list">
          {opportunities.map((item) => (
            <li key={item.id}>
              Opportunity:{" "}
              <a href={`/opportunities/${item.id}?project=${projectId}`}>
                {item.name}
              </a>{" "}
              · {STAGE_LABELS[item.stage]}
              <OriginLabels origin={item.origin} />
              {item.problem && <p>{item.problem}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
