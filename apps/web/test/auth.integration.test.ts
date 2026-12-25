import {
  createDatabase,
  createPool,
  runMigrations,
  schema,
  type Database,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import {
  createOwnerStore,
  localWebConfig,
  type OwnerStore,
} from "@founderos/security";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuthRoutes } from "../src/auth-routes";
import { csrfHeader } from "../src/csrf";
import { createOnboardingRoute } from "../src/onboarding-route";
import { readOwnerSession } from "../src/owner-session";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3001" });
let db: Database;
let store: OwnerStore;
let dispose: (() => Promise<void>) | undefined;
let routes: ReturnType<typeof createAuthRoutes>;

function request(
  method = "GET",
  cookie?: string,
  code?: string,
  headers?: Record<string, string>,
) {
  return new Request(config.origin, {
    method,
    headers: {
      host: config.host,
      ...(method !== "GET" && { origin: config.origin, [csrfHeader]: "1" }),
      ...(cookie && { cookie }),
      ...(code !== undefined && { "content-type": "application/json" }),
      ...headers,
    },
    body: code === undefined ? undefined : JSON.stringify({ code }),
  });
}

function browserCookie(response: Response) {
  const full = response.headers.get("set-cookie");
  expect(full).toContain("; HttpOnly; Secure; SameSite=Strict");
  const pair = full?.split(";")[0];
  if (!pair) throw new Error("Missing session cookie");
  return pair;
}

const ownerOf = (request: Request) =>
  readOwnerSession(request.headers, config, () => store);

beforeAll(async () => {
  const fixture = await createTestDatabase();
  const pool = createPool(fixture.config, {
    applicationName: "founderos-auth-test",
  });
  dispose = async () => {
    try {
      await pool.end();
    } finally {
      await fixture.drop();
    }
  };
  await runMigrations(pool);
  db = createDatabase(pool);
  store = createOwnerStore(db);
});

afterAll(async () => {
  await dispose?.();
});

beforeEach(() => {
  routes = createAuthRoutes(config, () => store);
});

describe("local owner routes with PostgreSQL", () => {
  it("redeems the first code once even with two simultaneous requests", async () => {
    const code = await store.issueCode();
    const [grant] = await db.select().from(schema.ownerSignInGrants);
    expect(grant?.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(grant?.codeHash).not.toBe(code);
    const responses = await Promise.all([
      routes.signIn(request("POST", undefined, code)),
      routes.signIn(request("POST", undefined, code)),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 401,
    ]);
    const success = responses.find((response) => response.ok);
    if (!success) throw new Error("Expected one successful sign-in");
    const cookie = browserCookie(success);
    const owners = await db.select().from(schema.owners);
    expect(owners).toHaveLength(1);
    const [session] = await db.select().from(schema.ownerSessions);
    expect(session?.tokenHash).not.toBe(cookie.split("=")[1]);
    expect(await ownerOf(request())).toBe("sign_in_required");
    expect(await ownerOf(request("GET", cookie))).toMatchObject({
      id: expect.any(Number) as number,
    });
  });

  it("rejects replaced and expired codes and does not create another owner", async () => {
    const replaced = await store.issueCode();
    const expired = await store.issueCode();
    await db.update(schema.ownerSignInGrants).set({ expiresAt: new Date(0) });
    expect(
      (await routes.signIn(request("POST", undefined, replaced))).status,
    ).toBe(401);
    expect(
      (await routes.signIn(request("POST", undefined, expired))).status,
    ).toBe(401);
    const fresh = await store.issueCode();
    expect(
      (await routes.signIn(request("POST", undefined, fresh))).status,
    ).toBe(200);
    expect(await db.select().from(schema.owners)).toHaveLength(1);
  });

  it("rejects bad hosts or origins and requires CSRF protection before sign-in or logout", async () => {
    const code = await store.issueCode();
    const rejected: Record<string, string>[] = [
      { host: "founderos.evil:3001", "x-forwarded-host": config.host },
      { origin: "http://127.0.0.1:3002" },
      { origin: "null" },
      { origin: "" },
      { [csrfHeader]: "" },
      { "sec-fetch-site": "cross-site" },
    ];
    for (const headers of rejected) {
      const result = await routes.signIn(
        request("POST", undefined, code, headers),
      );
      expect(result.status).toBe(403);
      expect(result.headers.get("access-control-allow-origin")).toBeNull();
    }
    const cookie = browserCookie(
      await routes.signIn(request("POST", undefined, code)),
    );
    expect(
      await ownerOf(request("GET", cookie, undefined, { host: "evil.test" })),
    ).toBe("request_rejected");
    expect(
      (
        await routes.signOut(
          request("DELETE", cookie, undefined, { [csrfHeader]: "" }),
        )
      ).status,
    ).toBe(403);
    expect(await ownerOf(request("GET", cookie))).toMatchObject({
      id: expect.any(Number) as number,
    });
    const revoked = await routes.signOut(request("DELETE", cookie));
    expect(revoked.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await ownerOf(request("GET", cookie))).toBe("sign_in_required");
  });

  it("rotates the old session on sign-in and refuses an expired or duplicate cookie", async () => {
    const previous = browserCookie(
      await routes.signIn(request("POST", undefined, await store.issueCode())),
    );
    const next = browserCookie(
      await routes.signIn(request("POST", previous, await store.issueCode())),
    );
    expect(await ownerOf(request("GET", previous))).toBe("sign_in_required");
    expect(await ownerOf(request("GET", next))).toMatchObject({
      id: expect.any(Number) as number,
    });
    expect(await ownerOf(request("GET", `${next}; ${next}`))).toBe(
      "sign_in_required",
    );
    await db.update(schema.ownerSessions).set({ expiresAt: new Date(0) });
    expect(await ownerOf(request("GET", next))).toBe("sign_in_required");
  });

  it("completes onboarding once through an active owner session", async () => {
    const complete = createOnboardingRoute(config, () => store);
    const cookie = browserCookie(
      await routes.signIn(request("POST", undefined, await store.issueCode())),
    );
    expect(
      (await db.select().from(schema.owners))[0]?.onboardingCompletedAt,
    ).toBeNull();
    expect((await complete(request("PUT"))).status).toBe(401);
    expect(
      (
        await complete(
          request("PUT", cookie, undefined, { origin: "https://foreign.test" }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await complete(request("PUT", cookie, undefined, { [csrfHeader]: "" })))
        .status,
    ).toBe(403);
    expect(
      (await db.select().from(schema.owners))[0]?.onboardingCompletedAt,
    ).toBeNull();

    const results = await Promise.all([
      complete(request("PUT", cookie)),
      complete(request("PUT", cookie)),
    ]);
    expect(results.map(({ status }) => status)).toEqual([204, 204]);
    const completedAt = (await db.select().from(schema.owners))[0]
      ?.onboardingCompletedAt;
    expect(completedAt).toBeInstanceOf(Date);

    await routes.signOut(request("DELETE", cookie));
    expect((await complete(request("PUT", cookie))).status).toBe(401);
    const returning = await routes.signIn(
      request("POST", undefined, await store.issueCode()),
    );
    const next = browserCookie(returning);
    expect(await returning.json()).toMatchObject({ onboardingPending: false });
    expect((await complete(request("PUT", next))).status).toBe(204);
    expect(
      (await db.select().from(schema.owners))[0]?.onboardingCompletedAt,
    ).toEqual(completedAt);
  });

  it("bounds and validates bodies, limits attempts and returns sanitized failures", async () => {
    const invalid = await routes.signIn(
      request("POST", undefined, "a".repeat(2000)),
    );
    expect(invalid.status).toBe(400);
    for (let attempt = 0; attempt < 9; attempt++) {
      expect(
        (await routes.signIn(request("POST", undefined, "short"))).status,
      ).toBe(400);
    }
    expect(
      (await routes.signIn(request("POST", undefined, "short"))).status,
    ).toBe(429);
    const unavailable = createAuthRoutes(config, () => {
      throw new Error("private connection detail");
    });
    const error = await unavailable.signIn(
      request("POST", undefined, "a".repeat(64)),
    );
    expect(error.status).toBe(503);
    expect(await error.json()).toEqual({ error: "auth_unavailable" });
  });
});
