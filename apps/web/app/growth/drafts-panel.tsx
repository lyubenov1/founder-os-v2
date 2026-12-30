"use client";

import { useState } from "react";
import {
  approvalStopped,
  CHANNEL_LABELS,
  outgoingStopped,
  type Draft,
  type GrowthLead,
} from "../../src/growth/client";
import { dateTime, errorText } from "../../src/opportunities/client";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";
import { EditItem } from "../ventures/edit-item";
import { PinnedSubmit, usePinnedForm } from "./pinned-form";

type Text = Pick<Draft, "channel" | "subject" | "body">;

function DraftInputs({ value }: { value?: Text }) {
  return (
    <>
      <label>
        Channel
        <select name="channel" defaultValue={value?.channel ?? "email"}>
          {Object.entries(CHANNEL_LABELS).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Subject (optional)
        <input name="subject" defaultValue={value?.subject} maxLength={200} />
      </label>
      <label>
        Message
        <textarea
          name="body"
          defaultValue={value?.body}
          rows={6}
          required
          maxLength={5000}
        />
      </label>
    </>
  );
}

const draftFields = (data: FormData) => ({
  channel: text(data, "channel"),
  subject: text(data, "subject"),
  body: text(data, "body"),
});

function DraftText({ value }: { value: Text }) {
  return (
    <>
      <p>Channel: {CHANNEL_LABELS[value.channel]}</p>
      <p>Subject: {value.subject || "None"}</p>
      <div className="outreach-text">{value.body}</div>
    </>
  );
}

function SentForm({
  draft,
  usable,
  contactId,
  act,
}: {
  draft: Draft;
  /** This version can be recorded as sent. If not, typed text still shows. */
  usable: boolean;
  /** The contact of the lead, as shown. */
  contactId: string | null;
  act: Act;
}) {
  const form = usePinnedForm(
    act,
    usable ? draft.version : 0,
    (data, id, version) => ({
      action: "record",
      id,
      type: "sent",
      occurredOn: text(data, "occurredOn"),
      note: text(data, "note"),
      draftId: draft.id,
      draftVersion: version,
      contactId,
    }),
  );
  if (!usable && !form.outdated) return null;
  return (
    <form
      className="opportunity-form"
      aria-label="Record as sent"
      onChange={form.onChange}
      onSubmit={form.onSubmit}
    >
      {!form.outdated && (
        <p>
          After you sent it yourself to {draft.recipient} (
          {CHANNEL_LABELS[draft.channel].toLowerCase()}), record it here.
        </p>
      )}
      <label>
        Sent on
        <input type="date" name="occurredOn" required />
      </label>
      <label>
        How you sent it (optional)
        <textarea name="note" rows={2} maxLength={5000} />
      </label>
      <PinnedSubmit form={form} label="Record as sent" />
    </form>
  );
}

function DraftCard({
  found,
  draft,
  number,
  act,
}: {
  found: GrowthLead;
  draft: Draft;
  number: number;
  act: Act;
}) {
  /** What happened to one version; it says nothing about a later one. */
  const [notice, setNotice] = useState({ version: 0, copied: "", problem: "" });
  const [busy, setBusy] = useState(false);
  const { copied, problem } =
    notice.version === draft.version ? notice : { copied: "", problem: "" };
  const tell = (told: { copied?: string; problem?: string }) =>
    setNotice({ version: draft.version, copied: "", problem: "", ...told });
  const name = `Draft ${number}`;
  const stopped = draft.approved
    ? outgoingStopped(found)
    : approvalStopped(found, draft);
  const sent = found.interactions.find(
    (item) => item.draftId === draft.id && item.draftVersion === draft.version,
  );
  const reason = `stopped-${draft.id}`;

  async function copy() {
    const { subject, body } = draft;
    try {
      await navigator.clipboard.writeText(
        subject ? `${subject}\n\n${body}` : body,
      );
      tell({ copied: "Copied." });
    } catch {
      tell({ copied: "Could not copy. Select the text above instead." });
    }
  }

  async function approve() {
    setBusy(true);
    const error = await act({
      action: "approve",
      draftId: draft.id,
      version: draft.version,
      channel: draft.channel,
      recipient: draft.recipient,
    });
    tell({ problem: error ? errorText(error.code) : "" });
    setBusy(false);
  }

  return (
    <article className="experiment" aria-label={name}>
      <h3>
        {name}, version {draft.version}
      </h3>
      <p>
        Recipient: {draft.recipient ?? "no address recorded for this channel"}
      </p>
      <DraftText value={draft} />
      <p>
        Written for version {draft.leadRevision} of the lead
        {draft.leadRevision === found.revision
          ? "."
          : `, which is now at version ${found.revision}. Check that it still fits.`}
      </p>
      <p>
        {sent
          ? sent.occurredOn
            ? `Recorded as sent on ${sent.occurredOn}.`
            : "Recorded as sent, and corrected: it was not. To send it, save a new version and approve that."
          : draft.approved
            ? `Approved: this version, for ${draft.recipient}, by this channel.`
            : "Not approved."}
      </p>
      {!sent && stopped && <p id={reason}>{stopped}</p>}
      {!sent && (
        <div className="onboarding-actions">
          {draft.approved ? (
            <button
              type="button"
              className="secondary-button"
              disabled={stopped !== ""}
              aria-describedby={stopped ? reason : undefined}
              onClick={() => void copy()}
            >
              Copy text
            </button>
          ) : (
            <button
              type="button"
              className="primary-button"
              disabled={busy || stopped !== ""}
              aria-describedby={stopped ? reason : undefined}
              onClick={() => void approve()}
            >
              Approve this version
            </button>
          )}
        </div>
      )}
      <p className="form-message" role="status">
        {copied}
      </p>
      {problem && (
        <p className="form-message" role="alert">
          {problem}
        </p>
      )}
      <SentForm
        draft={draft}
        usable={draft.approved && !sent && stopped === ""}
        contactId={found.contact?.id ?? null}
        act={act}
      />
      <EditItem
        item={{ ...draft, revision: draft.version }}
        label={name}
        request={(data, saved) => ({
          action: "edit_draft",
          id: saved.id,
          expectedVersion: saved.version,
          leadRevision: found.revision,
          fields: draftFields(data),
        })}
        inputs={(shown) => (
          <>
            <p>Saving makes a new version, which needs its own approval.</p>
            <DraftInputs value={shown} />
          </>
        )}
        act={act}
      />
      {draft.versions.length > 1 && (
        <details>
          <summary aria-label={`Earlier versions of ${name}`}>
            Earlier versions ({draft.versions.length - 1})
          </summary>
          <ol className="document-list">
            {draft.versions.slice(0, -1).map((version) => (
              <li key={version.version}>
                <time dateTime={version.createdAt}>
                  {dateTime(version.createdAt)}
                </time>
                <DraftText value={version} />
                <p>
                  {version.approval
                    ? `Approved ${dateTime(version.approval.createdAt)} for ${version.approval.recipient}.`
                    : "Never approved."}
                </p>
              </li>
            ))}
          </ol>
        </details>
      )}
    </article>
  );
}

/** The owner's messages for one lead: written, approved and recorded here. */
export function DraftsPanel({ found, act }: { found: GrowthLead; act: Act }) {
  const signal = found.fields.buyingSignal;
  const form = useAddForm(act, (data, id) => ({
    action: "add_draft",
    id,
    leadRevision: found.revision,
    fields: draftFields(data),
  }));
  return (
    <section className="panel detail-panel" aria-label="Drafts">
      <p>
        FounderOS never sends a message. You approve one exact version for one
        recipient and channel, copy the text, send it yourself and record that
        you did.
      </p>
      <p className="signal-text">Buying signal: {signal || "Unknown"}</p>
      {found.drafts.length === 0 && <p>No drafts yet.</p>}
      {found.drafts.map((draft, index) => (
        <DraftCard
          key={draft.id}
          found={found}
          draft={draft}
          number={index + 1}
          act={act}
        />
      ))}
      <h2>New draft</h2>
      {/* The form stays without a signal, so that typed text is not lost. */}
      <form
        className="opportunity-form"
        aria-label="New draft"
        onChange={form.onChange}
        onSubmit={form.onSubmit}
      >
        <DraftInputs />
        {!signal && <p id="signal-required">{errorText("signal_required")}</p>}
        <button
          type="submit"
          className="secondary-button"
          disabled={form.busy || !signal}
          aria-describedby={signal ? undefined : "signal-required"}
        >
          Add draft
        </button>
        <Refused form={form} />
      </form>
    </section>
  );
}
