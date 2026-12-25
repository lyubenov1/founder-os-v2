/** Any address that is not a page. It shows nothing about the workspace. */
export default function NotFound() {
  return (
    <main className="sign-in">
      <section className="panel sign-in-panel">
        <h1>Page not found</h1>
        <p>There is no FounderOS page at this address.</p>
        <p>
          <a className="provider-link" href="/">
            Go to Overview
          </a>
        </p>
      </section>
    </main>
  );
}
