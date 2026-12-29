"use client";

import type { Company } from "../../src/growth/client";
import { text } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";
import { PinnedSubmit, usePinnedForm } from "./pinned-form";

/** Marks and lifts take turns, starting with a mark. */
const decisionAfter = (seq: number) => (seq % 2 === 0 ? "marked" : "lifted");

type State = Company["doNotContact"];
type Target = { companyId: string | null; contactId: string | null };

function MarkForm({
  target,
  name,
  state,
  act,
}: {
  target: Target;
  name: string;
  state: State;
  act: Act;
}) {
  const form = usePinnedForm(act, state.seq, (data, id, seq) => ({
    action: "mark",
    id,
    ...target,
    decision: decisionAfter(seq),
    expectedSeq: seq,
    decidedOn: text(data, "decidedOn"),
    reason: text(data, "reason"),
  }));
  const title =
    decisionAfter(form.version) === "lifted"
      ? "Lift do-not-contact"
      : "Mark do-not-contact";
  return (
    <details>
      <summary aria-label={`${title}: ${name}`}>{title}</summary>
      <form
        className="opportunity-form"
        aria-label={`${title}: ${name}`}
        onChange={form.onChange}
        onSubmit={form.onSubmit}
      >
        <label>
          Decided on
          <input type="date" name="decidedOn" required />
        </label>
        <label>
          Reason
          <textarea name="reason" rows={2} required maxLength={5000} />
        </label>
        <PinnedSubmit form={form} label={title} />
      </form>
    </details>
  );
}

/** What is decided about contact with a company or person, and a change of it. */
export function MarkPanel(props: {
  target: Target;
  name: string;
  state: State;
  act: Act;
}) {
  const { history, marked } = props.state;
  const last = history.at(-1);
  return (
    <>
      {marked && last && (
        <p className="signal-text">
          <strong>Do not contact</strong> since {last.decidedOn}. Reason:{" "}
          {last.reason}
        </p>
      )}
      {history.length > (marked ? 1 : 0) && (
        <details>
          <summary aria-label={`Do-not-contact history: ${props.name}`}>
            Do-not-contact history ({history.length})
          </summary>
          <ol className="document-list">
            {history.map((item) => (
              <li key={item.seq} className="signal-text">
                {item.decidedOn}:{" "}
                {item.action === "marked" ? "Marked" : "Lifted"}. Reason:{" "}
                {item.reason}
              </li>
            ))}
          </ol>
        </details>
      )}
      <MarkForm {...props} />
    </>
  );
}
