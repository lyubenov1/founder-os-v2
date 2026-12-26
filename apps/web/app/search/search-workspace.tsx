"use client";

import { useEffect, useRef, useState } from "react";
import {
  documentErrorText,
  documentRequest,
  pathInProject,
  type DocumentDetail,
  type SearchResponse,
  type SearchResult,
} from "../../src/documents/client";
import {
  MAX_SEARCH_OFFSET,
  SEARCH_PAGE_SIZE,
} from "../../src/documents/search";
import { MarkdownPreview } from "../documents/markdown-preview";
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

export function SearchWorkspace({
  initialProjectId = "",
}: {
  initialProjectId?: string;
}) {
  const { projects, projectId, setProjectId, projectsFailed, loadProjects } =
    useProjects(initialProjectId);
  const [query, setQuery] = useState("");
  const [includeOwner, setIncludeOwner] = useState(false);
  const [found, setFound] = useState<SearchResponse | null>(null);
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

  // The document opens below the results, so the keyboard goes to it.
  useEffect(() => {
    if (opened) openedHeading.current?.focus();
  }, [opened]);

  function clear() {
    latest.current += 1;
    setFound(null);
    setOpened(null);
    setMessage("");
    setBusy(false);
    setOpening(false);
  }

  async function search(offset: number) {
    clear();
    const ticket = latest.current;
    setBusy(true);
    const params = new URLSearchParams({
      project: projectId,
      q: query,
      owner: includeOwner ? "1" : "0",
      offset: String(offset),
    });
    const result = await documentRequest<SearchResponse>(
      "GET",
      `/api/search?${params}`,
    );
    if (ticket !== latest.current) return;
    setBusy(false);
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
            disabled={busy || !projectId || projects.length === 0}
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
        {busy
          ? "Searching…"
          : opening
            ? "Opening the document…"
            : message ||
              (found &&
                (found.total === 0
                  ? "No matches."
                  : `${count(found.total, "matching passage", "matching passages")}.`))}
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
