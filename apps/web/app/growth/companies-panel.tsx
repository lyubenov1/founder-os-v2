"use client";

import { useState, type ReactNode } from "react";
import {
  NAMESAKE_WARNING,
  type Company,
  type Contact,
  type GrowthOverview,
} from "../../src/growth/client";
import type { ApiError } from "../../src/opportunities/client";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";
import { EditItem } from "../ventures/edit-item";
import { MarkPanel } from "./mark-panel";

/** An `act` that keeps which record has the refused identifier already. */
function useDuplicate(act: Act): [Act, ReactNode] {
  const [existing, setExisting] = useState("");
  return [
    async (input) => {
      const error: (ApiError & { existingId?: string }) | null =
        await act(input);
      setExisting(error?.existingId ?? "");
      return error;
    },
    existing && (
      <p>
        <a className="provider-link" href={`#record-${existing}`}>
          Go to the existing record
        </a>
      </p>
    ),
  ];
}

const FIXED = " (it cannot change once saved)";

function Field({
  name,
  label,
  value,
  required = false,
  fixed = false,
  maxLength,
}: {
  name: string;
  label: string;
  value?: string | null | undefined;
  required?: boolean;
  /** Shown but not editable, because it is an identifier already saved. */
  fixed?: boolean;
  maxLength: number;
}) {
  return (
    <label>
      {label}
      <input
        name={name}
        defaultValue={value ?? ""}
        required={required}
        readOnly={fixed}
        maxLength={maxLength}
      />
    </label>
  );
}

function CompanyInputs({ value }: { value?: Company }) {
  return (
    <>
      <Field
        name="name"
        label="Company name"
        value={value?.name}
        required
        maxLength={200}
      />
      <Field
        name="domain"
        label={`Web domain, such as example.com${FIXED}`}
        value={value?.domain}
        fixed={Boolean(value?.domain)}
        maxLength={1000}
      />
      <Field
        name="profile"
        label={`Public profile page${FIXED}`}
        value={value?.profile}
        fixed={Boolean(value?.profile)}
        maxLength={1000}
      />
      <Field
        name="source"
        label="Source: where you found this"
        value={value?.source}
        required
        maxLength={1000}
      />
    </>
  );
}

const companyFields = (data: FormData) => ({
  name: text(data, "name"),
  domain: text(data, "domain"),
  profile: text(data, "profile"),
  source: text(data, "source"),
});

function ContactInputs({ value }: { value?: Contact }) {
  return (
    <>
      <Field
        name="name"
        label="Contact name"
        value={value?.name}
        required
        maxLength={200}
      />
      <Field
        name="role"
        label="Role in the company (leave empty when unknown)"
        value={value?.role}
        maxLength={200}
      />
      <Field
        name="email"
        label={`Professional email address${FIXED}`}
        value={value?.email}
        fixed={Boolean(value?.email)}
        maxLength={1000}
      />
      <Field
        name="profile"
        label={`Public professional profile page${FIXED}`}
        value={value?.profile}
        fixed={Boolean(value?.profile)}
        maxLength={1000}
      />
      <Field
        name="source"
        label="Source: where you found this"
        value={value?.source}
        required
        maxLength={1000}
      />
    </>
  );
}

const contactFields = (data: FormData) => ({
  name: text(data, "name"),
  role: text(data, "role"),
  email: text(data, "email"),
  profile: text(data, "profile"),
  source: text(data, "source"),
});

function ContactCard({
  contact,
  covered,
  act,
}: {
  contact: Contact;
  /** The company is marked, which covers this contact. */
  covered: boolean;
  act: Act;
}) {
  const [actHere, link] = useDuplicate(act);
  return (
    <article
      className="experiment"
      id={`record-${contact.id}`}
      tabIndex={-1}
      aria-label={contact.name}
    >
      <h4>{contact.name}</h4>
      <p>Role: {contact.role || "Unknown"}</p>
      <p>Email: {contact.email ?? "Unknown"}</p>
      <p>Profile page: {contact.profile ?? "Unknown"}</p>
      <p>Source: {contact.source}</p>
      {covered && <p>Covered by the do-not-contact mark of the company.</p>}
      {contact.markedNamesake && !contact.doNotContact.marked && (
        <p>
          <strong>Check first.</strong> {NAMESAKE_WARNING}
        </p>
      )}
      <MarkPanel
        target={{ companyId: null, contactId: contact.id }}
        name={contact.name}
        state={contact.doNotContact}
        act={act}
      />
      <EditItem
        item={contact}
        label={contact.name}
        request={(data, saved) => ({
          action: "edit_contact",
          id: saved.id,
          expectedRevision: saved.revision,
          fields: contactFields(data),
        })}
        inputs={(shown) => <ContactInputs value={shown} />}
        act={actHere}
      />
      {link}
    </article>
  );
}

function CompanyCard({
  company,
  contacts,
  act,
}: {
  company: Company;
  contacts: Contact[];
  act: Act;
}) {
  const [editHere, editLink] = useDuplicate(act);
  const [addHere, addLink] = useDuplicate(act);
  /** The contacts of the same name that the last attempt was refused for. */
  const [alike, setAlike] = useState<string[]>([]);
  const addPerson: Act = async (input) => {
    const error: (ApiError & { existingIds?: string[] }) | null =
      await addHere(input);
    if (error?.existingIds) setAlike(error.existingIds);
    return error;
  };
  const form = useAddForm(addPerson, (data, id) => ({
    action: "add_contact",
    id,
    companyId: company.id,
    otherThan: data.has("someoneElse") ? alike : [],
    fields: contactFields(data),
  }));
  return (
    <article
      className="experiment"
      id={`record-${company.id}`}
      tabIndex={-1}
      aria-label={company.name}
    >
      <h3>{company.name}</h3>
      <p>Web domain: {company.domain ?? "Unknown"}</p>
      <p>Profile page: {company.profile ?? "Unknown"}</p>
      <p>Source: {company.source}</p>
      <MarkPanel
        target={{ companyId: company.id, contactId: null }}
        name={company.name}
        state={company.doNotContact}
        act={act}
      />
      <EditItem
        item={company}
        label={company.name}
        request={(data, saved) => ({
          action: "edit_company",
          id: saved.id,
          expectedRevision: saved.revision,
          fields: companyFields(data),
        })}
        inputs={(shown) => <CompanyInputs value={shown} />}
        act={editHere}
      />
      {editLink}
      <details>
        <summary aria-label={`New contact at ${company.name}`}>
          New contact
        </summary>
        <form
          className="opportunity-form"
          aria-label={`New contact at ${company.name}`}
          onChange={form.onChange}
          onSubmit={form.onSubmit}
          onReset={() => setAlike([])}
        >
          <p>Enter an email address, a profile page or both.</p>
          <ContactInputs />
          {alike.length > 0 && (
            <>
              <p>
                If it is the same person, do not add them again. A missing
                address can be added there with Edit, so that do-not-contact
                covers it:
              </p>
              <ul className="document-list">
                {contacts
                  .filter((contact) => alike.includes(contact.id))
                  .map((contact) => (
                    <li key={contact.id}>
                      <a
                        className="provider-link"
                        href={`#record-${contact.id}`}
                      >
                        {contact.name} ({contact.email ?? contact.profile})
                      </a>
                      {contact.doNotContact.marked && ", do not contact"}
                    </li>
                  ))}
              </ul>
              <label className="inline">
                {/* A tick is about the people listed, and not about later ones. */}
                <input key={alike.join()} type="checkbox" name="someoneElse" />{" "}
                This is someone else with the same name
              </label>
            </>
          )}
          <button
            type="submit"
            className="secondary-button"
            disabled={form.busy}
          >
            Add contact
          </button>
          <Refused form={form} />
          {addLink}
        </form>
      </details>
      {contacts.length === 0 ? (
        <p>No contacts yet.</p>
      ) : (
        <div className="company-contacts">
          {contacts.map((contact) => (
            <ContactCard
              key={contact.id}
              contact={contact}
              covered={company.doNotContact.marked}
              act={act}
            />
          ))}
        </div>
      )}
    </article>
  );
}

export function CompaniesPanel({
  found,
  act,
}: {
  found: GrowthOverview;
  act: Act;
}) {
  const [addHere, link] = useDuplicate(act);
  const form = useAddForm(addHere, (data, id) => ({
    action: "add_company",
    id,
    fields: companyFields(data),
  }));
  return (
    <section className="panel detail-panel" aria-label="Companies and contacts">
      <p>
        Only professional details that are publicly available belong here. Do
        not enter anything about a person’s private life.
      </p>
      <details>
        <summary>New company</summary>
        <form
          className="opportunity-form"
          aria-label="New company"
          onChange={form.onChange}
          onSubmit={form.onSubmit}
        >
          <p>Enter a web domain, a profile page or both.</p>
          <CompanyInputs />
          <button
            type="submit"
            className="secondary-button"
            disabled={form.busy}
          >
            Add company
          </button>
          <Refused form={form} />
          {link}
        </form>
      </details>
      {found.companies.length === 0 && <p>No companies yet.</p>}
      {found.companies.map((company) => (
        <CompanyCard
          key={company.id}
          company={company}
          contacts={found.contacts.filter(
            (contact) => contact.companyId === company.id,
          )}
          act={act}
        />
      ))}
    </section>
  );
}
