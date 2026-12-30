"use client";

import { useState } from "react";
import {
  INTERACTION_LABELS,
  type GrowthLead,
  type InteractionType,
} from "../../src/growth/client";
import { dateTime } from "../../src/opportunities/client";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";
import { EditItem } from "../ventures/edit-item";

const TYPES = (Object.keys(INTERACTION_LABELS) as InteractionType[]).filter(
  (type) => type !== "sent",
);

type Interaction = GrowthLead["interactions"][number];
type State = Pick<Interaction, "type" | "occurredOn" | "note">;

/** The choice that an interaction did not happen. */
const NOT_HAPPENED = "none";

function What({ state, draft = "" }: { state: State; draft?: string }) {
  return (
    <>
      {state.type && state.occurredOn ? (
        <>
          <time dateTime={state.occurredOn}>{state.occurredOn}</time>:{" "}
          {INTERACTION_LABELS[state.type]}
        </>
      ) : (
        "Did not happen"
      )}
      {draft}
      {state.note && <p className="signal-text">{state.note}</p>}
    </>
  );
}

function OptOutNote({ found }: { found: GrowthLead }) {
  return (
    <p>
      An opt-out also marks{" "}
      {found.contact
        ? found.contact.name
        : `${found.company.name} and all its contacts`}{" "}
      do-not-contact.
    </p>
  );
}

function CorrectionInputs({
  item,
  found,
}: {
  item: Interaction;
  found: GrowthLead;
}) {
  return (
    <>
      <p>
        What was recorded first stays readable. A correction does not move the
        lead, and it never lifts do-not-contact.
      </p>
      <label>
        What is right
        <select name="type" defaultValue={item.type ?? ""}>
          {(item.type === "sent" ? (["sent"] as const) : TYPES).map((type) => (
            <option key={type} value={type}>
              {INTERACTION_LABELS[type]}
            </option>
          ))}
          <option value={NOT_HAPPENED}>It did not happen (final)</option>
        </select>
      </label>
      {item.type !== "sent" && <OptOutNote found={found} />}
      <label>
        Happened on (not used if it did not happen)
        <input
          type="date"
          name="occurredOn"
          required
          defaultValue={item.occurredOn ?? ""}
        />
      </label>
      <label>
        Note (optional)
        <textarea
          name="note"
          rows={2}
          maxLength={5000}
          defaultValue={item.note}
        />
      </label>
      <label>
        Reason for the correction
        <textarea name="reason" rows={2} required maxLength={5000} />
      </label>
    </>
  );
}

function InteractionItem({
  item,
  found,
  act,
}: {
  item: Interaction;
  found: GrowthLead;
  act: Act;
}) {
  /** Typed text stays when the item is withdrawn elsewhere. */
  const [typed, setTyped] = useState(false);
  const at = found.drafts.findIndex((draft) => draft.id === item.draftId);
  const { recorded, corrections } = item;
  const name = `${INTERACTION_LABELS[recorded.type]} recorded for ${recorded.occurredOn}`;
  return (
    <li>
      <What
        state={item}
        draft={at < 0 ? "" : ` (draft ${at + 1}, version ${item.draftVersion})`}
      />
      {corrections.length > 0 && (
        <details>
          <summary aria-label={`Corrected (${corrections.length}): ${name}`}>
            Corrected ({corrections.length})
          </summary>
          <ol className="document-list">
            <li>
              Recorded {dateTime(item.createdAt)}. <What state={recorded} />
            </li>
            {corrections.map((correction) => (
              <li key={correction.seq}>
                Corrected {dateTime(correction.createdAt)}.{" "}
                <What state={correction} />
                <p className="signal-text">Reason: {correction.reason}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
      {(item.type || typed) && (
        <div onChange={() => setTyped(true)} onReset={() => setTyped(false)}>
          <EditItem
            item={{ ...item, revision: corrections.length }}
            title="Correct"
            label={name}
            request={(data, saved) => ({
              action: "correct",
              interactionId: saved.id,
              expectedSeq: saved.revision,
              contactId: found.contact?.id ?? null,
              happened:
                text(data, "type") === NOT_HAPPENED
                  ? null
                  : {
                      type: text(data, "type"),
                      occurredOn: text(data, "occurredOn"),
                      note: text(data, "note"),
                    },
              reason: text(data, "reason"),
            })}
            inputs={(shown) => <CorrectionInputs item={shown} found={found} />}
            act={async (input) => {
              const error = await act(input);
              if (!error) setTyped(false);
              return error;
            }}
          />
        </div>
      )}
    </li>
  );
}

/** What happened with a lead, recorded by hand and corrected beside it. */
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
        A recorded interaction is never removed. If it is wrong, correct it with
        a reason. A sent message is recorded at its draft, under Drafts.
      </p>
      {found.interactions.length === 0 && <p>No interactions yet.</p>}
      <ol className="document-list">
        {found.interactions.map((item) => (
          <InteractionItem key={item.id} item={item} found={found} act={act} />
        ))}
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
        <OptOutNote found={found} />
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
