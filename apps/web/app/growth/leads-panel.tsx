"use client";

import { useState } from "react";
import {
  contactOption,
  LEAD_STAGE_LABELS,
  leadName,
  markOn,
  type GrowthOverview,
} from "../../src/growth/client";
import { dateTime } from "../../src/opportunities/client";
import { originLabels } from "../../src/signals/client";
import { OriginLabels } from "../opportunities/origin";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";
import { leadFieldsFrom, LeadInputs } from "./lead-inputs";

function NewLead({
  found,
  ready,
  act,
}: {
  found: GrowthOverview;
  /** Something in the project takes leads; if not, the page says so. */
  ready: boolean;
  act: Act;
}) {
  const [companyId, setCompanyId] = useState("");
  const [chosen, setChosen] = useState("");
  const offered = found.subjects.filter((subject) => subject.takesLeads);
  /** Empty once the choice is not offered, or the browser would pick another. */
  const opportunityId = offered.some(({ id }) => id === chosen) ? chosen : "";
  const form = useAddForm(act, (data, id) => ({
    action: "add_lead",
    id,
    companyId: text(data, "companyId"),
    contactId: text(data, "contactId") || null,
    opportunityId,
    fields: leadFieldsFrom(data),
  }));
  return (
    <form
      className="opportunity-form"
      aria-label="New lead"
      onChange={form.onChange}
      onSubmit={form.onSubmit}
      onReset={() => {
        setCompanyId("");
        setChosen("");
      }}
    >
      <p>Leave a field empty when you do not know.</p>
      <label>
        For the opportunity or venture
        <select
          required
          value={opportunityId}
          onChange={(event) => setChosen(event.target.value)}
        >
          <option value="" disabled>
            Choose…
          </option>
          {offered.map((subject) => (
            <option key={subject.id} value={subject.id}>
              {subject.name} ({subject.ventureId ? "venture" : "opportunity"}
              {originLabels(subject.origin).map(
                (text) => `; ${text.toLowerCase()}`,
              )}
              )
            </option>
          ))}
        </select>
      </label>
      {chosen !== opportunityId && (
        <p role="alert">The one you chose takes no leads now.</p>
      )}
      <label>
        Company
        <select
          name="companyId"
          required
          defaultValue=""
          onChange={(event) => setCompanyId(event.target.value)}
        >
          <option value="" disabled>
            Choose…
          </option>
          {found.companies.map((company) => (
            <option key={company.id} value={company.id}>
              {company.name} ({company.domain ?? company.profile})
            </option>
          ))}
        </select>
      </label>
      <label>
        Contact (optional; once chosen it stays)
        <select key={companyId} name="contactId" defaultValue="">
          <option value="">No contact yet</option>
          {found.contacts
            .filter((contact) => contact.companyId === companyId)
            .map((contact) => (
              <option key={contact.id} value={contact.id}>
                {contactOption(contact)}
              </option>
            ))}
        </select>
      </label>
      <LeadInputs />
      <button
        type="submit"
        className="secondary-button"
        disabled={form.busy || !ready}
        aria-describedby={ready ? undefined : "no-subject"}
      >
        Add lead
      </button>
      <Refused form={form} />
    </form>
  );
}

export function LeadsPanel({
  found,
  projectId,
  act,
  onCompanies,
}: {
  found: GrowthOverview;
  projectId: string;
  act: Act;
  onCompanies: () => void;
}) {
  /** Counts the leads added here; each starts an empty form. */
  const [added, setAdded] = useState(0);
  const ready = found.subjects.some((subject) => subject.takesLeads);
  return (
    <section className="panel detail-panel" aria-label="Leads">
      {found.leads.length === 0 ? (
        <p>No leads yet.</p>
      ) : (
        <div
          className="table-scroll"
          tabIndex={0}
          role="region"
          aria-label="List of leads"
        >
          <table>
            <thead>
              <tr>
                <th scope="col">Lead</th>
                <th scope="col">Stage</th>
                <th scope="col">Contact allowed</th>
                <th scope="col">For</th>
                <th scope="col">Updated</th>
              </tr>
            </thead>
            <tbody>
              {found.leads.map((lead) => {
                const company = found.companies.find(
                  (item) => item.id === lead.companyId,
                )!;
                const contact = found.contacts.find(
                  (item) => item.id === lead.contactId,
                );
                const subject = found.subjects.find(
                  (item) => item.id === lead.opportunityId,
                )!;
                return (
                  <tr key={lead.id}>
                    <th scope="row">
                      <a
                        className="provider-link"
                        href={`/growth/${lead.id}?project=${projectId}`}
                      >
                        {leadName(company, contact)}
                      </a>
                    </th>
                    <td>{LEAD_STAGE_LABELS[lead.stage]}</td>
                    <td>
                      {markOn(company, contact)
                        ? "Do not contact"
                        : contact?.markedNamesake
                          ? "Check: same name as a do-not-contact one"
                          : "Yes"}
                    </td>
                    <td>
                      {subject.name}
                      <OriginLabels origin={subject.origin} />
                    </td>
                    <td>{dateTime(lead.updatedAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!ready && (
        <p id="no-subject">
          A lead belongs to a validated opportunity or a venture, and this
          project has none now.{" "}
          <a
            className="provider-link"
            href={`/opportunities?project=${projectId}`}
          >
            View opportunities
          </a>
        </p>
      )}
      {found.companies.length === 0 ? (
        <p>
          A lead names a company.{" "}
          <button type="button" className="link-button" onClick={onCompanies}>
            Add a company first
          </button>
        </p>
      ) : (
        <details>
          <summary>New lead</summary>
          <NewLead
            key={added}
            found={found}
            ready={ready}
            act={async (input) => {
              const error = await act(input);
              if (!error) setAdded((count) => count + 1);
              return error;
            }}
          />
        </details>
      )}
    </section>
  );
}
