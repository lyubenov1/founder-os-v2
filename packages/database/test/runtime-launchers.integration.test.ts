/**
 * The real setup, web and worker launchers, on a disposable copy of this built
 * checkout. Needs `pnpm build`.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { get, type IncomingMessage } from "node:http";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  root,
  shim,
  source,
  exec,
  cli,
  id,
  launch,
  alive,
  until,
  sql,
  useCheckout,
} from "./runtime-interrupted.support.js";

useCheckout();

/** Apps and packages as built; their relative workspace links stay inside. */
async function copyBuild() {
  for (const path of ["apps", "packages"]) {
    await rm(join(root, path), { recursive: true, force: true });
    await cp(join(source, path), join(root, path), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (file) =>
        !/^(\.env.*|\.founderos|cache|test)$/.test(basename(file)) ||
        file.includes("node_modules"),
    });
  }
  await symlink(join(source, "node_modules"), join(root, "node_modules"));
  await cp(join(source, ".node-version"), join(root, ".node-version"));
}

/** Runs the built ops command, with the shim on PATH. */
const ops = (...args: string[]) =>
  exec(process.execPath, ["apps/ops/dist/cli.js", ...args], {
    cwd: root,
    env: { ...process.env, PATH: `${shim}:${process.env.PATH}` },
  });

/** Starts a launcher and waits for the line its service prints when up. */
async function started(command: string, line: RegExp) {
  const launcher = launch(command, "pipe");
  let output = "";
  for (const stream of [launcher.stdout!, launcher.stderr!])
    stream.setEncoding("utf8").on("data", (data) => (output += data));
  await until(() => line.test(output) || launcher.exitCode !== null);
  expect(output).toMatch(line);
  return { launcher, output };
}

/** The answer to a request with headers that `fetch` would not send. */
async function status(
  host: string,
  path: string,
  headers: Record<string, string> = {},
) {
  const call = get(`http://${host}${path}`, { headers });
  const [response] = (await once(call, "response")) as [IncomingMessage];
  response.resume();
  return response.statusCode;
}

/** Kills the launcher alone; everything it started must end by itself. */
async function killed({ launcher }: Awaited<ReturnType<typeof started>>) {
  const exited = once(launcher, "exit");
  launcher.kill("SIGKILL");
  await exited;
  await until(() => !alive(-launcher.pid!));
}

it("creates nothing on stop, health or doctor, then sets up and restarts", async () => {
  await copyBuild();
  const bare = await readdir(root);
  await cli("db:down");
  await cli("db:test:down");
  await expect(cli("worker:health")).rejects.toThrow(/No local runtime/);
  await expect(cli("auth:code")).rejects.toThrow(
    /no running installation.*folder of the app that is open/,
  );
  await expect(ops("doctor", "--json")).rejects.toThrow();
  expect(await readdir(root)).toEqual(bare);
  expect(existsSync(join(shim, "made"))).toBe(false);

  // Setup refuses a workspace inside the checkout.
  // The workspace check refuses links, and macOS links its temp folder.
  const outside = await mkdtemp(
    join(await realpath(tmpdir()), "founderos-workspace-"),
  );
  onTestFinished(() => rm(outside, { recursive: true, force: true }));
  const workspace = join(outside, "workspace");
  // Interrupted after migrating: nothing is registered, so no worker starts.
  await cli("db:up");
  await cli("db:migrate");
  await expect(cli("worker:start")).rejects.toThrow(/pnpm local:setup/);
  await ops("setup", "--workspace", workspace);
  const projects = "SELECT string_agg(id::text, ',') FROM projects";
  const initial = await sql(projects);
  expect(initial).toMatch(/^[0-9a-f-]{36}$/);
  await sql("CREATE TABLE kept (n int); INSERT INTO kept VALUES (1)");
  const env = await readFile(join(root, ".env"), "utf8");
  const note = join(workspace, "brain", "note.md");
  await writeFile(note, "written by the owner\n");
  await ops("setup");
  expect(await readFile(join(root, ".env"), "utf8")).toBe(env);
  expect(await readFile(note, "utf8")).toBe("written by the owner\n");
  expect(await sql("SELECT n FROM kept")).toBe("1");
  expect(await sql(projects)).toBe(initial);

  // The second round proves a plain rerun works after a killed launcher.
  for (let round = 0; round < 2; round++) {
    const web = await started("web:start", /Ready in /);
    const origin = /http:\/\/127\.0\.0\.1:\d+/.exec(web.output)![0];
    const response = await fetch(`${origin}/api/runtime-identity`);
    expect(response.headers.get("X-FounderOS-Runtime")).toBe(await id());
    const worker = await started("worker:start", /founderos_worker_started/);
    await killed(web);
    await killed(worker);
  }
  // Interrupted between the manifest and registration: dev finishes the job.
  const second = join(outside, "second");
  await cp(workspace, second, { recursive: true, preserveTimestamps: true });
  const manifest = join(second, ".founderos", "workspace.json");
  await writeFile(
    manifest,
    JSON.stringify({
      ...(JSON.parse(await readFile(manifest, "utf8")) as object),
      workspaceId: randomUUID(),
    }),
  );
  await writeFile(
    join(root, ".env"),
    env.replace(
      /^FOUNDEROS_WORKSPACE_DIR=.*$/m,
      `FOUNDEROS_WORKSPACE_DIR=${second}`,
    ),
  );
  await expect(cli("worker:start")).rejects.toThrow(/pnpm local:setup/);
  const dev = spawn(process.execPath, ["apps/ops/dist/cli.js", "dev"], {
    cwd: root,
    env: { ...process.env, PATH: `${shim}:${process.env.PATH}` },
    detached: true,
  });
  let output = "";
  for (const stream of [dev.stdout, dev.stderr])
    stream.setEncoding("utf8").on("data", (data) => (output += data));
  try {
    await until(
      () =>
        (/founderos_worker_started/.test(output) && /Ready in /.test(output)) ||
        dev.exitCode !== null,
    );
    expect(output).toMatch(/founderos_worker_started/);
    // The development server must not offer its debugger to a foreign page.
    const own = /http:\/\/(127\.0\.0\.1:\d+)/.exec(output)![1]!;
    const inspector = "/__nextjs_attach-nodejs-inspector";
    expect(await status(own, inspector, { Host: "evil.example" })).toBe(403);
    expect(
      await status(own, inspector, { "Sec-Fetch-Site": "cross-site" }),
    ).toBe(403);
    // Not a page: Next.js cannot compile in this copy with linked packages.
    expect(await status(own, "/_next/static/none")).toBe(404);
  } finally {
    if (dev.exitCode === null) {
      const exited = once(dev, "exit");
      process.kill(-dev.pid!, "SIGINT");
      await exited;
    }
  }
  expect(await sql("SELECT count(*) FROM projects")).toBe("2");
  await cli("db:down");
}, 300_000);
