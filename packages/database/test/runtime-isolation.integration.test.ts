/** Two checkouts side by side, another listener, and another daemon. */
import { once } from "node:events";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  root,
  shim,
  enter,
  addCheckout,
  cli,
  containers,
  docker,
  id,
  running,
  sql,
  useCheckout,
} from "./runtime-interrupted.support.js";

useCheckout();

/** The one receipt of the current checkout. */
async function receipt() {
  const state = join(root, ".founderos", "runtime");
  const file = (await readdir(state)).find((name) => name.endsWith(".json"))!;
  return {
    path: join(state, file),
    ...(JSON.parse(await readFile(join(state, file), "utf8")) as {
      port: { dev: number };
    }),
  };
}

it("isolates two checkouts from each other and from inherited settings", async () => {
  for (const [name, value] of Object.entries({
    DOCKER_HOST: "tcp://example.invalid:1",
    DOCKER_CONTEXT: "unrelated",
    COMPOSE_PROJECT_NAME: "unrelated",
    COMPOSE_FILE: "unrelated.yml",
    PGHOST: "example.invalid",
    PGPASSWORD: "unrelated",
  }))
    vi.stubEnv(name, value);
  const first = root;
  const up = cli("db:up");
  const second = await addCheckout();
  await Promise.all([up, cli("db:up")]);

  enter(first);
  await sql("CREATE TABLE only_first (n int)");
  const kept = await containers();
  const port = (await receipt()).port.dev;
  // A test database that comes and goes leaves the development one alone.
  await cli("db:test:up");
  await cli("db:test:down");
  expect(await containers()).toEqual(kept);
  const test = `name=founderos-local-${await id()}-test`;
  expect(await docker("ps", "-aq", "--filter", test)).toBe("");
  expect(await docker("network", "ls", "-q", "--filter", test)).toBe("");
  await cli("db:test:up");
  await cli("db:test:down");

  enter(second);
  expect((await containers())[0]![0]).not.toBe(kept[0]![0]);
  expect((await receipt()).port.dev).not.toBe(port);
  expect(await sql("SELECT to_regclass('only_first') IS NULL")).toBe("t");
  await cli("db:down");
  enter(first);
  expect(await containers()).toEqual(kept);
  await cli("db:down");
}, 180_000);

it("keeps its database when a restart changed the device number", async () => {
  await cli("db:up");
  await sql("CREATE TABLE kept (n int)");
  const before = await containers();
  await cli("db:down");
  const { path } = await receipt();
  const saved = JSON.parse(await readFile(path, "utf8")) as { scope: string };
  const scope = JSON.parse(saved.scope) as string[];
  scope[2] = String(Number(scope[2]) + 1);
  const changed = JSON.stringify({ ...saved, scope: JSON.stringify(scope) });
  await writeFile(path, changed);
  await cli("db:up");
  expect(await containers()).toEqual(before);
  expect(await sql("SELECT to_regclass('kept') IS NOT NULL")).toBe("t");
  expect(await readFile(path, "utf8")).toBe(changed);
  await cli("db:down");
}, 180_000);

it("refuses an occupied database port and leaves its listener alone", async () => {
  await cli("db:up");
  await cli("db:down");
  const { port } = await receipt();
  let connections = 0;
  const listener = createServer((socket) => {
    connections++;
    socket.end();
  });
  listener.listen(port.dev, "127.0.0.1");
  await once(listener, "listening");
  try {
    await expect(cli("db:up")).rejects.toThrow(/port is occupied/);
    expect(await running()).toEqual([]);
    expect(connections).toBe(0);
    await once(connect(port.dev, "127.0.0.1").resume(), "close");
    expect(connections).toBe(1);
  } finally {
    listener.close();
  }
}, 180_000);

it("keeps a receipt to the daemon that made it", async () => {
  await cli("db:up");
  const before = await containers();
  const { path } = await receipt();
  const other = "another-daemon-id";
  await writeFile(join(shim, "daemon"), other);
  // No receipt for that daemon: nothing to stop.
  await cli("db:down");
  const copy = join(root, ".founderos", "runtime", `${other}.json`);
  await writeFile(copy, await readFile(path, "utf8"), { mode: 0o600 });
  await expect(cli("db:down")).rejects.toThrow(/different checkout or daemon/);
  await rm(join(shim, "daemon"));
  await rm(copy);
  expect(await containers()).toEqual(before);
  await cli("db:down");
}, 180_000);
