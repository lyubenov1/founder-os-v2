import { localWebConfig } from "@founderos/security";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { webOwnerStore } from "../src/live-auth";
import { readOwnerSession } from "../src/owner-session";
import { OwnerSignIn } from "./owner-sign-in";

/** The signed-in owner of a page request, or the sign-in page to show instead. */
export async function pageOwner() {
  const owner = await readOwnerSession(
    await headers(),
    localWebConfig(),
    webOwnerStore,
  );
  if (owner === "request_rejected") notFound();
  return typeof owner === "string"
    ? {
        signIn: (
          <OwnerSignIn sessionUnavailable={owner === "auth_unavailable"} />
        ),
      }
    : { owner };
}
