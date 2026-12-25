import {
  isLocalRequest,
  readSessionCookie,
  type LocalWebConfig,
  type OwnerStore,
} from "@founderos/security";
import { logFailure } from "./log-failure";

export async function readOwnerSession(
  headers: Headers,
  config: LocalWebConfig,
  getStore: () => Pick<OwnerStore, "getOwner">,
) {
  if (!isLocalRequest(headers, config)) return "request_rejected";
  const token = readSessionCookie(headers, config);
  try {
    return (token && (await getStore().getOwner(token))) || "sign_in_required";
  } catch (error) {
    logFailure("the session check", error);
    return "auth_unavailable";
  }
}
