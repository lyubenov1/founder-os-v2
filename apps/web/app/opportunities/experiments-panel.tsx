"use client";

import { useRef, useState, type FormEvent } from "react";
import {
  errorText,
  KIND_LABELS,
  OUTCOME_LABELS,
  TYPE_LABELS,
  UNKNOWN,
  type OpportunityDetail,
} from "../../src/opportunities/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import type { Act } from "./opportunity-detail";

type Experiment = OpportunityDetail["experiments"][number];
type Hypothesis = OpportunityDetail["hypotheses"][number];

const STATUS = {
  open: "Open",
  supported: "Supported",
  contradicted: "Contradicted",
};
const MOVES: Record<string, string> = {
  planned: "Mark planned",
  running: "Start",
  completed: "Complete",
  abandoned: "Abandon",
};

const text = (data: FormData, name: string) =>
  (data.get(name) as string | null) ?? "";

/**
 * Sends a form's values once at a time and clears it on success. The ID stays
 * the same when one entry is sent again, so a changed resend is refused and
 * cannot become a second record.
 */
function useAddForm(
  act: Act,
  build: (data: FormData, id: string) => Record<string, unknown>,
) {
  const sending = useRef(false);
  const id = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");
  /** Another refusal, shown at the form. */
  const [problem, setProblem] = useState("");
  const [typed, setTyped] = useState(false);
  useUnsavedWarning(typed);

  async function send(form: HTMLFormElement) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    id.current ??= crypto.randomUUID();
    const error = await act(build(new FormData(form), id.current));
    if (!error) {
      form.reset();
      id.current = null;
      setTyped(false);
    }
    const kept = error?.code === "conflict" || error?.code === "already_added";
    setRefused(kept ? error.code : "");
    setProblem(error && !kept ? errorText(error.code) : "");
    sending.current = false;
    setBusy(false);
  }

  return {
    busy,
    refused,
    problem,
    onChange: () => setTyped(true),
    /** With the form emptied, what is typed next is a new entry. */
    clear: () => {
      id.current = null;
      setRefused("");
      setTyped(false);
    },
    onSubmit: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void send(event.currentTarget);
    },
  };
}

function Refused({ form }: { form: ReturnType<typeof useAddForm> }) {
  if (!form.refused) {
    return form.problem ? (
      <p className="form-message" role="alert">
        {form.problem}
      </p>
    ) : null;
  }
  return (
    <>
      <p role="alert">
        {form.refused === "already_added"
          ? "This experiment was already added and may have been edited since. It is shown on this page."
          : "An earlier attempt was already saved with different content, and is shown on this page."}{" "}
        Your changes were not saved; they are still here.
      </p>
      {/* Not type="reset": the button is gone before that would take effect. */}
      <button
        type="button"
        className="secondary-button"
        onClick={(event) => {
          event.currentTarget.form?.reset();
          form.clear();
        }}
      >
        Clear and start a new entry
      </button>
    </>
  );
}

function experimentFields(data: FormData) {
  const cost = text(data, "cost");
  return {
    hypothesisId: text(data, "hypothesisId"),
    type: text(data, "type"),
    population: text(data, "population"),
    method: text(data, "method"),
    measure: text(data, "measure"),
    successThreshold: text(data, "successThreshold"),
    plannedStart: text(data, "plannedStart") || null,
    plannedEnd: text(data, "plannedEnd") || null,
    costCeilingMinor: cost ? Number(cost) : null,
    currency: text(data, "currency").toUpperCase() || null,
  };
}

function ExperimentInputs({
  hypotheses,
  value,
  planned,
}: {
  hypotheses: Hypothesis[];
  value?: Experiment;
  /** The saved experiment once planned: hypothesis and measure are fixed. */
  planned?: Experiment | undefined;
}) {
  const fixed = planned !== undefined;
  return (
    <>
      <label>
        Hypothesis{fixed && " (fixed since planning)"}
        <select name="hypothesisId" defaultValue={value?.hypothesisId} required>
          {hypotheses
            .filter((h) => !planned || h.id === planned.hypothesisId)
            .map((h) => (
              <option key={h.id} value={h.id}>
                {h.statement}
              </option>
            ))}
        </select>
      </label>
      <label>
        Type
        <select name="type" defaultValue={value?.type}>
          {Object.entries(TYPE_LABELS).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {(["population", "method"] as const).map((name) => (
        <label key={name}>
          {name === "population" ? "Population" : "Method"}
          <textarea name={name} defaultValue={value?.[name]} rows={2} />
        </label>
      ))}
      <label>
        Measure{fixed && " (fixed since planning)"}
        <input name="measure" defaultValue={value?.measure} readOnly={fixed} />
      </label>
      <label>
        Success threshold
        <input name="successThreshold" defaultValue={value?.successThreshold} />
      </label>
      <label>
        Planned start
        <input
          type="date"
          name="plannedStart"
          defaultValue={value?.plannedStart ?? ""}
        />
      </label>
      <label>
        Planned end
        <input
          type="date"
          name="plannedEnd"
          defaultValue={value?.plannedEnd ?? ""}
        />
      </label>
      <label>
        Cost ceiling in minor units (for example cents)
        <input
          type="number"
          name="cost"
          min={0}
          step={1}
          defaultValue={value?.costCeilingMinor ?? ""}
        />
      </label>
      <label>
        Currency (three letters, with a cost ceiling)
        <input
          name="currency"
          pattern="[A-Za-z]{3}"
          maxLength={3}
          defaultValue={value?.currency ?? ""}
        />
      </label>
    </>
  );
}

export function ExperimentSummary({ experiment }: { experiment: Experiment }) {
  const e = experiment;
  return (
    <>
      <dl className="record-fields">
        {[
          ["Population", e.population],
          ["Method", e.method],
          ["Measure", e.measure],
          ["Success threshold", e.successThreshold],
          [
            "Planned",
            [e.plannedStart, e.plannedEnd].filter(Boolean).join(" to "),
          ],
          [
            "Cost ceiling",
            e.costCeilingMinor === null
              ? ""
              : `${e.costCeilingMinor} ${e.currency} minor units`,
          ],
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value || UNKNOWN}</dd>
          </div>
        ))}
      </dl>
      {e.thresholdChanges.map((change) => (
        <p key={change.createdAt}>
          Threshold was “{change.previous}”, changed to “{change.next}”:{" "}
          {change.reason}
        </p>
      ))}
      <ul>
        {e.observations.map((o) => (
          <li key={o.id} className="signal-text">
            {o.observedOn}, {KIND_LABELS[o.kind]}: {o.what} (source: {o.source}
            {o.quantity !== null && `, quantity: ${o.quantity}`})
          </li>
        ))}
      </ul>
    </>
  );
}

function ExperimentCard({
  experiment: e,
  hypotheses,
  act,
  projectId,
}: {
  projectId: string;
  experiment: Experiment;
  hypotheses: Hypothesis[];
  act: Act;
}) {
  const [outcome, setOutcome] = useState("");
  const [problem, setProblem] = useState("");
  const open = e.targets.length > 0;
  const title = `${TYPE_LABELS[e.type]}: ${hypotheses.find((h) => h.id === e.hypothesisId)?.statement}`;

  /** The experiment as the edit form first showed it, once edited. */
  const [pinned, setPinned] = useState<Experiment | null>(null);
  const [busy, setBusy] = useState(false);
  /** Why the last edit was not saved, shown at the edit form. */
  const [editProblem, setEditProblem] = useState("");
  useUnsavedWarning(pinned !== null);
  const shown = pinned ?? e;
  const behind = shown.revision !== e.revision;
  const observation = useAddForm(act, (data, id) => ({
    action: "observe",
    id,
    experimentId: e.id,
    observedOn: text(data, "observedOn"),
    what: text(data, "what"),
    source: text(data, "source"),
    quantity: text(data, "quantity") ? Number(text(data, "quantity")) : null,
    kind: text(data, "kind"),
  }));

  async function save(data: FormData) {
    setBusy(true);
    const error = await act({
      action: "edit_experiment",
      experimentId: e.id,
      // Behind, the button says that this replaces the newer version.
      expectedRevision: behind ? e.revision : shown.revision,
      fields: experimentFields(data),
      thresholdReason: text(data, "thresholdReason"),
    });
    if (!error) setPinned(null);
    setEditProblem(error ? errorText(error.code) : "");
    setBusy(false);
  }

  async function move(to: string) {
    setBusy(true);
    const error = await act({
      action: "move_experiment",
      experimentId: e.id,
      expectedRevision: e.revision,
      to,
      ...(to === "completed" && outcome ? { outcome } : {}),
    });
    setProblem(error ? errorText(error.code) : "");
    setBusy(false);
  }

  return (
    <article className="experiment" aria-label={title}>
      <h3>{title}</h3>
      <p>
        State: {e.state}
        {e.outcome && `. Outcome: ${OUTCOME_LABELS[e.outcome]}`}
      </p>
      <ExperimentSummary experiment={e} />
      {e.state === "completed" && (
        <p>
          <a
            className="provider-link"
            href={`/memory?project=${projectId}&record=experiment&id=${e.id}`}
          >
            Propose as knowledge
          </a>
        </p>
      )}
      {/* Stays while it holds typed text, even if the experiment finished. */}
      {(open || pinned) && (
        <details>
          <summary>Edit experiment</summary>
          <form
            key={shown.revision}
            className="opportunity-form"
            onChange={() => setPinned((kept) => kept ?? e)}
            onSubmit={(event) => {
              event.preventDefault();
              void save(new FormData(event.currentTarget));
            }}
          >
            <ExperimentInputs
              hypotheses={hypotheses}
              value={shown}
              planned={e.state === "draft" ? undefined : e}
            />
            {e.state !== "draft" && (
              <label>
                Reason for changing the threshold
                <input name="thresholdReason" />
              </label>
            )}
            {behind && (
              <p role="alert">
                This experiment changed since you started. The saved version is
                shown above; your text is kept here.
                {!open && " It is finished and can no longer be edited."}
              </p>
            )}
            <div className="onboarding-actions">
              <button
                type="submit"
                className="secondary-button"
                disabled={busy || !open}
              >
                {behind && open ? "Save mine instead" : "Save experiment"}
              </button>
              {behind && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setPinned(null)}
                >
                  Use the saved version
                </button>
              )}
            </div>
            <p className="form-message" role="alert">
              {editProblem}
            </p>
          </form>
        </details>
      )}
      {open && (
        <>
          {e.state === "running" && (
            <details>
              <summary>Add observation</summary>
              <form
                className="opportunity-form"
                onChange={observation.onChange}
                onSubmit={observation.onSubmit}
              >
                <label>
                  When
                  <input type="date" name="observedOn" required />
                </label>
                <label>
                  What happened
                  <textarea name="what" rows={2} required />
                </label>
                <label>
                  Source
                  <input name="source" required />
                </label>
                <label>
                  Quantity (optional)
                  <input type="number" name="quantity" step="any" />
                </label>
                <label>
                  Kind
                  <select name="kind" required defaultValue="">
                    <option value="" disabled>
                      Choose…
                    </option>
                    {Object.entries(KIND_LABELS).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="submit"
                  className="secondary-button"
                  disabled={observation.busy}
                >
                  Record observation
                </button>
                <Refused form={observation} />
              </form>
            </details>
          )}
          {e.state === "running" && (
            <label>
              Outcome{" "}
              <select
                value={outcome}
                onChange={(event) => setOutcome(event.target.value)}
              >
                <option value="">Choose to complete…</option>
                {Object.entries(OUTCOME_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="onboarding-actions">
            {e.targets.map((to) => (
              <button
                key={to}
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={() => void move(to)}
              >
                {MOVES[to]}
              </button>
            ))}
          </div>
          <p className="form-message" role="alert">
            {problem}
          </p>
        </>
      )}
    </article>
  );
}

export function ExperimentsPanel({
  found,
  act,
  projectId,
}: {
  projectId: string;
  found: OpportunityDetail;
  act: Act;
}) {
  const hypothesis = useAddForm(act, (data, id) => ({
    action: "add_hypothesis",
    id,
    statement: text(data, "statement"),
  }));
  const experimentForm = useAddForm(act, (data, id) => ({
    action: "add_experiment",
    id,
    fields: experimentFields(data),
  }));

  return (
    <section className="panel detail-panel" aria-label="Experiments">
      <h2>Hypotheses</h2>
      {found.hypotheses.length === 0 && <p>No hypotheses yet.</p>}
      <ul>
        {found.hypotheses.map((h) => (
          <li key={h.id}>
            {h.statement}{" "}
            <select
              aria-label={`Status of ${h.statement}`}
              value={h.status}
              onChange={(event) =>
                void act({
                  action: "set_hypothesis_status",
                  hypothesisId: h.id,
                  status: event.target.value,
                })
              }
            >
              {Object.entries(STATUS).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </li>
        ))}
      </ul>
      <form
        className="opportunity-form"
        onChange={hypothesis.onChange}
        onSubmit={hypothesis.onSubmit}
      >
        <label>
          New hypothesis
          <input name="statement" required maxLength={5000} />
        </label>
        <button
          type="submit"
          className="secondary-button"
          disabled={hypothesis.busy}
        >
          Add hypothesis
        </button>
        <Refused form={hypothesis} />
      </form>
      <h2>Experiments</h2>
      {found.experiments.length === 0 && <p>No experiments yet.</p>}
      {found.experiments.map((experiment) => (
        <ExperimentCard
          key={experiment.id}
          projectId={projectId}
          experiment={experiment}
          hypotheses={found.hypotheses}
          act={act}
        />
      ))}
      {found.hypotheses.length === 0 ? (
        <p>Add a hypothesis before an experiment.</p>
      ) : (
        <details>
          <summary>New experiment</summary>
          <form
            className="opportunity-form"
            onChange={experimentForm.onChange}
            onSubmit={experimentForm.onSubmit}
          >
            <ExperimentInputs hypotheses={found.hypotheses} />
            <button
              type="submit"
              className="secondary-button"
              disabled={experimentForm.busy}
            >
              Add experiment
            </button>
            <Refused form={experimentForm} />
          </form>
        </details>
      )}
    </section>
  );
}
