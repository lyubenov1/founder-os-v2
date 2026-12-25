import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MIGRATIONS_FOLDER } from "../src/migrations.js";

/** A copy of the migrations up to and including `lastIndex`, to build an older database. */
export async function migrationsThrough(lastIndex: number) {
  const directory = await mkdtemp(join(tmpdir(), "founderos-migrations-"));
  await cp(MIGRATIONS_FOLDER, directory, { recursive: true });
  const journalPath = join(directory, "meta/_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= lastIndex);
  await writeFile(journalPath, JSON.stringify(journal));
  return {
    folder: pathToFileURL(`${directory}/`),
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}
