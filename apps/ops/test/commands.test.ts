import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runServices, type Service } from "../src/dev-services.js";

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
