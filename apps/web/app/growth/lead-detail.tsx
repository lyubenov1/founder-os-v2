"use client";

import { useCallback, useEffect, useState } from "react";
import {
  contactOption,
  LEAD_LABELS,
  NAMESAKE_WARNING,
  LEAD_STAGE_LABELS,
  leadName,
  leadTexts,
  outgoingStopped,
  markOn,
  recordAddress,
  type GrowthLead,
  type LeadStage,
} from "../../src/growth/client";
import {
  dateTime,
  errorText,
  opportunityRequest,
} from "../../src/opportunities/client";
import { projectQuery } from "../../src/ventures/client";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";
import { ModelOriginNote } from "../opportunities/model-origin";
import { FieldList } from "../opportunities/record-panel";
import { Tabs } from "../tabs";
import { EditItem } from "../ventures/edit-item";
import { DraftsPanel } from "./drafts-panel";
import { InteractionsPanel } from "./interactions-panel";
import { leadFieldsFrom, LeadInputs } from "./lead-inputs";
import { PinnedSubmit, usePinnedForm } from "./pinned-form";

const TABS = {
  lead: "Lead",
  drafts: "Drafts",
  interactions: "Interactions",
  history: "History",
};
type Tab = keyof typeof TABS;

/** What must be recorded before a lead can hold a stage. */
const NEEDS: Partial<Record<LeadStage, string>> = {
  draft_ready: "needs an approved draft",
  contacted: "needs a message recorded as sent",
  replied: "needs a recorded reply",
  converted: "needs a recorded conversion",
};

const need = (from: LeadStage, to: LeadStage) =>
  from === "qualified" && to === "replied"
    ? " (needs a record that they wrote first, or a reply to a message you sent)"
    : NEEDS[to]
      ? ` (${NEEDS[to]})`
      : "";

function StageForm({ found, act }: { found: GrowthLead; act: Act }) {
  const form = usePinnedForm(act, found.moveSeq, (data, _id, moveSeq) => ({
    action: "move",
    to: text(data, "to"),
    expectedMove: moveSeq,
    note: text(data, "note"),
  }));
  if (found.targets.length === 0 && !form.outdated)
    return <p>Converted is the last stage.</p>;
  return (
    <form
      className="opportunity-form"
      aria-label="Change stage"
      onChange={form.onChange}
      onSubmit={form.onSubmit}
    >
      <label>
        New stage
        <select name="to" required defaultValue="">
          <option value="" disabled>
            Choose…
          </option>
          {found.targets.map((stage) => (
            <option key={stage} value={stage}>
              {LEAD_STAGE_LABELS[stage]}
              {need(found.stage, stage)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Note (optional)
        <textarea name="note" rows={2} maxLength={5000} />
      </label>
      {found.moves.some((move) => move.from === "closed") && (
        <p>
          This lead was reopened. For a later stage, only what happened since
          then counts.
        </p>
      )}
      <PinnedSubmit form={form} label="Change stage" />
    </form>
  );
}

function ContactForm({ found, act }: { found: GrowthLead; act: Act }) {
  const form = useAddForm(act, (data) => ({
    action: "set_contact",
    contactId: text(data, "contactId"),
  }));
  if (found.contacts.length === 0) {
    return <p>This lead has no contact, and the company has none recorded.</p>;
  }
  return (
    <form
      className="opportunity-form"
      aria-label="Choose the contact"
      onChange={form.onChange}
      onSubmit={form.onSubmit}
    >
      <label>
        This lead has no contact yet. Once chosen, it stays.
        <select name="contactId" required defaultValue="">
          <option value="" disabled>
            Choose…
          </option>
          {found.contacts.map((contact) => (
            <option key={contact.id} value={contact.id}>
              {contactOption(contact)}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="secondary-button" disabled={form.busy}>
        Set contact
      </button>
      <Refused form={form} />
    </form>
  );
}

function LeadPanel({
  found,
  query,
  act,
}: {
  found: GrowthLead;
  query: string;
  act: Act;
}) {
  const { company, contact, subject } = found;
  return (
    <section className="panel detail-panel" aria-label="Lead">
      <p>
        For the {subject.ventureId ? "venture" : "opportunity"}{" "}
        <a
          className="provider-link"
          href={
            subject.ventureId
              ? `/ventures/${subject.ventureId}${query}`
              : `/opportunities/${subject.id}${query}`
          }
        >
          {subject.name}
        </a>
      </p>
      <ModelOriginNote origin={subject.modelOrigin} query={query} />
      <p>
        Company:{" "}
        <a className="provider-link" href={recordAddress(query, company.id)}>
          {company.name}
        </a>{" "}
        ({company.domain ?? company.profile})
      </p>
      {contact ? (
        <p>
          Contact:{" "}
          <a className="provider-link" href={recordAddress(query, contact.id)}>
            {contact.name}
          </a>
          , {contact.role || "role unknown"} ({contact.email ?? contact.profile}
          )
        </p>
      ) : (
        <ContactForm found={found} act={act} />
      )}
      <h2>What you observed</h2>
      <p>Version {found.revision}</p>
      <FieldList labels={LEAD_LABELS} fields={leadTexts(found.fields)} />
      <EditItem
        item={found}
        label="the lead"
        request={(data, saved) => ({
          action: "edit",
          expectedRevision: saved.revision,
          fields: leadFieldsFrom(data),
        })}
        inputs={(shown) => <LeadInputs value={shown.fields} />}
        act={act}
      />
      <h2>Stage: {LEAD_STAGE_LABELS[found.stage]}</h2>
      <p>Only you move a lead. Recording an interaction does not.</p>
      <StageForm found={found} act={act} />
    </section>
  );
}

function HistoryPanel({ found }: { found: GrowthLead }) {
  return (
    <section className="panel detail-panel" aria-label="History">
      <h2>Stages</h2>
      <ol className="document-list">
        <li>
          <time dateTime={found.createdAt}>{dateTime(found.createdAt)}</time>:
          New
        </li>
        {found.moves.map((item) => (
          <li key={item.seq}>
            <time dateTime={item.createdAt}>{dateTime(item.createdAt)}</time>:{" "}
            {LEAD_STAGE_LABELS[item.from]} to {LEAD_STAGE_LABELS[item.to]}
            {item.note && <p className="signal-text">{item.note}</p>}
          </li>
        ))}
      </ol>
      <h2>Versions of the lead</h2>
      <ol className="document-list">
        {found.revisions.map((revision) => (
          <li key={revision.seq}>
            <time dateTime={revision.createdAt}>
              {dateTime(revision.createdAt)}
            </time>
            <details>
              <summary>Version {revision.seq}</summary>
              <FieldList
                labels={LEAD_LABELS}
                fields={leadTexts(revision.fields)}
              />
            </details>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function LeadDetailView({
  projectId,
  id,
}: {
  projectId: string | undefined;
  id: string;
}) {
  const [found, setFound] = useState<GrowthLead | null>(null);
  const [failed, setFailed] = useState("");
  const [tab, setTab] = useState<Tab>("lead");
  const [message, setMessage] = useState("");
  const query = projectQuery(projectId);
  const path = `/api/growth/${encodeURIComponent(id)}`;

  const load = useCallback(async () => {
    const result = await opportunityRequest<GrowthLead>(
      "GET",
      `${path}${query}`,
    );
    if (result.ok) {
      setFound(result.data);
      setFailed("");
    } else setFailed(errorText(result.error.code));
  }, [path, query]);
  useEffect(() => {
    void load();
  }, [load]);

  const act: Act = async (input) => {
    setMessage("");
    const result = await opportunityRequest(
      "POST",
      `${path}/actions${query}`,
      input,
    );
    if (result.ok || result.error.code !== "invalid_input") await load();
    setMessage(result.ok ? "Saved." : errorText(result.error.code));
    return result.ok ? null : result.error;
  };

  const back = (
    <a className="provider-link" href={`/growth${query}`}>
      Leads and outreach
    </a>
  );
  if (!found) {
    return (
      <div className="onboarding documents">
        {failed ? (
          <p role="alert">
            {failed}{" "}
            <button
              type="button"
              className="link-button"
              onClick={() => {
                setFailed("");
                void load();
              }}
            >
              Retry
            </button>
          </p>
        ) : (
          <p role="status">Loading…</p>
        )}
        {back}
      </div>
    );
  }
  return (
    <div className="onboarding documents opportunities">
      <div className="page-heading">
        {back}
        <h1>{leadName(found.company, found.contact)}</h1>
        <p>
          Stage: {LEAD_STAGE_LABELS[found.stage]}. Lead since{" "}
          {dateTime(found.createdAt)}
        </p>
        {markOn(found.company, found.contact) && (
          <p>
            <strong>Do not contact.</strong> {outgoingStopped(found)} Nothing
            can be approved or recorded as sent; the history stays readable.
          </p>
        )}
        {found.contact?.markedNamesake &&
          !found.contact.doNotContact.marked && (
            <p>
              <strong>Check first.</strong> {NAMESAKE_WARNING}
            </p>
          )}
      </div>
      {failed && <p role="alert">{failed}</p>}
      <Tabs
        label="Lead"
        names={TABS}
        selected={tab}
        onSelect={(name) => {
          setTab(name);
          setMessage("");
        }}
        message={message}
        panel={(name) =>
          name === "lead" ? (
            <LeadPanel found={found} query={query} act={act} />
          ) : name === "drafts" ? (
            <DraftsPanel found={found} act={act} />
          ) : name === "interactions" ? (
            <InteractionsPanel found={found} act={act} />
          ) : (
            <HistoryPanel found={found} />
          )
        }
      />
    </div>
  );
}
