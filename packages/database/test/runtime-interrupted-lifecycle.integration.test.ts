/** A launcher killed while starting, stopping, removing or migrating. */
import { expect, it } from "vitest";
import {
  launch,
  docker,
  id,
  cli,
  until,
  killDuring,
  refused,
  deliver,
  settled,
  containers,
  sql,
  useCheckout,
} from "./runtime-interrupted.support.js";

useCheckout();

it.each([
  ["start", "db:up"],
  ["stop", "db:down"],
])(
  "never stops short of an orphaned %s from %s; data stays",
  async (request, interrupted) => {
    await cli("db:up");
    await sql("CREATE TABLE kept (n int); INSERT INTO kept VALUES (1)");
    if (request === "start") await cli("db:down");
    await killDuring(interrupted, request);
    await refused();
    await deliver();
    await settled("db:down");
    expect((await containers()).map(([, state]) => state)).not.toContain(
      "running",
    );
    await cli("db:up");
    expect(await sql("SELECT n FROM kept")).toBe("1");
    await cli("db:down");
  },
  180_000,
);

it.each([
  ["start", "db:up"],
  ["stop", "db:down"],
])(
  "replaces the container when a %s from %s was killed with its child",
  async (request, interrupted) => {
    await cli("db:up");
    await sql("CREATE TABLE kept (n int); INSERT INTO kept VALUES (1)");
    if (request === "start") await cli("db:down");
    const [[old]] = (await containers()) as [[string]];
    await killDuring(interrupted, request, "before", true);
    await cli("db:down");
    expect(await containers()).toEqual([]);
    await cli("db:up");
    expect((await containers())[0]![0]).not.toBe(old);
    expect(await sql("SELECT n FROM kept")).toBe("1");
    await cli("db:down");
  },
  180_000,
);

it("uses or stops a container whose start completed", async () => {
  await killDuring("db:up", "start", "after", true);
  const started = (await containers()).map(([container]) => container);
  await cli("db:up");
  expect((await containers()).map(([container]) => container)).toEqual(started);
  await cli("db:down");
  await killDuring("db:up", "start", "after", true);
  await cli("db:down");
  expect(await containers()).toEqual([[started[0], "exited"]]);
}, 180_000);

it.each(["before", "after"] as const)(
  "finishes a removal killed %s Docker got it",
  async (when) => {
    await cli("db:up");
    await cli("db:down");
    const [[old]] = (await containers()) as [[string]];
    await killDuring("db:up", "start", "before", true);
    await killDuring("db:down", "rm", when, true);
    await cli("db:up");
    expect((await containers()).map(([, state]) => state)).toEqual(["running"]);
    expect((await containers())[0]![0]).not.toBe(old);
    await cli("db:down");
  },
  180_000,
);

it.each(["rm", "network rm"])(
  "finishes removing the test database when '%s' was killed",
  async (request) => {
    await cli("db:test:up");
    let named = `name=founderos-local-${await id()}-test`;
    const left = async () => [
      await docker("ps", "-aq", "--filter", named),
      await docker("network", "ls", "-q", "--filter", named),
    ];
    await killDuring("db:test:down", request, "after", true);
    await cli("db:test:down");
    expect(await left()).toEqual(["", ""]);
    await cli("db:test:up");
    // The first receipt was released, so this one has another ID.
    named = `name=founderos-local-${await id()}-test`;
    await cli("db:test:down");
    expect(await left()).toEqual(["", ""]);
  },
  180_000,
);

it("refuses until an orphaned migration has finished", async () => {
  await cli("db:up");
  // Holds the migration runner's advisory lock so the migration stays pending.
  const [[container]] = (await containers()) as [[string]];
  await docker(
    "exec",
    "-d",
    container,
    "psql",
    "-U",
    "founderos",
    "-d",
    "founderos",
    "-c",
    "SELECT pg_advisory_lock(2026121001); SELECT pg_sleep(120)",
  );
  const launcher = launch("db:migrate");
  const exited = new Promise((resolve) => launcher.once("exit", resolve));
  await until(
    async () =>
      (await sql(
        "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'founderos-migrate'",
      )) === "1",
  );
  launcher.kill("SIGKILL");
  await exited;
  await refused();
  await sql(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep%' AND pid <> pg_backend_pid()",
  );
  await settled("db:migrate");
  expect(
    await sql("SELECT count(*) > 0 FROM drizzle.__drizzle_migrations"),
  ).toBe("t");
  await cli("db:down");
}, 180_000);
