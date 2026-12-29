import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { request as send, type IncomingHttpHeaders } from "node:http";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { test } from "./fixtures.js";

/*
 * Every API route over real HTTP, taken from the route files, so a new route
 * is covered without a change here. Raw requests: a browser would not send
 * these headers.
 */

test.use({ fixtureProvider: true });

const api = fileURLToPath(new URL("../../apps/web/app/api", import.meta.url));
/** Routes with their own guards and tests. */
const own = /^(auth|codex-plan)\/|^(onboarding|runtime-identity)$/;
const routes = readdirSync(api, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith("route.ts"))
  .map((file) => ({
    path: relative(api, join(api, file)).replace(/\/route\.ts$/, ""),
    methods: [
      ...readFileSync(join(api, file), "utf8").matchAll(
        /export (?:const|(?:async )?function) (GET|HEAD|POST|PUT|PATCH|DELETE)\b/g,
      ),
    ].map((match) => match[1]!),
  }))
  .filter(({ path }) => !own.test(path))
  .sort((a, b) => a.path.localeCompare(b.path));
const all = ["GET", "POST", "PUT", "PATCH", "DELETE"];
/** Handlers that take no body; the unit test shows they never read one. */
const bodyless =
  /^(knowledge\/\[proposalId\]\/(apply|undo)|runs\/\[runId\]\/cancel|documents\/(reindex|preferences\/copy)|documents\/\[documentId\]\/(exclude|include))$/;

/** The largest body each group of routes accepts; all others take 1 MiB. */
const bodyLimits: Record<string, number> = {
  documents: 7 * 1024 * 1024,
  knowledge: 7 * 1024 * 1024,
  opportunities: 512 * 1024,
  signals: 8 * 200 * 1024,
  ventures: 512 * 1024,
};

type Answer = { status: number; headers: IncomingHttpHeaders; body: string };

function call(
  port: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
  unfinished = false,
) {
  return new Promise<Answer>((resolve, reject) => {
    let answered = false;
    const request = send(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        setHost: false,
        headers: {
          ...headers,
          ...(body !== undefined && !unfinished
            ? { "content-length": String(Buffer.byteLength(body)) }
            : {}),
        },
      },
      (response) => {
        answered = true;
        let text = "";
        const done = () => {
          resolve({
            status: response.statusCode!,
            headers: response.headers,
            body: text,
          });
          if (unfinished) request.destroy();
        };
        response.setEncoding("utf8").on("data", (part: string) => {
          text += part;
        });
        response.on("end", done).on("error", done);
      },
    );
    request.on("error", (error) => {
      if (!answered) reject(error);
    });
    if (!unfinished) {
      request.end(body);
      return;
    }
    // A refusal must not wait for the rest of the body. Nothing more is sent,
    // because a server that closes with unread data resets the connection, and
    // the answer can be lost.
    request.setTimeout(10_000, () =>
      request.destroy(new Error(`No answer to an open ${method} ${path}`)),
    );
    if (body === undefined) request.flushHeaders();
    else request.write(body);
  });
}

test("every API route refuses foreign requests over HTTP", async ({
  page,
  slot,
}, info) => {
  test.skip(info.project.name !== "desktop", "No browser layout involved");
  await page.goto(`${slot.origin}/onboarding`);
  const { tracing } = page.context();
  await tracing.stopChunk();
  try {
    await page.getByLabel("One-time code").fill(await slot.issueOwnerCode());
  } finally {
    await tracing.startChunk();
  }
  await page.getByLabel("One-time code").press("Enter");
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
  const { port, host } = new URL(slot.origin);
  const cookie = (await page.context().cookies(slot.origin))
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
  const good: Record<string, string> = {
    host,
    origin: slot.origin,
    cookie,
    "x-founderos-request": "1",
    "content-type": "application/json",
  };
  const without = (name: string) =>
    Object.fromEntries(Object.entries(good).filter(([key]) => key !== name));
  const listed = JSON.parse(
    (await call(port, "GET", "/api/projects", good)).body,
  ) as { projects: { id: string }[] };
  const project = listed.projects[0]!.id;
  for (const { path, methods } of routes) {
    const url = `/api/${path
      .replace("[seq]", "1")
      .replace(/\[[^\]]+\]/g, () => randomUUID())}?project=${project}`;
    for (const method of methods) {
      const probe = async (
        name: string,
        headers: Record<string, string>,
        body?: string,
        unfinished = false,
      ) => {
        const answer = await call(port, method, url, headers, body, unfinished);
        expect
          .soft(answer.headers["cache-control"], `${method} ${path} ${name}`)
          .toMatch(/no-store/);
        return answer.status;
      };
      const label = `${method} ${path}`;
      const write = method === "GET" ? undefined : "{}";
      expect
        .soft(await probe("session", without("cookie"), write), label)
        .toBe(401);
      expect
        .soft(
          await probe(
            "origin",
            { ...good, origin: "https://foreign.invalid" },
            write,
          ),
          label,
        )
        .toBe(403);
      expect
        .soft(
          await probe("host", { ...good, host: "foreign.invalid" }, write),
          label,
        )
        .toBe(403);
      expect
        .soft(
          await probe(
            "site",
            { ...good, "sec-fetch-site": "cross-site" },
            write,
          ),
          label,
        )
        .toBe(403);
      if (method !== "GET") {
        expect
          .soft(
            await probe("header", without("x-founderos-request"), write),
            label,
          )
          .toBe(403);
        expect
          .soft(await probe("noOrigin", without("origin"), write), label)
          .toBe(403);
        if (!bodyless.test(path)) {
          expect
            .soft(
              await probe(
                "type",
                { ...good, "content-type": "text/plain" },
                "{}",
              ),
              label,
            )
            .toBe(400);
          const tooLarge = (bodyLimits[path.split("/")[0]!] ?? 1024 * 1024) + 1;
          const declared = { ...good, "content-length": String(tooLarge) };
          expect
            .soft(await probe("big", declared, undefined, true), label)
            .toBe(400);
          expect
            .soft(
              await probe("bigChunked", good, "x".repeat(tooLarge), true),
              label,
            )
            .toBe(400);
        }
      }
    }
    for (const method of all.filter((m) => !methods.includes(m)))
      expect
        .soft((await call(port, method, url, good)).status, `${method} ${path}`)
        .toBe(405);
  }

  // The same valid body: refused and without effect, then accepted.
  const fields = { name: "Probe" };
  const valid: [string, string, unknown][] = [
    ["POST", "signals", { content: "Probe signal" }],
    ["POST", "opportunities", { id: randomUUID(), fields }],
    ["POST", "context", { ownerProfile: true }],
    [
      "POST",
      "documents",
      { scope: "project", path: "knowledge/probe.md", content: "# Probe" },
    ],
  ];
  for (const [method, path, body] of valid) {
    const url = `/api/${path}?project=${project}`;
    const read = async () => (await call(port, "GET", url, good)).body;
    const before = await read();
    const text = JSON.stringify(body);
    for (const headers of [
      without("cookie"),
      without("x-founderos-request"),
      { ...good, origin: "https://foreign.invalid" },
      { ...good, "content-type": "text/plain" },
      { ...good, "content-type": "application/x-www-form-urlencoded" },
    ])
      expect(
        (await call(port, method, url, headers, text)).status,
      ).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(await read()), path).toMatchObject(
      Object.fromEntries(
        Object.entries(JSON.parse(before) as object).filter(
          ([key]) => key !== "watcher",
        ),
      ),
    );
    expect(
      (await call(port, method, url, good, text)).status,
      path,
    ).toBeLessThan(300);
  }

  const { signals } = JSON.parse(
    (await call(port, "GET", `/api/signals?project=${project}`, good)).body,
  ) as { signals: { id: string }[] };
  const { opportunities } = JSON.parse(
    (await call(port, "GET", `/api/opportunities?project=${project}`, good))
      .body,
  ) as { opportunities: { id: string }[] };
  // Pages: no record text without a session, never cached, no foreign Host.
  for (const path of [
    "/",
    "/signals",
    `/signals/${signals[0]!.id}`,
    "/opportunities",
    `/opportunities/${opportunities[0]!.id}`,
    "/ventures",
    `/ventures/${randomUUID()}`,
    "/memory",
    "/documents",
    "/runs",
    `/runs/${randomUUID()}`,
    "/approvals",
  ]) {
    const url = `${path}?project=${project}`;
    const anonymous = await call(port, "GET", url, { host });
    expect.soft(anonymous.body, path).not.toContain("Probe signal");
    expect.soft(anonymous.body, path).not.toContain("Default project");
    expect.soft(anonymous.body, path).toContain("One-time code");
    const signed = await call(port, "GET", url, { host, cookie });
    expect.soft(signed.status, path).toBe(200);
    expect.soft(signed.headers["cache-control"], path).toMatch(/no-store/);
    const foreign = await call(port, "GET", url, {
      host: "foreign.invalid",
      cookie,
    });
    expect.soft(foreign.status, `${path} foreign host`).toBe(404);
    expect.soft(foreign.body, path).not.toContain("Default project");
  }
});
