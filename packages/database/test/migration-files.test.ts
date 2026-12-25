import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MIGRATIONS_FOLDER, readMigrations } from "../src/migrations.js";

// Enforces the migration authoring rules in docs/LOCAL_DEVELOPMENT.md.
const folder = fileURLToPath(MIGRATIONS_FOLDER);
const TAG = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*$/;

const snapshotSchema = z.object({
  id: z.uuid(),
  prevId: z.guid(),
  version: z.literal("7"),
  dialect: z.literal("postgresql"),
  tables: z.record(z.string(), z.object({ columns: z.object({}) })),
});
const NO_PARENT = "00000000-0000-0000-0000-000000000000";

type SnapshotFile = { name: string; text: string };

/** Snapshots in journal order. Drizzle Kit reports a bad one but still exits 0. */
function snapshotProblems(files: SnapshotFile[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  let parent = NO_PARENT;
  for (const { name, text } of files) {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      problems.push(`${name} is not valid JSON`);
      continue;
    }
    const snapshot = snapshotSchema.safeParse(json);
    if (!snapshot.success) {
      problems.push(`${name} is not a Drizzle snapshot`);
      continue;
    }
    const { id, prevId } = snapshot.data;
    if (seen.has(id)) problems.push(`${name} repeats the id of another one`);
    if (prevId !== parent) {
      problems.push(`${name} does not continue the snapshot before it`);
    }
    seen.add(id);
    parent = id;
  }
  return problems;
}

async function readSnapshots(): Promise<SnapshotFile[]> {
  return (await readMigrations()).map(({ tag }) => {
    const name = `${tag.slice(0, 4)}_snapshot.json`;
    const file = new URL(`meta/${name}`, MIGRATIONS_FOLDER);
    return { name, text: readFileSync(file, "utf8") };
  });
}

describe("checked-in migrations", () => {
  it("are listed in the journal in index order with descriptive names", async () => {
    const migrations = await readMigrations();
    expect(migrations.length).toBeGreaterThan(0);
    migrations.forEach((migration, position) => {
      expect(migration.index).toBe(position);
      const match = TAG.exec(migration.tag);
      expect(
        match,
        `${migration.tag} must look like 0001_add_owner_sessions`,
      ).not.toBeNull();
      expect(Number(match?.[1])).toBe(position);
    });
  });

  it("are generated in increasing time order, so none is skipped", async () => {
    const migrations = await readMigrations();
    for (let position = 1; position < migrations.length; position += 1) {
      const previous = migrations[position - 1];
      const current = migrations[position];
      expect(
        current?.when,
        `${current?.tag} must be generated after ${previous?.tag}; regenerate it after rebasing`,
      ).toBeGreaterThan(previous?.when ?? 0);
    }
  });

  it("have exactly one SQL file and one snapshot per journal entry", async () => {
    const tags = (await readMigrations())
      .map((migration) => migration.tag)
      .sort();
    const sqlFiles = readdirSync(folder)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => name.replace(/\.sql$/, ""))
      .sort();
    const snapshots = readdirSync(new URL("meta/", MIGRATIONS_FOLDER))
      .filter((name) => name.endsWith("_snapshot.json"))
      .map((name) => name.replace(/_snapshot\.json$/, ""))
      .sort();
    expect(sqlFiles).toEqual(tags);
    expect(snapshots).toEqual(tags.map((tag) => tag.slice(0, 4)));
  });

  it("have snapshots that each continue the one before, in journal order", async () => {
    expect(snapshotProblems(await readSnapshots())).toEqual([]);
  });

  it("fail that check when the last snapshot is damaged or a sibling", async () => {
    const files = await readSnapshots();
    const [before, last] = files.slice(-2);
    if (!before || !last) throw new Error("needs two snapshots");
    const problems = (text: string) =>
      snapshotProblems([...files.slice(0, -1), { ...last, text }]);
    const change = (fields: object) =>
      JSON.stringify({ ...(JSON.parse(last.text) as object), ...fields });
    const { id, prevId } = snapshotSchema.parse(JSON.parse(before.text));

    expect(problems(last.text.slice(0, -10))).toEqual([
      `${last.name} is not valid JSON`,
    ]);
    expect(problems(change({ tables: undefined }))).toEqual([
      `${last.name} is not a Drizzle snapshot`,
    ]);
    // Two branches generated from the same parent.
    expect(problems(change({ prevId }))).toEqual([
      `${last.name} does not continue the snapshot before it`,
    ]);
    expect(problems(change({ id }))).toEqual([
      `${last.name} repeats the id of another one`,
    ]);
  });

  it("contain statements, without destructive drops of schemas or databases", async () => {
    for (const migration of await readMigrations()) {
      expect(migration.statements.length, migration.tag).toBeGreaterThan(0);
      const text = readFileSync(
        new URL(`${migration.tag}.sql`, MIGRATIONS_FOLDER),
        "utf8",
      );
      expect(text, migration.tag).not.toMatch(/\bDROP\s+(SCHEMA|DATABASE)\b/i);
    }
  });
});
