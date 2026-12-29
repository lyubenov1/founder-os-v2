"use client";

import {
  INTERACTION_LABELS,
  type GrowthLead,
  type InteractionType,
} from "../../src/growth/client";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";

const TYPES = (Object.keys(INTERACTION_LABELS) as InteractionType[]).filter(
  (type) => type !== "sent",
);

/** What happened with a lead, recorded by hand and kept as recorded. */
export function InteractionsPanel({
  found,
  act,
}: {
  found: GrowthLead;
  act: Act;
}) {
  const form = useAddForm(act, (data, id) => ({
    action: "record",
    id,
    type: text(data, "type"),
    occurredOn: text(data, "occurredOn"),
    note: text(data, "note"),
    draftId: null,
    draftVersion: null,
    contactId: found.contact?.id ?? null,
  }));
  return (
    <section className="panel detail-panel" aria-label="Interactions">
      <p>
        A recorded interaction cannot be changed or removed. A sent message is
        recorded at its draft, under Drafts.
      </p>
      {found.interactions.length === 0 && <p>No interactions yet.</p>}
      <ol className="document-list">
        {found.interactions.map((item) => {
          const at = found.drafts.findIndex(
            (draft) => draft.id === item.draftId,
          );
          return (
            <li key={item.id}>
              <time dateTime={item.occurredOn}>{item.occurredOn}</time>:{" "}
              {INTERACTION_LABELS[item.type]}
              {at >= 0 && ` (draft ${at + 1}, version ${item.draftVersion})`}
              {item.note && <p className="signal-text">{item.note}</p>}
            </li>
          );
        })}
      </ol>
      <h2>Record an interaction</h2>
      <form
        className="opportunity-form"
        aria-label="Record an interaction"
        onChange={form.onChange}
        onSubmit={form.onSubmit}
      >
        <label>
          What happened
          <select name="type" required defaultValue="">
            <option value="" disabled>
              Choose…
            </option>
            {TYPES.map((type) => (
              <option key={type} value={type}>
                {INTERACTION_LABELS[type]}
              </option>
            ))}
          </select>
        </label>
        <p>
          An opt-out also marks{" "}
          {found.contact
            ? found.contact.name
            : `${found.company.name} and all its contacts`}{" "}
          do-not-contact.
        </p>
        <label>
          Happened on
          <input type="date" name="occurredOn" required />
        </label>
        <label>
          Note (optional)
          <textarea name="note" rows={2} maxLength={5000} />
        </label>
        <button type="submit" className="secondary-button" disabled={form.busy}>
          Record interaction
        </button>
        <Refused form={form} />
      </form>
    </section>
  );
}
