"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  errorText,
  listAddress,
  matchesText,
  opportunityRequest,
  scoreText,
  STAGE_LABELS,
  UNKNOWN,
  type OpportunitySummary,
  type Stage,
  type WeightsVersion,
} from "../../src/opportunities/client";
import { MODEL_WORDS } from "../../src/signals/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import { useReady } from "../use-ready";
import { DecisionDialog } from "./decision-dialog";
import { WeightsEditor } from "./weights-editor";

type List = {
  opportunities: OpportunitySummary[];
  weights: WeightsVersion;
};

const COLUMNS = {
  name: "Name",
  stage: "Stage",
  score: "Score",
  nextAction: "Next action",
  updatedAt: "Updated",
};
type Column = keyof typeof COLUMNS;
const STAGES = Object.keys(STAGE_LABELS) as Stage[];
const OPEN: Stage[] = ["captured", "screening", "researching", "validating"];

/** Unknown values sort last in both directions. */
function compare(column: Column, direction: 1 | -1) {
  const key = (item: OpportunitySummary) =>
    column === "score"
      ? (item.score?.mean ?? null)
      : column === "stage"
        ? STAGES.indexOf(item.stage)
        : item[column].toLowerCase() || null;
  return (a: OpportunitySummary, b: OpportunitySummary) => {
    const x = key(a);
    const y = key(b);
    if (x === null || y === null) {
      return Number(x === null) - Number(y === null);
    }
    return x < y ? -direction : x > y ? direction : 0;
  };
}

export function OpportunitiesWorkspace({
  projectId,
  projects,
  initial = { stage: "", text: "" },
}: {
  /** Read from the address, already checked. */
  initial?: { stage: string; text: string };
  projectId: string;
  projects: { id: string; name: string }[];
}) {
  const ready = useReady();
  const [list, setList] = useState<List | null>(null);
  const [failed, setFailed] = useState("");
  const [view, setView] = useState<"table" | "board">("table");
  const [stage, setStage] = useState(initial.stage);
  const [text, setText] = useState(initial.text);
  const [scored, setScored] = useState("");
  const [sort, setSort] = useState<{ column: Column; direction: 1 | -1 }>({
    column: "updatedAt",
    direction: -1,
  });
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState<string | null>(null);
  // Kept across retries, so a repeated request creates one record.
  const newId = useRef<string | null>(null);
  const leave = useUnsavedWarning(name !== "");

  useEffect(() => {
    // Keeps the filters when the owner comes back to this page.
    window.history.replaceState(
      null,
      "",
      listAddress(projectId, { stage, text }),
    );
  }, [projectId, stage, text]);

  const load = useCallback(async () => {
    const result = await opportunityRequest<List>(
      "GET",
      `/api/opportunities?project=${projectId}`,
    );
    if (result.ok) {
      setList(result.data);
      setFailed("");
    } else setFailed(errorText(result.error.code));
  }, [projectId]);
  useEffect(() => {
    void load();
  }, [load]);

  const href = (id: string) => `/opportunities/${id}?project=${projectId}`;

  async function create() {
    setBusy(true);
    setMessage("");
    newId.current ??= crypto.randomUUID();
    const result = await opportunityRequest(
      "POST",
      `/api/opportunities?project=${projectId}`,
      { id: newId.current, fields: { name } },
    );
    if (result.ok) {
      leave();
      return window.location.assign(href(newId.current));
    }
    if (result.error.code === "conflict") newId.current = null;
    setBusy(false);
    setMessage(errorText(result.error.code));
  }

  const shown = (list?.opportunities ?? [])
    .filter(
      (item) =>
        (!stage ||
          (stage === "open"
            ? OPEN.includes(item.stage)
            : item.stage === stage)) &&
        (!scored || (item.score !== null) === (scored === "yes")) &&
        matchesText(item, text),
    )
    .sort(compare(sort.column, sort.direction));
  const columns = stage === "open" ? OPEN : stage ? [stage as Stage] : STAGES;

  const move = (item: OpportunitySummary) =>
    item.targets.length === 0 ? (
      "No longer changes"
    ) : (
      <button
        type="button"
        className="link-button"
        aria-label={`Change stage of ${item.name}`}
        onClick={() => setMoving(item.id)}
      >
        Change stage
      </button>
    );

  return (
    <div className="onboarding documents opportunities">
      <div className="page-heading">
        <h1>Opportunities</h1>
        <p>
          You save and decide everything here. Scores are judgments, not
          probabilities.
        </p>
      </div>

      <section className="panel detail-panel" aria-label="Capture and filters">
        <form
          className="filter-row"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label>
            Project
            <select
              value={projectId}
              disabled={!ready}
              onChange={(event) =>
                window.location.assign(
                  `/opportunities?project=${event.target.value}`,
                )
              }
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            New opportunity name
            <input
              value={name}
              required
              maxLength={200}
              // Text typed before the page is ready would be lost.
              disabled={!list}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="primary-button"
            disabled={busy || !list}
          >
            {busy ? "Capturing…" : "Capture"}
          </button>
        </form>
        <p className="form-message" role="status">
          {message}
        </p>
        <div className="filter-row">
          <label>
            Stage
            <select
              value={stage}
              disabled={!ready}
              onChange={(event) => setStage(event.target.value)}
            >
              <option value="">All stages</option>
              <option value="open">Active</option>
              {STAGES.map((value) => (
                <option key={value} value={value}>
                  {STAGE_LABELS[value]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Text
            <input
              type="search"
              maxLength={200}
              value={text}
              disabled={!ready}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <label>
            Scored
            <select
              value={scored}
              disabled={!ready}
              onChange={(event) => setScored(event.target.value)}
            >
              <option value="">Scored or not</option>
              <option value="yes">Scored</option>
              <option value="no">Not scored</option>
            </select>
          </label>
          <div role="group" aria-label="View" className="button-group">
            {(["table", "board"] as const).map((value) => (
              <button
                key={value}
                type="button"
                className="secondary-button"
                aria-pressed={view === value}
                disabled={!ready}
                onClick={() => setView(value)}
              >
                {value === "table" ? "Table" : "Board"}
              </button>
            ))}
          </div>
        </div>
      </section>

      {failed ? (
        <div role="alert">
          <p>{failed}</p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => void load()}
          >
            Try again
          </button>
        </div>
      ) : !list ? (
        <p role="status">Loading…</p>
      ) : list.opportunities.length === 0 ? (
        <p>No opportunities in this project yet. Capture one above.</p>
      ) : shown.length === 0 ? (
        <p>No opportunity matches these filters.</p>
      ) : view === "table" ? (
        <div className="table-scroll" tabIndex={0} aria-label="Opportunities">
          <table>
            <thead>
              <tr>
                {(Object.keys(COLUMNS) as Column[]).map((column) => (
                  <th
                    key={column}
                    scope="col"
                    aria-sort={
                      sort.column !== column
                        ? undefined
                        : sort.direction === 1
                          ? "ascending"
                          : "descending"
                    }
                  >
                    <button
                      type="button"
                      className="link-button"
                      onClick={() =>
                        setSort({
                          column,
                          direction:
                            sort.column === column && sort.direction === 1
                              ? -1
                              : 1,
                        })
                      }
                    >
                      {COLUMNS[column]}
                      {sort.column === column &&
                        (sort.direction === 1 ? " ↑" : " ↓")}
                    </button>
                  </th>
                ))}
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((item) => (
                <tr key={item.id}>
                  <th scope="row">
                    <a href={href(item.id)}>{item.name}</a>
                    {item.modelOrigin && <p>{MODEL_WORDS}.</p>}
                  </th>
                  <td>{STAGE_LABELS[item.stage]}</td>
                  <td>{item.score ? scoreText(item.score) : "Not scored"}</td>
                  <td>{item.nextAction || UNKNOWN}</td>
                  <td>{new Date(item.updatedAt).toLocaleDateString()}</td>
                  <td>{move(item)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="stage-board">
          {columns.map((column) => (
            <section
              key={column}
              className="panel"
              aria-label={STAGE_LABELS[column]}
            >
              <h2>{STAGE_LABELS[column]}</h2>
              <ul>
                {shown
                  .filter((item) => item.stage === column)
                  .map((item) => (
                    <li key={item.id}>
                      <a href={href(item.id)}>{item.name}</a>
                      {item.modelOrigin && <p>{MODEL_WORDS}.</p>}
                      <p>{item.score ? scoreText(item.score) : "Not scored"}</p>
                      {move(item)}
                    </li>
                  ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {list && (
        <WeightsEditor
          projectId={projectId}
          current={list.weights}
          onSaved={load}
        />
      )}

      {moving && (
        <DecisionDialog
          projectId={projectId}
          id={moving}
          onClose={() => setMoving(null)}
          onDone={() => {
            setMoving(null);
            setMessage("Decision recorded.");
            void load();
          }}
        />
      )}
    </div>
  );
}
