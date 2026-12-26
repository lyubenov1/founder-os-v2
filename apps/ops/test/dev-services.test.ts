import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const module = fileURLToPath(
  new URL("../src/dev-services.ts", import.meta.url),
);
const idle = 'console.log("ready"); setInterval(() => {}, 1000)';
let checkout: string;

beforeEach(async () => {
  checkout = await mkdtemp(join(tmpdir(), "dev-services-"));
});
afterEach(async () => {
  await rm(checkout, { recursive: true, force: true });
});

function start(env: NodeJS.ProcessEnv = process.env) {
  const services = [{ name: "idle", cwd: checkout, args: ["-e", idle] }];
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runServices } from ${JSON.stringify(module)};
       process.exitCode = (await runServices(${JSON.stringify(services)}, ${JSON.stringify(checkout)})) ? 0 : 1;`,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const seen = new Set<() => void>();
  const add = (chunk: Buffer) => {
    output += chunk.toString();
    for (const check of seen) check();
  };
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  /** Resolves once the output contains the text. */
  const waitFor = (text: string) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (!output.includes(text)) return;
        seen.delete(check);
        resolve();
      };
      seen.add(check);
      check();
    });
  return { child, output: () => output, waitFor };
}

const lines = (output: string) => output.trimEnd().split("\n");

it("says a second start of the same checkout seems to be running already", async () => {
  const first = start();
  try {
    // Services start only once their guard holds the checkout lock.
    await first.waitFor("[idle] ready");
    const second = start();
    const [code] = (await once(second.child, "exit")) as [number | null];
    expect(code).toBe(1);
    const [line, ...rest] = lines(second.output());
    expect(rest).toEqual([]);
    expect(line).toMatch(
      /^\[dev\] FounderOS seems to be running already from this checkout; stop it \(Ctrl-C in its terminal\), then start again\./,
    );
    if (process.platform !== "linux")
      expect(line).toMatch(
        /If it is not, find the program that uses 127\.0\.0\.1:\d+ and stop it\.$/,
      );
  } finally {
    first.child.kill("SIGINT");
    await once(first.child, "exit");
  }
}, 40_000);

it("does not call a lock that fails for another reason a running start", async () => {
  // The exclusive lock listener fails as if access were denied.
  const preload = join(checkout, "deny-lock.mjs");
  await writeFile(
    preload,
    `import net from "node:net";
     const listen = net.Server.prototype.listen;
     net.Server.prototype.listen = function (options, ...rest) {
       if (!options?.exclusive) return listen.call(this, options, ...rest);
       process.nextTick(() =>
         this.emit("error", Object.assign(new Error("denied"), { code: "EACCES" })),
       );
       return this;
     };`,
  );
  const run = start({
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  });
  const [code] = (await once(run.child, "exit")) as [number | null];
  expect(code).toBe(1);
  expect(lines(run.output())).toEqual([
    "[dev] This checkout's service lock could not be taken; no services were started.",
  ]);
}, 40_000);
