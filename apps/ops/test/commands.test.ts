import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMigrations } from "@founderos/database";
import { describe, expect, it, vi } from "vitest";
import { CommandError, migrate } from "../src/commands.js";
import { runServices, type Service } from "../src/dev-services.js";

// A stand-in pool: answers the history reads and records every other statement.
const database = vi.hoisted(() => ({
  history: [] as { hash: string; created_at: string }[],
  changes: [] as string[],
}));
vi.mock("@founderos/database", async (actual) => {
  const query = (sql: string) => {
    if (sql.includes("to_regclass"))
      return Promise.resolve({
        rows: [{ exists: database.history.length > 0 }],
      });
    if (sql.startsWith("SELECT hash"))
      return Promise.resolve({ rows: database.history });
    if (!/^SELECT pg_advisory_(un)?lock|^(BEGIN|COMMIT)$/.test(sql))
      database.changes.push(sql);
    return Promise.resolve({ rows: [] });
  };
  return {
    ...(await actual<typeof import("@founderos/database")>()),
    createPool: () => ({
      query,
      connect: () => Promise.resolve({ query, release: () => undefined }),
      end: () => Promise.resolve(),
    }),
  };
});

describe("migrate without upgrade", () => {
  const config = {} as Parameters<typeof migrate>[0];
  const record = (count: number) =>
    readMigrations().then((all) =>
      all.slice(0, count).map((migration) => ({
        hash: migration.hash,
        created_at: String(migration.when),
      })),
    );

  it("refuses an upgrade before changing anything", async () => {
    const all = await readMigrations();
    database.history = await record(all.length - 1);
    database.changes = [];
    const error = await migrate(config, { upgrade: false }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CommandError);
    expect((error as Error).message).toMatch(
      /1 pending migration\. Nothing was changed[\s\S]*cannot be undone[\s\S]*Backup and restore[\s\S]*pnpm local:setup/,
    );
    expect(database.changes).toEqual([]);
  });

  it("migrates an empty database", async () => {
    database.history = [];
    database.changes = [];
    const all = await readMigrations();
    expect((await migrate(config, { upgrade: false })).applied).toEqual(
      all.map((migration) => migration.tag),
    );
  });

  it("changes nothing when nothing is pending", async () => {
    database.history = await record(Infinity);
    database.changes = [];
    expect(await migrate(config, { upgrade: false })).toEqual({
      applied: [],
      previouslyApplied: database.history.length,
    });
    expect(
      database.changes.filter((sql) => !/IF NOT EXISTS/.test(sql)),
    ).toEqual([]);
  });

  it("keeps the refusal for a database newer than the code", async () => {
    database.history = [{ hash: "0".repeat(64), created_at: "1" }];
    await expect(migrate(config, { upgrade: false })).rejects.toThrow(
      /does not contain/,
    );
  });

  it("upgrades when asked", async () => {
    const all = await readMigrations();
    database.history = await record(all.length - 1);
    expect((await migrate(config)).applied).toEqual([all.at(-1)!.tag]);
  });
});

async function checkSibling(makeFailure: (cwd: string) => Service) {
  const cwd = await mkdtemp(join(tmpdir(), "founderos-dev-"));
  try {
    // Bound the fixture lifetime even if runServices fails to signal it.
    const clean = await runServices(
      [
        makeFailure(cwd),
        {
          name: "sibling",
          cwd,
          args: [
            "-e",
            `const { writeFileSync } = require('node:fs');
             setTimeout(() => writeFileSync('timed-out', ''), 3000);
             process.on('SIGTERM', () => {
               writeFileSync('stopped', '');
               process.exit(0);
             });
             writeFileSync('ready', '');`,
          ],
        },
      ],
      cwd,
    );
    expect(clean).toBe(false);
    const entries = await readdir(cwd);
    expect(entries).not.toContain("timed-out");
    return entries;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

describe("runServices", () => {
  it("stops the other services when one cannot start", async () => {
    await checkSibling((cwd) => ({
      name: "missing",
      cwd: join(cwd, "missing"),
      args: ["-e", ""],
    }));
  });

  it("stops the other services when one exits", async () => {
    const entries = await checkSibling((cwd) => ({
      name: "exits",
      cwd,
      args: [
        "-e",
        `const { existsSync } = require('node:fs');
         const wait = setInterval(() => {
           if (existsSync('ready')) process.exit(3);
         }, 10);
         setTimeout(() => { clearInterval(wait); process.exit(4); }, 3000);`,
      ],
    }));
    expect(entries).toContain("stopped");
  });

  it.each(["startup", "shutdown", "guard death"])(
    "reconciles the old group after %s without touching a lookalike",
    async (phase) => {
      const cwd = await mkdtemp(join(tmpdir(), "founderos-dev-crash-"));
      const log = join(cwd, "events");
      const service = `
        const { appendFileSync, existsSync } = require('node:fs');
        const tag = process.argv[1];
        const mark = (event) => appendFileSync('events', tag + ':' + event + '\\n');
        let stopping = false;
        const stop = () => {
          if (stopping) return;
          stopping = true;
          mark('stopping');
          setTimeout(() => { mark('stopped'); process.exit(0); }, 500);
        };
        process.on('SIGTERM', stop);
        if (process.send) process.on('disconnect', stop);
        const parent = process.ppid;
        if (tag === 'old' && process.send) {
          const watch = setInterval(() => {
            if (!existsSync('kill-guard')) return;
            clearInterval(watch);
            if (parent > 1 && process.ppid === parent) process.kill(parent, 'SIGKILL');
          }, 20);
        }
        setTimeout(() => process.exit(3), 15_000);
        mark('starting');
      `;
      const moduleUrl = new URL("../src/dev-services.ts", import.meta.url).href;
      const launch = (tag: string) => {
        const list = [{ name: "fixture", cwd, args: ["-e", service, tag] }];
        return spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
          import { runServices } from ${JSON.stringify(moduleUrl)};
          process.exitCode = (await runServices(${JSON.stringify(list)}, ${JSON.stringify(cwd)})) ? 0 : 1;
        `,
          ],
          { stdio: "ignore" },
        );
      };
      const old = launch("old");
      const foreign = spawn(process.execPath, ["-e", service, "foreign"], {
        cwd,
        stdio: "ignore",
      });
      let replacement: ReturnType<typeof launch> | undefined;
      const events = async () =>
        (await readFile(log, "utf8").catch(() => "")).trim().split("\n");
      const wait = (line: string) =>
        expect.poll(events, { timeout: 8_000 }).toContain(line);
      try {
        await wait("foreign:starting");
        await wait("old:starting");
        if (phase === "shutdown") {
          old.kill("SIGTERM");
          await wait("old:stopping");
        }
        const exited = once(old, "exit");
        if (phase === "guard death") {
          await writeFile(join(cwd, "kill-guard"), "");
          expect(await exited).toEqual([1, null]);
        } else {
          old.kill("SIGKILL");
          expect(await exited).toEqual([null, "SIGKILL"]);
        }
        replacement = launch("replacement");
        await wait("replacement:starting");
        expect(
          (await events()).filter((line) => !line.startsWith("foreign:")),
        ).toEqual([
          "old:starting",
          "old:stopping",
          "old:stopped",
          "replacement:starting",
        ]);
        const stopped = once(replacement, "exit");
        replacement.kill("SIGTERM");
        expect(await stopped).toEqual([0, null]);
        expect(foreign.exitCode).toBeNull();
        expect(foreign.signalCode).toBeNull();
        expect(
          (await events()).filter((line) => line.startsWith("foreign:")),
        ).toEqual(["foreign:starting"]);
      } finally {
        for (const child of [old, replacement, foreign]) {
          if (child && child.exitCode === null && child.signalCode === null) {
            const exited = once(child, "exit");
            child.kill(child === foreign ? "SIGKILL" : "SIGTERM");
            await exited;
          }
        }
        await rm(cwd, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
