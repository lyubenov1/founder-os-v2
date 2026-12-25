import {
  isLocalRequest,
  readSessionCookie,
  type LocalWebConfig,
  type OwnerStore,
} from "@founderos/security";
import { csrfHeader } from "./csrf";
import { logFailure } from "./log-failure";

export function createOnboardingRoute(
  config: LocalWebConfig,
  getStore: () => Pick<OwnerStore, "completeOnboarding">,
) {
  return async function PUT(request: Request) {
    const headers = { "Cache-Control": "no-store" };
    if (!isLocalRequest(request.headers, config, csrfHeader))
      return new Response(null, { status: 403, headers });
    const token = readSessionCookie(request.headers, config);
    try {
      const completed = token && (await getStore().completeOnboarding(token));
      return new Response(null, { status: completed ? 204 : 401, headers });
    } catch (error) {
      logFailure(request, error);
      return new Response(null, { status: 503, headers });
    }
  };
}
