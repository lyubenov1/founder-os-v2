import { schema, type Database } from "@founderos/database/connection";
import { and, eq, or, sql } from "drizzle-orm";
import {
  companyAddSchema,
  companyEditSchema,
  contactAddSchema,
  contactEditSchema,
} from "./growth-inputs.js";
import type { Reader } from "./growth-marks.js";
import { sameName } from "./growth-rules.js";
import { rejected, type Tx } from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";
import { sqlStateOf } from "./sql-state.js";
import { holds } from "./venture-shared.js";

/*
 * Companies and contacts. The database keeps each identifier once in a
 * project, so of two entries at the same moment one is refused. A contact with
 * the name of another at the company is added only when the owner says that it
 * is someone else; nothing is ever merged.
 */

const { growthCompanies: companies, growthContacts: contacts } = schema;

type Identifiers = {
  domain?: string | null;
  email?: string | null;
  profile: string | null;
};

/** Another record of the project with one of these identifiers. */
async function duplicateOf(
  source: Reader,
  table: typeof companies | typeof contacts,
  projectId: string,
  id: string,
  fields: Identifiers,
) {
  const main = "domain" in table ? table.domain : table.email;
  const value = fields.domain ?? fields.email;
  const rows = await source
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.projectId, projectId),
        or(
          value ? eq(main, value) : undefined,
          fields.profile
            ? eq(sql`lower(${table.profile})`, fields.profile.toLowerCase())
            : undefined,
        ),
      ),
    );
  return rows.find((row) => row.id !== id)?.id;
}

const duplicate = (existingId: string) => ({
  ...rejected("duplicate"),
  existingId,
});

/** An identifier can be filled in, but not changed or removed. */
const fixed = (was: string | null | undefined, sent: string | null) =>
  was !== null && was !== undefined && was !== sent;

export function createGrowthRecordStore(db: Database) {
  /** Adds the row, or says which record has the ID or an identifier. */
  async function add(
    tx: Tx,
    projectId: string,
    table: typeof companies | typeof contacts,
    row: { id: string } & Identifiers,
  ) {
    // Both tables take the columns that `row` was built for.
    const target = table as typeof companies;
    const values = { ...row, projectId } as typeof companies.$inferInsert;
    const [added] = await tx
      .insert(target)
      .values(values)
      .onConflictDoNothing()
      .returning({ id: target.id });
    if (added) return { status: "ok" as const, id: row.id };
    const [kept] = await tx.select().from(target).where(eq(target.id, row.id));
    if (kept) {
      if (kept.projectId !== projectId) return rejected("conflict");
      return holds(kept, values)
        ? { status: "ok" as const, id: row.id }
        : rejected("already_added");
    }
    const existing = await duplicateOf(tx, table, projectId, row.id, row);
    return existing ? duplicate(existing) : rejected("conflict");
  }

  async function edit(
    projectId: string,
    table: typeof companies | typeof contacts,
    sent: {
      id: string;
      expectedRevision: number;
      fields: Identifiers & { name: string };
    },
  ) {
    const target = table as typeof companies;
    const { id, expectedRevision, fields } = sent;
    if (!isUuid(projectId)) return rejected("not_found");
    try {
      return await db.transaction(async (tx) => {
        const own = and(eq(target.id, id), eq(target.projectId, projectId));
        const [row] = await tx
          .select()
          .from(target)
          .where(own)
          .for("no key update");
        if (!row) return rejected("not_found");
        if (row.revision !== expectedRevision) return rejected("stale");
        const was = row as Identifiers;
        if (
          fixed(was.domain, fields.domain ?? null) ||
          fixed(was.email, fields.email ?? null) ||
          fixed(was.profile, fields.profile)
        ) {
          return rejected("identifier_fixed");
        }
        await tx
          .update(target)
          .set({
            ...(fields as Partial<typeof companies.$inferInsert>),
            revision: row.revision + 1,
            updatedAt: sql`now()`,
          })
          .where(own);
        return { status: "ok" as const };
      });
    } catch (error) {
      if (sqlStateOf(error) !== "23505") throw error;
      const existing = await duplicateOf(db, table, projectId, id, fields);
      if (!existing) throw error;
      return duplicate(existing);
    }
  }

  return {
    async addCompany(projectId: string, input: unknown) {
      const parsed = companyAddSchema.safeParse(input);
      if (!parsed.success || !isUuid(projectId)) {
        return rejected("invalid_input");
      }
      const { id, fields } = parsed.data;
      return db.transaction((tx) =>
        add(tx, projectId, companies, { ...fields, id }),
      );
    },

    async editCompany(projectId: string, input: unknown) {
      const parsed = companyEditSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      return edit(projectId, companies, parsed.data);
    },

    async addContact(projectId: string, input: unknown) {
      const parsed = contactAddSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { id, companyId, otherThan, fields } = parsed.data;
      if (!isUuid(projectId)) return rejected("not_found");
      return db.transaction(async (tx) => {
        // Held, so that of two entries of one name the second sees the first.
        const [company] = await tx
          .select({ id: companies.id })
          .from(companies)
          .where(
            and(
              eq(companies.id, companyId),
              eq(companies.projectId, projectId),
            ),
          )
          .for("no key update");
        if (!company) return rejected("not_found");
        const row = { ...fields, id, companyId };
        const people = await tx
          .select({ id: contacts.id, name: contacts.name })
          .from(contacts)
          .where(eq(contacts.companyId, companyId));
        const alike = people
          .filter(({ name }) => sameName(name, fields.name))
          .map((person) => person.id);
        if (
          !people.some((person) => person.id === id) &&
          alike.some((person) => !otherThan.includes(person)) &&
          !(await duplicateOf(tx, contacts, projectId, id, row))
        ) {
          return { ...rejected("possible_duplicate"), existingIds: alike };
        }
        return add(tx, projectId, contacts, row);
      });
    },

    async editContact(projectId: string, input: unknown) {
      const parsed = contactEditSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      return edit(projectId, contacts, parsed.data);
    },
  };
}
