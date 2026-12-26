"use client";

/** A page whose read failed. It shows nothing of the error itself. */
export default function PageError({ reset }: { reset: () => void }) {
  return (
    <main className="sign-in">
      <section className="panel sign-in-panel">
        <h1>FounderOS could not load this page</h1>
        <p>
          Run <code>pnpm local:doctor</code> in your FounderOS terminal to see
          what is not working, then try again.
        </p>
        <p>
          <button className="primary-button" type="button" onClick={reset}>
            Try again
          </button>
        </p>
      </section>
    </main>
  );
}
