/** A launcher killed, or left without a reply, while creating a resource. */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
  root,
  shim,
  docker,
  id,
  cli,
  launch,
  alive,
  remove,
  created,
  stopLaunchers,
  replay,
  releaseShim,
  until,
  killDuring,
  refused,
  deliver,
  settled,
  containers,
  running,
  sql,
  withData,
  changePin,
  useCheckout,
} from "./runtime-interrupted.support.js";

useCheckout();

/** Identities of everything this receipt has in Docker. */
async function objects() {
  const own = `name=founderos-local-${await id()}-`;
  const found = await Promise.all([
    docker("ps", "-aq", "--no-trunc", "--filter", own),
    docker("network", "ls", "-q", "--no-trunc", "--filter", own),
    docker("volume", "ls", "-q", "--filter", own),
  ]);
  return found.join("\n").split("\n").filter(Boolean);
}
const requests = ["network create", "volume create", "create --no-recreate"];

it.each(requests)(
  "refuses until the orphaned '%s' has finished, then leaves it alone",
  async (request) => {
    await killDuring("db:up", request);
    await refused();
    await deliver();
    const late = await objects();
    await settled("db:down");
    expect((await cli("db:down")).stderr).toMatch(/abandoned/);
    expect((await cli("db:up")).stderr).toMatch(/abandoned/);
    expect(await objects()).toEqual(expect.arrayContaining(late));
    expect(await running()).toHaveLength(1);
    await cli("db:down");
  },
  180_000,
);

it.each(requests)(
  "uses a fresh name when '%s' was killed with its child",
  async (request) => {
    await killDuring("db:up", request, "before", true);
    expect((await cli("db:down")).stderr).toMatch(/abandoned/);
    expect(await containers()).toEqual([]);
    await cli("db:up");
    expect(await running()).toHaveLength(1);
    await cli("db:down");
  },
  180_000,
);

it.each(requests)(
  "never adopts what an unrecorded '%s' created",
  async (request) => {
    await killDuring("db:up", request, "after");
    await releaseShim();
    const created = await objects();
    await settled("db:down");
    await cli("db:up");
    expect(await objects()).toEqual(expect.arrayContaining(created));
    const [[used]] = (await running()) as [[string]];
    expect(created).not.toContain(used);
    await cli("db:down");
  },
  180_000,
);

it.each(["signal", "nonzero exit"])(
  "abandons a network create lost to a %s, even once it lands",
  async (loss) => {
    await writeFile(join(shim, "unknown"), "network create");
    if (loss === "nonzero exit") await writeFile(join(shim, "exit"), "");
    await expect(cli("db:up")).rejects.toThrow(/Docker network failed/);
    // Later commands succeed once their own result is verified, and warn.
    expect((await cli("db:down")).stderr).toMatch(/may still create/);
    expect((await cli("db:up")).stderr).toMatch(/may still create/);
    // So does every command that only uses the runtime. Their apps are stubs.
    for (const stub of [
      "apps/worker/dist/cli.js",
      "apps/web/src/auth-code.ts",
    ]) {
      await mkdir(dirname(join(root, stub)), { recursive: true });
      await writeFile(join(root, stub), "export {};\n");
    }
    for (const command of ["db:migrate", "worker:health", "auth:code"])
      expect((await cli(command)).stderr).toMatch(/may still create/);
    await replay();
    const late = await objects();
    await cli("db:down");
    await cli("db:up");
    expect(await objects()).toEqual(expect.arrayContaining(late));
    await cli("db:down");
  },
  180_000,
);

it("keeps data reachable when an old create lands after an image change", async () => {
  const old = await withData();
  await cli("db:down");
  await docker("rm", old);
  await writeFile(join(shim, "unknown"), "create --no-recreate");
  await expect(cli("db:up")).rejects.toThrow(/Docker compose failed/);
  await changePin();
  await cli("db:up");
  await replay();
  expect(await containers()).toHaveLength(2);
  await cli("db:down");
  await cli("db:up");
  expect(await sql("SELECT n FROM kept")).toBe("1");
  await cli("db:down");
}, 180_000);

it.each(["volume create", "create --no-recreate"])(
  "does not record what someone else created before its '%s'",
  async (request) => {
    await writeFile(join(shim, "intrude"), request);
    await expect(cli("db:up")).rejects.toThrow(/foreign/);
    const theirs = await objects();
    expect((await cli("db:up")).stderr).toMatch(/abandoned/);
    expect(await objects()).toEqual(expect.arrayContaining(theirs));
    expect(await running()).toHaveLength(1);
    await cli("db:down");
  },
  180_000,
);

it("refuses a journal that abandons a name it has recorded", async () => {
  await cli("db:up");
  await cli("db:down");
  const receipt = await id();
  const journal = join(
    root,
    ".founderos",
    "runtime",
    `${receipt}.dev.resources`,
  );
  const state = JSON.parse(await readFile(journal, "utf8")) as object;
  const abandoned = [`founderos-local-${receipt}-dev_db-data`];
  await writeFile(journal, JSON.stringify({ ...state, abandoned }));
  for (const command of ["db:up", "db:down"])
    await expect(cli(command)).rejects.toThrow(/foreign/);
}, 180_000);

it.each(["before", "while held", "during an unheld request"])(
  "cleanup ends a live launcher %s",
  async (moment) => {
    const [file, reached] = {
      "while held": ["hold", "held"],
      "during an unheld request": ["slow", "slowed"],
    }[moment] ?? ["", ""];
    if (file) await writeFile(join(shim, file), "network create");
    const launcher = launch("db:up");
    if (reached) await until(() => existsSync(join(shim, reached)));
    await stopLaunchers();
    expect(launcher.signalCode).toBe("SIGKILL");
    expect(alive(-launcher.pid!)).toBe(false);
    // Ended before it asked for anything, or its request has landed.
    expect(existsSync(join(shim, "made"))).toBe(moment !== "before");
    if (moment !== "before") expect(await objects()).toHaveLength(1);
  },
  180_000,
);

it("cleanup leaves and reports what it did not see created", async () => {
  await cli("db:up");
  await cli("db:down");
  const receipt = await id();
  const other = `founderos-local-${receipt}-dev_unrelated`;
  const made = await docker("network", "create", other);
  await expect(remove(receipt)).rejects.toThrow(other);
  expect(await docker("network", "ls", "-q", "--no-trunc")).toContain(made);
  await created("network", made);
}, 180_000);

it("does not record a copy that replaced the network it created", async () => {
  await writeFile(join(shim, "swap"), "network create");
  await expect(cli("db:up")).rejects.toThrow(/foreign/);
  const copy = await objects();
  expect((await cli("db:up")).stderr).toMatch(/abandoned/);
  expect(await objects()).toEqual(expect.arrayContaining(copy));
  await cli("db:down");
}, 180_000);
