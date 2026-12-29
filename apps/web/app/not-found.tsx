import { isLocalRequest, localWebConfig } from "@founderos/security";
import { headers } from "next/headers";

/**
 * Any address that is not a page, and a page request refused because it came
 * from another site. It shows nothing about the workspace.
 */
export default async function NotFound() {
  const refused = !isLocalRequest(await headers(), localWebConfig());
  return (
    <main className="sign-in">
      <section className="panel sign-in-panel">
        <h1>{refused ? "Link from another site refused" : "Page not found"}</h1>
        <p>
          {refused
            ? "FounderOS does not open pages through links on other sites. To open this page, enter its address in the browser yourself."
            : "There is no FounderOS page at this address."}
        </p>
        <p>
          <a className="provider-link" href="/">
            Go to Overview
          </a>
        </p>
      </section>
    </main>
  );
}
