import {
  isLocalRequest,
  opaqueTokenPattern,
  readSessionCookie,
  sessionCookie,
  type LocalWebConfig,
  type OwnerStore,
} from "@founderos/security";
import { z } from "zod";
import { csrfHeader } from "./csrf";
import { logFailure } from "./log-failure";
import { readJsonBytes } from "./request-body";

const signInBody = z.strictObject({
  code: z.string().regex(opaqueTokenPattern),
});
const maxBodyBytes = 1024;
const attemptsPerMinute = 10;

function json(body: object, status = 200, headers?: Record<string, string>) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

async function parseSignIn(request: Request) {
  try {
    const bytes = await readJsonBytes(request, maxBodyBytes);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return signInBody.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

export function createAuthRoutes(
  config: LocalWebConfig,
  getStore: () => OwnerStore,
  now = Date.now,
) {
  let attempts = 0;
  let resetAt = 0;
  function allowSignIn() {
    const time = now();
    if (time >= resetAt) {
      attempts = 0;
      resetAt = time + 60_000;
    }
    return ++attempts <= attemptsPerMinute;
  }

  return {
    async signIn(this: void, request: Request) {
      if (!isLocalRequest(request.headers, config, csrfHeader))
        return json({ error: "request_rejected" }, 403);
      if (!allowSignIn())
        return json({ error: "try_again_later" }, 429, { "Retry-After": "60" });
      const input = await parseSignIn(request);
      if (!input) return json({ error: "invalid_request" }, 400);
      try {
        const session = await getStore().redeemCode(
          input.code,
          readSessionCookie(request.headers, config),
        );
        if (!session) return json({ error: "invalid_or_expired_code" }, 401);
        return json(
          { signedIn: true, onboardingPending: session.onboardingPending },
          200,
          {
            "Set-Cookie": sessionCookie(config, session.token),
          },
        );
      } catch (error) {
        logFailure(request, error);
        return json({ error: "auth_unavailable" }, 503);
      }
    },

    async signOut(this: void, request: Request) {
      if (!isLocalRequest(request.headers, config, csrfHeader))
        return json({ error: "request_rejected" }, 403);
      const token = readSessionCookie(request.headers, config);
      if (!token) return json({ error: "sign_in_required" }, 401);
      try {
        const store = getStore();
        if (!(await store.getOwner(token)))
          return json({ error: "sign_in_required" }, 401);
        await store.revokeSession(token);
        return json({ signedIn: false }, 200, {
          "Set-Cookie": sessionCookie(config, null),
        });
      } catch (error) {
        logFailure(request, error);
        return json({ error: "auth_unavailable" }, 503);
      }
    },
  };
}
