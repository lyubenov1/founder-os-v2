"use client";

import type { VentureDetail } from "../../src/ventures/client";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";

/** The venture's decisions, oldest first. They are kept as recorded. */
export function DecisionsPanel({
  found,
  act,
}: {
  found: VentureDetail;
  act: Act;
}) {
  const form = useAddForm(act, (data, id) => ({
    action: "decide",
    id,
    decidedOn: text(data, "decidedOn"),
    decision: text(data, "decision"),
    rationale: text(data, "rationale"),
    alternatives: text(data, "alternatives"),
  }));
  return (
    <section className="panel detail-panel" aria-label="Decisions">
      <p>
        A recorded decision cannot be changed or removed. The decision that
        started this venture is under Origin.
      </p>
      {found.decisions.length === 0 && <p>No decisions yet.</p>}
      <ol className="document-list">
        {found.decisions.map((item) => (
          <li key={item.id}>
            <time dateTime={item.decidedOn}>{item.decidedOn}</time>
            <p className="signal-text">Decision: {item.decision}</p>
            <p className="signal-text">Rationale: {item.rationale}</p>
            <p className="signal-text">
              Alternatives considered: {item.alternatives || "None recorded"}
            </p>
          </li>
        ))}
      </ol>
      <h2>Record a decision</h2>
      <form
        className="opportunity-form"
        onChange={form.onChange}
        onSubmit={form.onSubmit}
      >
        <label>
          Decided on
          <input type="date" name="decidedOn" required />
        </label>
        <label>
          Decision
          <textarea name="decision" rows={2} required maxLength={5000} />
        </label>
        <label>
          Rationale
          <textarea name="rationale" rows={2} required maxLength={5000} />
        </label>
        <label>
          Alternatives considered
          <textarea name="alternatives" rows={2} maxLength={5000} />
        </label>
        <button type="submit" className="secondary-button" disabled={form.busy}>
          Record decision
        </button>
        <Refused form={form} />
      </form>
    </section>
  );
}
