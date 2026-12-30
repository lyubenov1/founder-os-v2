import {
  activePlanProfile,
  buildPlanAuthorizeUrl,
  classifyPlanProfile,
  clearPlanHealthSnapshot,
  clearPlanTokens,
  createPkcePair,
  exchangePlanCode,
  fetchPlanDiscovery,
  loadOrCreatePlanHostId,
  loadPlanProfiles,
  planProfileFromTokenSet,
  planStoreDirFromEnv,
  PLAN_CLIENT_NAME,
  PLAN_USAGE_SCOPE,
  randomPlanValue,
  removeUnreadableProfiles,
  revokePlanSession,
  savePlanProfile,
  verifyPlanIdToken,
  withPlanConnectionLock,
  type PlanConnectionClassification,
  type PlanFetch,
  type PlanProfile,
} from "@founderos/providers";
import {
  isLocalRequest,
  localWebConfig,
  readSessionCookie,
  type LocalWebConfig,
  type OwnerStore,
} from "@founderos/security";
import { logFailure } from "./log-failure";
import { csrfHeader } from "./csrf";
import { webOwnerStore } from "./live-auth";
import { readOwnerSession } from "./owner-session";
import { signInQueryHeader } from "./sign-in-query";

/**
 * FounderOS's own Sign in with ChatGPT connection.
 * The web app owns sign-in and sign-out; the worker owns token renewal.
 * Tokens stay server-side in the protected plan store and are never sent
 * to the browser. Authorization attempts live only in this process.
 */

export type PlanConnectionDeps = {
  planDir: string | null;
  fetchImpl?: PlanFetch;
};

type Attempt = {
  verifier: string;
  nonce: string;
  clientId: string | null;
  subject: string | null;
  redirectUri: string;
  expiresAt: number;
};

const ATTEMPT_TTL_MS = 10 * 60_000;

const LANDING_OUTCOMES = [
  "connected",
  "consent_missing",
  "signed_out",
  "signed_out_unconfirmed",
  "error",
  "error_unrevoked",
] as const;

/**
 * Redirect through a same-origin landing page. The OAuth callback
 * itself arrives cross-site, and Settings rejects cross-site
 * top-level navigations, so redirecting straight there lands on a
 * 404. The landing page forwards same-origin (meta refresh), which
 * the Settings guard accepts.
 */
function settingsRedirect(config: LocalWebConfig, outcome: string): Response {
  const safeOutcome = (LANDING_OUTCOMES as readonly string[]).includes(outcome)
    ? outcome
    : "error";
  return new Response(null, {
    status: 302,
    headers: {
      location: `${config.origin}/api/codex-plan/landing?outcome=${safeOutcome}`,
      "Cache-Control": "private, no-store",
    },
  });
}

function landingResponse(config: LocalWebConfig, request: Request): Response {
  const requested = new URL(request.url).searchParams.get("outcome");
  const outcome =
    requested !== null &&
    (LANDING_OUTCOMES as readonly string[]).includes(requested)
      ? requested
      : "error";
  const target = `${config.origin}/settings?codexPlan=${outcome}`;
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta http-equiv="refresh" content="0; url=${target}">` +
    `<title>FounderOS</title></head><body>` +
    `<p>Returning to FounderOS. <a href="${target}">Continue to Settings</a></p>` +
    `</body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

function jsonError(body: object, status: number): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

export function createCodexPlanRoutes(
  config: LocalWebConfig,
  getStore: () => Pick<OwnerStore, "getOwner">,
  deps: PlanConnectionDeps,
) {
  const attempts = new Map<string, Attempt>();
  /** Raised by every sign-out, so that a sign-in under way does not outlive it. */
  let signOuts = 0;
  const fetchImpl: PlanFetch = deps.fetchImpl ?? fetch;

  function takeAttempt(state: string | null): Attempt | null {
    if (!state) return null;
    const attempt = attempts.get(state);
    attempts.delete(state);
    if (!attempt || attempt.expiresAt <= Date.now()) return null;
    return attempt;
  }

  async function signIn(request: Request): Promise<Response> {
    const session = await readOwnerSession(request.headers, config, getStore);
    if (typeof session === "string") {
      return jsonError(
        { code: session },
        session === "request_rejected" ? 403 : 401,
      );
    }
    if (!deps.planDir) {
      return jsonError({ code: "plan_not_configured" }, 503);
    }
    const redirectUri = `${config.origin}/api/codex-plan/callback`;
    const hostId = await loadOrCreatePlanHostId(deps.planDir);
    const existing = activePlanProfile(await loadPlanProfiles(deps.planDir));
    const { verifier, challenge } = createPkcePair();
    const state = randomPlanValue();
    const nonce = randomPlanValue();
    // Any saved registration is reused — including after sign-out or a
    // terminal refresh failure cleared its tokens. Only
    // the retained ID token, when one remains, is sent as id_token_hint.
    const promptConsent =
      new URL(request.url).searchParams.get("consent") === "1";
    attempts.set(state, {
      verifier,
      nonce,
      clientId: existing?.clientId ?? null,
      subject: existing?.subject ?? null,
      redirectUri,
      expiresAt: Date.now() + ATTEMPT_TTL_MS,
    });
    const url = buildPlanAuthorizeUrl({
      redirectUri,
      hostId,
      state,
      nonce,
      codeChallenge: challenge,
      ...(existing
        ? {
            clientId: existing.clientId,
            idTokenHint: existing.idToken ?? undefined,
            promptConsent,
          }
        : { agentNameHint: PLAN_CLIENT_NAME }),
    });
    return new Response(null, {
      status: 302,
      headers: { location: url, "Cache-Control": "private, no-store" },
    });
  }

  async function callback(request: Request): Promise<Response> {
    const planDir = deps.planDir;
    if (!planDir) return settingsRedirect(config, "error");
    // The request guard moves a query with a code out of the address.
    const params = new URLSearchParams(
      request.headers.get(signInQueryHeader) ?? new URL(request.url).search,
    );
    const attempt = takeAttempt(params.get("state"));
    if (!attempt) return settingsRedirect(config, "error");
    const startedAt = signOuts;
    if (params.get("error") === "access_denied") {
      return settingsRedirect(config, "consent_missing");
    }
    const code = params.get("code");
    const issuedClientId = params.get("client_id");
    if (!code) return settingsRedirect(config, "error");
    const clientId = attempt.clientId ?? issuedClientId;
    if (!clientId) return settingsRedirect(config, "error");
    if (
      attempt.clientId &&
      issuedClientId &&
      issuedClientId !== attempt.clientId
    ) {
      return settingsRedirect(config, "error");
    }
    let discovery: Awaited<ReturnType<typeof fetchPlanDiscovery>>;
    let tokenSet: Awaited<ReturnType<typeof exchangePlanCode>>;
    try {
      discovery = await fetchPlanDiscovery(fetchImpl);
      tokenSet = await exchangePlanCode(
        {
          code,
          clientId,
          verifier: attempt.verifier,
          redirectUri: attempt.redirectUri,
        },
        fetchImpl,
      );
    } catch (error) {
      logFailure(request, error);
      return settingsRedirect(config, "error");
    }
    // From here on the provider has issued a new session. Every failure
    // revokes it; a connection stored earlier is left as it is.
    const fail = async (error?: unknown) => {
      if (error !== undefined) logFailure(request, error);
      const revoked = await revokeAll([
        { clientId, refreshToken: tokenSet.refreshToken },
      ]);
      return settingsRedirect(config, revoked ? "error" : "error_unrevoked");
    };
    // Set once the profile file is in place: a later failure must not
    // revoke the session that is now the stored connection.
    let stored = false;
    const connected = () =>
      settingsRedirect(
        config,
        tokenSet.scopes.includes(PLAN_USAGE_SCOPE)
          ? "connected"
          : "consent_missing",
      );
    try {
      if (!tokenSet.idToken) return await fail();
      const identity = await verifyPlanIdToken(
        tokenSet.idToken,
        {
          audience: clientId,
          nonce: attempt.nonce,
          issuer: discovery.issuer,
          jwksUri: discovery.jwksUri,
        },
        fetchImpl,
      );
      if (attempt.subject && identity.subject !== attempt.subject) {
        return await fail();
      }
      const profile = planProfileFromTokenSet(tokenSet, {
        clientId,
        subject: identity.subject,
        issuer: discovery.issuer,
      });
      const saved = await withPlanConnectionLock(planDir, async (lock) => {
        if (signOuts !== startedAt) return false;
        await savePlanProfile(planDir, profile, async (tmp, target) => {
          stored = await lock.commit(tmp, target);
          return stored;
        });
        return true;
      });
      if (!saved) return await fail();
      return connected();
    } catch (error) {
      if (!stored) return await fail(error);
      logFailure(request, error);
      return connected();
    }
  }

  async function signOut(request: Request): Promise<Response> {
    if (!isLocalRequest(request.headers, config, csrfHeader)) {
      return jsonError({ code: "request_rejected" }, 403);
    }
    const token = readSessionCookie(request.headers, config);
    let owner: Awaited<ReturnType<OwnerStore["getOwner"]>> | "unavailable";
    try {
      owner = token ? await getStore().getOwner(token) : null;
    } catch (error) {
      logFailure(request, error);
      owner = "unavailable";
    }
    if (owner === "unavailable") {
      return jsonError({ code: "auth_unavailable" }, 503);
    }
    if (!owner) return jsonError({ code: "sign_in_required" }, 401);
    if (!deps.planDir) return settingsRedirect(config, "error");

    const planDir = deps.planDir;
    attempts.clear();
    signOuts += 1;
    let saved: PlanProfile[] = [];
    let unreadable = false;
    let complete = true;
    try {
      // Cleared under the store lock, so an in-flight worker refresh can
      // neither rotate a token meanwhile nor save one afterwards.
      await withPlanConnectionLock(planDir, async (lock) => {
        // Every saved session, not only the active one. The newest is cleared
        // last and stays the newest, so the next sign-in reuses its client.
        saved = (await loadPlanProfiles(planDir))
          .filter((entry) => entry.accessToken || entry.refreshToken)
          .sort((a, b) => a.savedAt.localeCompare(b.savedAt));
        const now = Date.now();
        for (const [index, profile] of saved.entries())
          await clearPlanTokens(
            planDir,
            profile.clientId,
            new Date(now + index),
            lock.commit,
          );
        unreadable = await removeUnreadableProfiles(planDir);
        await clearPlanHealthSnapshot(planDir);
      });
    } catch (error) {
      logFailure(request, error);
      complete = false;
    }
    // Revoked after the lock is released: a slow provider must not block the
    // store, and the tokens are gone here whatever it answers. Also after a
    // failure: a session whose tokens are gone can only be revoked now, and one
    // that is still stored was meant to end as well.
    const revoked = await revokeAll(saved);
    if (!complete) return settingsRedirect(config, "error");
    // A session known only from an unreadable file cannot be revoked.
    const confirmed = revoked && !unreadable;
    return settingsRedirect(
      config,
      confirmed ? "signed_out" : "signed_out_unconfirmed",
    );
  }

  /** Whether the provider confirmed the end of every renewable session. */
  async function revokeAll(
    profiles: Pick<PlanProfile, "clientId" | "refreshToken">[],
  ): Promise<boolean> {
    const renewable = profiles.filter((entry) => entry.refreshToken);
    if (renewable.length === 0) return true;
    try {
      const { revocationEndpoint } = await fetchPlanDiscovery(fetchImpl);
      const revoked = await Promise.all(
        renewable.map((profile) =>
          revokePlanSession(profile, { revocationEndpoint }, fetchImpl),
        ),
      );
      return revoked.every(Boolean);
    } catch {
      return false;
    }
  }

  return {
    signIn,
    callback,
    signOut,
    landing: (request: Request) => landingResponse(config, request),
  };
}

function planDirForPlan(): string | null {
  try {
    return planStoreDirFromEnv(process.env);
  } catch {
    return null;
  }
}

/** Shared route instance so the sign-in attempt map spans the route modules. */
export const codexPlanRoutes = createCodexPlanRoutes(
  localWebConfig(),
  webOwnerStore,
  {
    planDir: planDirForPlan(),
  },
);

/** Server-side summary for Settings. Exposes connection state only, never tokens. */
export async function readPlanConnectionSummary(): Promise<
  { configured: false } | (PlanConnectionClassification & { configured: true })
> {
  const planDir = planDirForPlan();
  if (!planDir) return { configured: false };
  try {
    const profile = activePlanProfile(await loadPlanProfiles(planDir));
    return { configured: true, ...classifyPlanProfile(profile) };
  } catch {
    return { configured: false };
  }
}
