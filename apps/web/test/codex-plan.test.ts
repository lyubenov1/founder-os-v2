import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  activePlanProfile,
  CONTRACT_VERSION,
  loadPlanHealthSnapshot,
  loadPlanProfiles,
  planCredentialKey,
  PLAN_STORE_ENV,
  PLAN_USAGE_SCOPE,
  savePlanHealthSnapshot,
  savePlanProfile,
  withPlanConnectionLock,
  type PlanProfile,
  type ProviderHealth,
} from "@founderos/providers";
import { localWebConfig } from "@founderos/security";
import { afterEach, expect, it, vi } from "vitest";

// Lets a test fail the permission step that follows a landed write.
const failChmod = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs/promises", async (actual) => {
  const fs = await actual<typeof import("node:fs/promises")>();
  return {
    ...fs,
    chmod: (...args: Parameters<typeof fs.chmod>) =>
      failChmod.on
        ? Promise.reject(new Error("chmod failed"))
        : fs.chmod(...args),
  };
});
import { csrfHeader } from "../src/csrf";
import {
  createCodexPlanRoutes,
  readPlanConnectionSummary,
} from "../src/codex-plan";
import { readProviderStatusForEnv } from "../src/provider-status";
import { signInQueryHeader } from "../src/sign-in-query";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3107" });
const token = "b".repeat(64);
const cookie = `${config.cookieName}=${token}`;
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function planDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "founderos-plan-web-"));
  dirs.push(dir);
  return dir;
}

function signIdToken(
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  claims: Record<string, unknown>,
): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "test-key" });
  const payload = encode(claims);
  const signature = cryptoSign(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    privateKey,
  ).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function bodyText(init?: RequestInit): string {
  return typeof init?.body === "string" ? init.body : "";
}

function harness() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid: "test-key",
    alg: "RS256",
    use: "sig",
  };
  const seen = {
    tokenBody: "",
    revoked: false,
    revokedTokens: [] as string[],
    revokeStatus: 200,
    idToken: true,
  };
  let expectedNonce = "";
  const fetchImpl = (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return Promise.resolve(
        Response.json({
          issuer: "https://auth.openai.com",
          jwks_uri: "https://auth.openai.com/jwks.json",
          revocation_endpoint: "https://auth.openai.com/revoke",
        }),
      );
    }
    if (url.endsWith("/jwks.json"))
      return Promise.resolve(Response.json({ keys: [jwk] }));
    if (url.endsWith("/revoke")) {
      seen.revoked = true;
      seen.tokenBody = bodyText(init);
      seen.revokedTokens.push(
        new URLSearchParams(seen.tokenBody).get("token") ?? "",
      );
      return Promise.resolve(new Response(null, { status: seen.revokeStatus }));
    }
    if (url.endsWith("/oauth/token")) {
      seen.tokenBody = bodyText(init);
      return Promise.resolve(
        Response.json({
          access_token: "access-live",
          refresh_token: "refresh-live",
          id_token: !seen.idToken
            ? undefined
            : signIdToken(privateKey, {
                iss: "https://auth.openai.com",
                aud: "oaiapp_issued",
                sub: "subject-live",
                exp: Math.floor(Date.now() / 1000) + 600,
                nonce: expectedNonce,
              }),
          expires_in: 3600,
          scope: `openid profile email offline_access resource.invoke ${PLAN_USAGE_SCOPE}`,
        }),
      );
    }
    return Promise.resolve(new Response("unexpected", { status: 404 }));
  };
  return {
    seen,
    fetchImpl,
    setExpectedNonce(nonce: string) {
      expectedNonce = nonce;
    },
  };
}

const storeGetter = () => ({
  getOwner: (candidate: string) =>
    Promise.resolve(
      candidate === token ? { id: 1, onboardingCompletedAt: new Date() } : null,
    ),
});

function routesFor(
  dir: string,
  fetchImpl: Parameters<typeof createCodexPlanRoutes>[2]["fetchImpl"],
) {
  return createCodexPlanRoutes(config, storeGetter, {
    planDir: dir,
    fetchImpl,
  });
}

function localRequest(path: string, headers: Record<string, string> = {}) {
  return new Request(`${config.origin}${path}`, {
    headers: { host: config.host, ...headers },
  });
}

it("starts dynamic registration only for the signed-in owner", async () => {
  const dir = await planDir();
  const { fetchImpl } = harness();
  const routes = routesFor(dir, fetchImpl);

  expect(
    (await routes.signIn(localRequest("/api/codex-plan/sign-in"))).status,
  ).toBe(401);

  const response = await routes.signIn(
    localRequest("/api/codex-plan/sign-in", { cookie }),
  );
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "");
  expect(location.origin + location.pathname).toBe(
    "https://auth.openai.com/api/accounts/authorize",
  );
  expect(location.searchParams.get("client_id")).toBe("dynamic_agent_client");
  expect(location.searchParams.get("agent_name_hint")).toBe("FounderOS");
  expect(location.searchParams.get("redirect_uri")).toBe(
    `${config.origin}/api/codex-plan/callback`,
  );
  expect(location.searchParams.get("state")).toBeTruthy();
  expect(location.searchParams.get("nonce")).toBeTruthy();
});

it.each([
  ["in the address", false],
  ["moved to a header by the request guard", true],
])("completes the callback with its query %s", async (_, moved) => {
  const dir = await planDir();
  const fake = harness();
  const routes = routesFor(dir, fake.fetchImpl);

  const start = await routes.signIn(
    localRequest("/api/codex-plan/sign-in", { cookie }),
  );
  const authorize = new URL(start.headers.get("location") ?? "");
  const state = authorize.searchParams.get("state") ?? "";
  fake.setExpectedNonce(authorize.searchParams.get("nonce") ?? "");

  const path = "/api/codex-plan/callback";
  const query = `?code=code-1&state=${state}&client_id=oaiapp_issued`;
  const callback = await routes.callback(
    moved
      ? localRequest(path, { [signInQueryHeader]: query })
      : localRequest(path + query),
  );
  expect(callback.status).toBe(302);
  expect(callback.headers.get("location")).toContain("outcome=connected");

  const body = new URLSearchParams(fake.seen.tokenBody);
  expect(body.get("grant_type")).toBe("authorization_code");
  expect(body.get("client_id")).toBe("oaiapp_issued");
  expect(body.get("code_verifier")).toBeTruthy();
  expect(body.get("redirect_uri")).toBe(
    `${config.origin}/api/codex-plan/callback`,
  );

  const profiles = await loadPlanProfiles(dir);
  expect(profiles).toHaveLength(1);
  expect(profiles[0]).toMatchObject({
    clientId: "oaiapp_issued",
    subject: "subject-live",
    accessToken: "access-live",
  });
  expect(profiles[0]?.scopes).toContain(PLAN_USAGE_SCOPE);
});

it("refuses an unknown, a used and an expired state in the moved query", async () => {
  const dir = await planDir();
  const fake = harness();
  const routes = routesFor(dir, fake.fetchImpl);
  const start = async () => {
    const response = await routes.signIn(
      localRequest("/api/codex-plan/sign-in", { cookie }),
    );
    const { searchParams } = new URL(response.headers.get("location") ?? "");
    fake.setExpectedNonce(searchParams.get("nonce") ?? "");
    return searchParams.get("state") ?? "";
  };
  const outcome = async (state: string) => {
    fake.seen.tokenBody = "";
    const response = await routes.callback(
      localRequest("/api/codex-plan/callback", {
        [signInQueryHeader]: `?code=code-1&state=${state}&client_id=oaiapp_issued`,
      }),
    );
    return [
      new URL(response.headers.get("location") ?? "").searchParams.get(
        "outcome",
      ),
      // Whether the code was sent to the provider.
      fake.seen.tokenBody !== "",
    ];
  };
  const refused = ["error", false];
  expect(await outcome("unknown")).toEqual(refused);
  const state = await start();
  expect(await outcome(state)).toEqual(["connected", true]);
  expect(await outcome(state)).toEqual(refused);

  const late = await start();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
  try {
    expect(await outcome(late)).toEqual(refused);
  } finally {
    now.mockRestore();
  }
});

it("rejects an unknown callback state and records consent denial without a profile", async () => {
  const dir = await planDir();
  const { fetchImpl } = harness();
  const routes = routesFor(dir, fetchImpl);

  const forged = await routes.callback(
    localRequest(
      "/api/codex-plan/callback?code=x&state=forged&client_id=oaiapp_issued",
    ),
  );
  expect(forged.headers.get("location")).toContain("outcome=error");

  const start = await routes.signIn(
    localRequest("/api/codex-plan/sign-in", { cookie }),
  );
  const state = new URL(start.headers.get("location") ?? "").searchParams.get(
    "state",
  );
  const denied = await routes.callback(
    localRequest(`/api/codex-plan/callback?error=access_denied&state=${state}`),
  );
  expect(denied.headers.get("location")).toContain("outcome=consent_missing");
  expect(await loadPlanProfiles(dir)).toEqual([]);
});

it("revokes then clears tokens on sign-out, and rejects requests without the CSRF header", async () => {
  const dir = await planDir();
  const fake = harness();
  const routes = routesFor(dir, fake.fetchImpl);
  await savePlanProfile(dir, {
    clientId: "oaiapp_issued",
    subject: "subject-live",
    issuer: "https://auth.openai.com",
    idToken: "id-token",
    accessToken: "access-live",
    refreshToken: "refresh-live",
    scopes: [PLAN_USAGE_SCOPE],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    savedAt: new Date().toISOString(),
  });
  await savePlanHealthSnapshot(dir, activeSnapshotHealth(), "session-key");

  const unprotected = await routes.signOut(
    new Request(`${config.origin}/api/codex-plan/sign-out`, {
      method: "POST",
      headers: { host: config.host, cookie, origin: config.origin },
    }),
  );
  expect(unprotected.status).toBe(403);
  expect((await loadPlanProfiles(dir))[0]?.refreshToken).toBe("refresh-live");

  const response = await routes.signOut(
    new Request(`${config.origin}/api/codex-plan/sign-out`, {
      method: "POST",
      headers: {
        host: config.host,
        cookie,
        origin: config.origin,
        [csrfHeader]: "1",
      },
    }),
  );
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toContain("outcome=signed_out");
  expect(fake.seen.revoked).toBe(true);
  expect(new URLSearchParams(fake.seen.tokenBody).get("token")).toBe(
    "refresh-live",
  );
  const [stored] = await loadPlanProfiles(dir);
  expect(stored?.accessToken).toBeNull();
  expect(stored?.refreshToken).toBeNull();
  expect(stored?.clientId).toBe("oaiapp_issued");
  await expect(loadPlanHealthSnapshot(dir)).resolves.toBeNull();
});

it.each(["none", "older"])(
  "signs out every saved profile when revocation fails for: %s",
  async (failing) => {
    const dir = await planDir();
    const fake = harness();
    const revoked: (string | null)[] = [];
    const routes = routesFor(dir, (input, init) => {
      if (!String(input).endsWith("/revoke")) return fake.fetchImpl(input);
      const token = new URLSearchParams(bodyText(init)).get("token");
      revoked.push(token);
      return Promise.resolve(
        new Response(null, { status: token === `r-${failing}` ? 500 : 200 }),
      );
    });
    for (const [name, savedAt] of [
      ["newer", "2026-01-02T00:00:00.000Z"],
      ["older", "2026-01-01T00:00:00.000Z"],
    ] as const)
      await savePlanProfile(dir, {
        // The newest comes last by name, so only its time can make it first.
        clientId: name === "newer" ? "client-z" : "client-a",
        subject: `subject-${name}`,
        issuer: "https://auth.openai.com",
        idToken: "id-token",
        accessToken: `a-${name}`,
        refreshToken: `r-${name}`,
        scopes: [PLAN_USAGE_SCOPE],
        expiresAt: null,
        savedAt,
      });
    const response = await routes.signOut(
      new Request(`${config.origin}/api/codex-plan/sign-out`, {
        method: "POST",
        headers: {
          host: config.host,
          cookie,
          origin: config.origin,
          [csrfHeader]: "1",
        },
      }),
    );
    expect(
      new URL(response.headers.get("location")!, config.origin).searchParams,
    ).toEqual(
      new URLSearchParams({
        outcome: failing === "none" ? "signed_out" : "signed_out_unconfirmed",
      }),
    );
    expect(revoked.sort()).toEqual(["r-newer", "r-older"]);
    const stored = await loadPlanProfiles(dir);
    expect(stored).toHaveLength(2);
    for (const profile of stored)
      expect(profile).toMatchObject({
        idToken: null,
        accessToken: null,
        refreshToken: null,
      });
    // The next sign-in still reuses the client of the newest one.
    expect(activePlanProfile(stored)?.clientId).toBe("client-z");
  },
);

it("clears every local token first, also in unreadable files, and frees the store while it revokes", async () => {
  const dir = await planDir();
  const fake = harness();
  await savePlanProfile(dir, {
    clientId: "client-a",
    subject: "subject-live",
    issuer: "https://auth.openai.com",
    idToken: "id-token",
    accessToken: "access-live",
    refreshToken: "refresh-live",
    scopes: [PLAN_USAGE_SCOPE],
    expiresAt: null,
    savedAt: new Date().toISOString(),
  });
  // What a process that was killed during a write leaves behind.
  const leftover = join(dir, "profiles", "client-a.json.123.tmp");
  await writeFile(leftover, '{"refreshToken":"refresh-live"}');
  await writeFile(
    join(dir, "profiles", "client-b.json"),
    '{"clientId":"client-b","refreshToken":"refresh-lost",',
  );
  let duringRevocation: unknown;
  const routes = routesFor(dir, async (input, init) => {
    if (String(input).endsWith("/revoke"))
      duringRevocation = await withPlanConnectionLock(
        dir,
        async () => ({
          files: await readdir(join(dir, "profiles")),
          tokens: (await loadPlanProfiles(dir)).map((p) => p.refreshToken),
        }),
        { timeoutMs: 5_000 },
      ).catch(() => "locked");
    return fake.fetchImpl(input, init);
  });
  const response = await routes.signOut(
    new Request(`${config.origin}/api/codex-plan/sign-out`, {
      method: "POST",
      headers: {
        host: config.host,
        cookie,
        origin: config.origin,
        [csrfHeader]: "1",
      },
    }),
  );
  expect(response.headers.get("location")).toMatch(
    /outcome=signed_out_unconfirmed$/,
  );
  expect(duringRevocation).toEqual({
    files: ["client-a.json"],
    tokens: [null],
  });
}, 15_000);

async function signOutWith(
  clientIds: string[],
  prepare: (profiles: string) => Promise<unknown>,
) {
  const dir = await planDir();
  for (const clientId of clientIds)
    await savePlanProfile(dir, {
      clientId,
      subject: "subject-live",
      issuer: "https://auth.openai.com",
      idToken: "id-token",
      accessToken: "access-live",
      refreshToken: `refresh-${clientId}`,
      scopes: [PLAN_USAGE_SCOPE],
      expiresAt: null,
      savedAt: `2026-01-01T00:00:0${clientIds.indexOf(clientId)}.000Z`,
    });
  const profiles = join(dir, "profiles");
  await prepare(profiles);
  const fake = harness();
  const revoked: (string | null)[] = [];
  const routes = routesFor(dir, (input, init) => {
    if (String(input).endsWith("/revoke"))
      revoked.push(new URLSearchParams(bodyText(init)).get("token"));
    return fake.fetchImpl(input, init);
  });
  const response = await routes.signOut(
    new Request(`${config.origin}/api/codex-plan/sign-out`, {
      method: "POST",
      headers: {
        host: config.host,
        cookie,
        origin: config.origin,
        [csrfHeader]: "1",
      },
    }),
  );
  const outcome = /outcome=(\w+)$/.exec(response.headers.get("location")!)?.[1];
  return { outcome, revoked, files: (await readdir(profiles)).sort() };
}

it("signs out beside files and folders that are not its own, and keeps them", async () => {
  const result = await signOutWith(["client-a"], async (profiles) => {
    await mkdir(join(profiles, "backup"));
    await mkdir(join(profiles, "old.json"));
    await writeFile(join(profiles, "thesis.docx"), "mine");
    await writeFile(join(profiles, ".DS_Store"), "");
  });
  expect(result).toEqual({
    outcome: "signed_out",
    revoked: ["refresh-client-a"],
    files: [".DS_Store", "backup", "client-a.json", "old.json", "thesis.docx"],
  });
});

it("revokes every session also when clearing one fails, and reports the failure", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = await signOutWith(["client-a", "client-b"], (profiles) =>
    // In the way of the temporary file for the second profile.
    mkdir(join(profiles, `client-b.json.${process.pid}.tmp`)),
  );
  expect(result).toMatchObject({
    outcome: "error",
    revoked: ["refresh-client-a", "refresh-client-b"],
  });
  // The route and a code only: no path, client or token.
  expect(logged.mock.calls).toEqual([
    [
      expect.stringMatching(
        /^FounderOS web: POST \/api\/codex-plan failed: \w+$/,
      ),
    ],
  ]);
  logged.mockRestore();
});

it("removes copies of a profile at sign-out", async () => {
  const result = await signOutWith(["client-a"], (profiles) =>
    copyFile(
      join(profiles, "client-a.json"),
      join(profiles, "client-a copy.json"),
    ),
  );
  expect(result).toMatchObject({
    outcome: "signed_out",
    files: ["client-a.json"],
  });
});

it("does not let a sign-in under way outlive a sign-out", async () => {
  const dir = await planDir();
  const fake = harness();
  let exchanging = () => {};
  const started = new Promise<void>((resolve) => (exchanging = resolve));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const routes = routesFor(dir, async (input, init) => {
    if (String(input).endsWith("/oauth/token")) {
      exchanging();
      await held;
    }
    return fake.fetchImpl(input, init);
  });
  const start = await routes.signIn(
    localRequest("/api/codex-plan/sign-in", { cookie }),
  );
  const authorize = new URL(start.headers.get("location") ?? "").searchParams;
  fake.setExpectedNonce(authorize.get("nonce") ?? "");
  const callback = routes.callback(
    localRequest(
      `/api/codex-plan/callback?code=code-1&state=${authorize.get("state")}&client_id=oaiapp_issued`,
    ),
  );
  await started;
  await routes.signOut(
    new Request(`${config.origin}/api/codex-plan/sign-out`, {
      method: "POST",
      headers: {
        host: config.host,
        cookie,
        origin: config.origin,
        [csrfHeader]: "1",
      },
    }),
  );
  release();
  expect((await callback).headers.get("location")).toContain("outcome=error");
  expect(await loadPlanProfiles(dir)).toEqual([]);
  expect(fake.seen.revoked).toBe(true);
});

it("reuses the issued client ID for returning sign-in after sign-out", async () => {
  const dir = await planDir();
  const { fetchImpl } = harness();
  const routes = routesFor(dir, fetchImpl);
  await savePlanProfile(dir, {
    clientId: "oaiapp_issued",
    subject: "subject-live",
    issuer: "https://auth.openai.com",
    idToken: null,
    accessToken: null,
    refreshToken: null,
    scopes: [],
    expiresAt: null,
    savedAt: new Date().toISOString(),
  });
  const response = await routes.signIn(
    localRequest("/api/codex-plan/sign-in", { cookie }),
  );
  const location = new URL(response.headers.get("location") ?? "");
  expect(response.status).toBe(302);
  expect(location.searchParams.get("client_id")).toBe("oaiapp_issued");
  expect(location.searchParams.has("agent_name_hint")).toBe(false);
  expect(location.searchParams.has("id_token_hint")).toBe(false);
  expect(location.searchParams.has("prompt")).toBe(false);
});

it("requests consent explicitly only for consent recovery", async () => {
  const dir = await planDir();
  const { fetchImpl } = harness();
  const routes = routesFor(dir, fetchImpl);
  await savePlanProfile(dir, {
    clientId: "oaiapp_issued",
    subject: "subject-live",
    issuer: "https://auth.openai.com",
    idToken: "id-token-old",
    accessToken: "access-old",
    refreshToken: "refresh-old",
    scopes: ["openid", "profile", "email"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    savedAt: new Date().toISOString(),
  });
  const response = await routes.signIn(
    localRequest("/api/codex-plan/sign-in?consent=1", { cookie }),
  );
  const location = new URL(response.headers.get("location") ?? "");
  expect(location.searchParams.get("client_id")).toBe("oaiapp_issued");
  expect(location.searchParams.get("prompt")).toBe("consent");
  expect(location.searchParams.get("scope")).toContain(PLAN_USAGE_SCOPE);
  expect(location.searchParams.get("id_token_hint")).toBe("id-token-old");
});

it("overlays fresh worker health on the provider status", async () => {
  const dir = await planDir();
  const health: ProviderHealth = {
    contractVersion: CONTRACT_VERSION,
    providerId: "codex-app-server",
    status: "degraded",
    checkedAt: new Date().toISOString(),
    runtimeVersion: "codex-cli 0.176.0",
    auth: { status: "signed_in", method: "chatgpt" },
    billing: {
      mode: "plan",
      status: "usage_limited",
      resetsAt: null,
      usageSettingsUrl: "https://chatgpt.com/settings/usage",
    },
    message: null,
  };
  const readyProfile = {
    clientId: "oaiapp_issued",
    subject: "subject-live",
    issuer: "https://auth.openai.com",
    idToken: "id-token",
    accessToken: "access-live",
    refreshToken: "refresh-live",
    scopes: [PLAN_USAGE_SCOPE],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    savedAt: new Date().toISOString(),
  };
  await savePlanProfile(dir, readyProfile);
  await savePlanHealthSnapshot(dir, health, planCredentialKey(readyProfile));
  vi.stubEnv(PLAN_STORE_ENV, dir);
  try {
    const shown = await codexHealth();
    expect(shown?.billing).toMatchObject({
      mode: "plan",
      status: "usage_limited",
    });
    expect(shown?.auth.status).toBe("signed_in");
  } finally {
    vi.unstubAllEnvs();
  }
});

function activeSnapshotHealth(): ProviderHealth {
  return {
    contractVersion: CONTRACT_VERSION,
    providerId: "codex-app-server",
    status: "healthy",
    checkedAt: new Date().toISOString(),
    runtimeVersion: "codex-cli 0.176.0",
    auth: { status: "signed_in", method: "chatgpt" },
    billing: {
      mode: "plan",
      status: "active",
      resetsAt: null,
      usageSettingsUrl: "https://chatgpt.com/settings/usage",
    },
    message: null,
  };
}

async function codexHealth() {
  const { providers } = await readProviderStatusForEnv();
  return providers.find(
    (entry) => entry.declaration.providerId === "codex-app-server",
  )?.health;
}

it("reports sign_in_required immediately after sign-out clears credentials", async () => {
  const dir = await planDir();
  await savePlanProfile(dir, {
    clientId: "oaiapp_issued",
    subject: "subject-live",
    issuer: "https://auth.openai.com",
    idToken: null,
    accessToken: null,
    refreshToken: null,
    scopes: [],
    expiresAt: null,
    savedAt: new Date().toISOString(),
  });
  await savePlanHealthSnapshot(dir, activeSnapshotHealth(), "old-session");
  vi.stubEnv(PLAN_STORE_ENV, dir);
  try {
    const health = await codexHealth();
    expect(health?.billing).toMatchObject({
      mode: "plan",
      status: "sign_in_required",
    });
    expect(health?.auth.status).toBe("signed_out");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("does not attribute a previous session's snapshot to a replaced session", async () => {
  const dir = await planDir();
  const replacement = {
    clientId: "oaiapp_issued",
    subject: "subject-new",
    issuer: "https://auth.openai.com",
    idToken: "id-token-new",
    accessToken: "access-new",
    refreshToken: "refresh-new",
    scopes: [PLAN_USAGE_SCOPE],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    savedAt: new Date().toISOString(),
  };
  await savePlanProfile(dir, replacement);
  await savePlanHealthSnapshot(dir, activeSnapshotHealth(), "old-session");
  vi.stubEnv(PLAN_STORE_ENV, dir);
  try {
    const health = await codexHealth();
    // No worker verification for the new session yet: static snapshot stands.
    expect(health?.billing.status).toBe("not_configured");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("forwards same-origin from the landing page with a validated outcome", async () => {
  const dir = await planDir();
  const { fetchImpl } = harness();
  const routes = routesFor(dir, fetchImpl);

  const ok = routes.landing(
    localRequest("/api/codex-plan/landing?outcome=connected"),
  );
  expect(ok.status).toBe(200);
  expect(ok.headers.get("content-type")).toContain("text/html");
  expect(await ok.text()).toContain(
    `${config.origin}/settings?codexPlan=connected`,
  );

  const forged = routes.landing(
    localRequest("/api/codex-plan/landing?outcome=https://evil.example"),
  );
  const body = await forged.text();
  expect(body).toContain("codexPlan=error");
  expect(body).not.toContain("evil.example");
});

it("treats a plan folder inside the checkout as not configured", async () => {
  const checkout = fileURLToPath(new URL("../../../", import.meta.url));
  vi.stubEnv(PLAN_STORE_ENV, join(checkout, "plan"));
  try {
    const health = await codexHealth();
    expect(health?.billing.status).toBe("not_configured");
    expect(await readPlanConnectionSummary()).toEqual({ configured: false });
  } finally {
    vi.unstubAllEnvs();
  }
});

const earlierConnection = {
  clientId: "oaiapp_issued",
  subject: "subject-earlier",
  issuer: "https://auth.openai.com",
  idToken: "id-earlier",
  accessToken: "access-earlier",
  refreshToken: "refresh-earlier",
  scopes: [PLAN_USAGE_SCOPE],
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  savedAt: new Date().toISOString(),
};

/** Runs one sign-in against the local fake server, after `prepare`. */
async function failedSignIn(
  prepare: (fake: ReturnType<typeof harness>, dir: string) => Promise<void>,
  stored?: PlanProfile,
  intercept?: (url: string) => Promise<Response> | null,
) {
  const dir = await planDir();
  if (stored) await savePlanProfile(dir, stored);
  const fake = harness();
  const routes = routesFor(
    dir,
    (input, init) => intercept?.(String(input)) ?? fake.fetchImpl(input, init),
  );
  const start = await routes.signIn(
    localRequest("/api/codex-plan/sign-in", { cookie }),
  );
  const authorize = new URL(start.headers.get("location") ?? "").searchParams;
  fake.setExpectedNonce(authorize.get("nonce") ?? "");
  await prepare(fake, dir);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const callback = await routes.callback(
      localRequest(
        `/api/codex-plan/callback?code=code-1&state=${authorize.get("state")}&client_id=oaiapp_issued`,
      ),
    );
    const log = logged.mock.calls.flat().join("\n");
    expect(log).not.toMatch(/refresh-|access-|id-/);
    return {
      dir,
      fake,
      outcome: new URL(callback.headers.get("location") ?? "").searchParams.get(
        "outcome",
      ),
    };
  } finally {
    logged.mockRestore();
  }
}

it.each([
  [
    "a missing ID token",
    (fake: ReturnType<typeof harness>) => {
      fake.seen.idToken = false;
    },
  ],
  [
    "a failed identity check",
    (fake: ReturnType<typeof harness>) => {
      fake.setExpectedNonce("another-nonce");
    },
  ],
])("revokes the new session after %s", async (_name, change) => {
  const { dir, fake, outcome } = await failedSignIn((fake) => {
    change(fake);
    return Promise.resolve();
  });
  expect(outcome).toBe("error");
  expect(fake.seen.revokedTokens).toEqual(["refresh-live"]);
  expect(await loadPlanProfiles(dir)).toEqual([]);
});

it("revokes the new session of another account and keeps the earlier connection", async () => {
  // The sign-in reuses the stored client, so the identity must match it.
  const { dir, fake, outcome } = await failedSignIn(
    () => Promise.resolve(),
    earlierConnection,
  );
  expect(outcome).toBe("error");
  expect(fake.seen.revokedTokens).toEqual(["refresh-live"]);
  expect(await loadPlanProfiles(dir)).toEqual([earlierConnection]);
});

it("revokes the new session when the store cannot be written", async () => {
  const { fake, outcome } = await failedSignIn(async (_fake, dir) => {
    await mkdir(join(dir, "profiles"), { recursive: true });
    await chmod(join(dir, "profiles"), 0o500);
  });
  expect(outcome).toBe("error");
  expect(fake.seen.revokedTokens).toEqual(["refresh-live"]);
});

it("revokes the new session when the store stays busy", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let holding: Promise<void> = Promise.resolve();
  try {
    const { fake, outcome } = await failedSignIn(async (_fake, dir) => {
      let locked = () => {};
      const acquired = new Promise<void>((resolve) => (locked = resolve));
      holding = withPlanConnectionLock(dir, () => {
        locked();
        return held;
      });
      await acquired;
    });
    expect(outcome).toBe("error");
    expect(fake.seen.revokedTokens).toEqual(["refresh-live"]);
  } finally {
    release();
    await holding;
  }
}, 40_000);

it("says so truthfully when the new session could not be revoked", async () => {
  const { fake, outcome } = await failedSignIn((fake) => {
    fake.setExpectedNonce("another-nonce");
    fake.seen.revokeStatus = 503;
    return Promise.resolve();
  });
  expect(fake.seen.revokedTokens).toEqual(["refresh-live"]);
  expect(outcome).toBe("error_unrevoked");
});

it("revokes the new session when the network fails after the exchange", async () => {
  const { dir, fake, outcome } = await failedSignIn(
    () => Promise.resolve(),
    undefined,
    (url) =>
      url.endsWith("/jwks.json")
        ? Promise.reject(new Error("network down"))
        : null,
  );
  expect(outcome).toBe("error");
  expect(fake.seen.revokedTokens).toEqual(["refresh-live"]);
  expect(await loadPlanProfiles(dir)).toEqual([]);
});

it("keeps a saved connection when a step after the write fails", async () => {
  const { dir, fake, outcome } = await failedSignIn(() => {
    failChmod.on = true;
    return Promise.resolve();
  });
  failChmod.on = false;
  expect(outcome).toBe("connected");
  expect(fake.seen.revokedTokens).toEqual([]);
  expect((await loadPlanProfiles(dir))[0]?.refreshToken).toBe("refresh-live");
});
