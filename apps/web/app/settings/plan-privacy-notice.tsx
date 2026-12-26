/**
 * What the ChatGPT plan connection shares, shown before sign-in starts.
 * `chatOn` comes from the same server-side check as the chat page.
 */
export function PlanPrivacyNotice({ chatOn }: { chatOn: boolean }) {
  return (
    <section className="plan-privacy-notice" aria-labelledby="plan-privacy">
      <h5 id="plan-privacy">Privacy notice</h5>
      <ul>
        <li>
          Signing in opens OpenAI&rsquo;s sign-in page. FounderOS asks OpenAI
          for your account ID, name and email address, and for permission to use
          your ChatGPT plan.
        </li>
        <li>
          The sign-in stays valid until you sign out: OpenAI returns a
          long-lived renewal token. FounderOS uses it only to run chat through
          Codex on your plan and to check the plan&rsquo;s status.
        </li>
        <li>
          The tokens, including the ID token with your name and email address,
          are kept in the plan folder on this computer (
          <code>FOUNDEROS_CHATGPT_PLAN_DIR</code>), readable only by your user
          account, and never sent to the browser. The worker renews them with
          OpenAI and checks the plan&rsquo;s status through Codex.
        </li>
        <li>
          {chatOn
            ? "Live chat is on. For each message you send,"
            : "Live chat is off, so no messages or files are sent now. When it is on, for each message you send,"}{" "}
          Codex sends OpenAI the message, earlier messages of the conversation,
          the context you select, the files it reads, the output of commands and
          other tools, and whether you approved or denied each action.
        </li>
        <li>
          Commands run without network access. With the plan, FounderOS denies
          every request of Codex to run a command with more access, so you are
          not asked to approve one.
        </li>
        <li>
          Nothing else leaves this computer: workspace files you do not select
          and Codex does not read, the database and the run history stay here.
          FounderOS sends nothing to its authors.
        </li>
        <li>
          To disconnect, use Sign out here: it deletes the tokens and asks
          OpenAI to end the session. You can also disconnect FounderOS in your
          ChatGPT settings. FounderOS cannot delete what OpenAI has received;
          OpenAI&rsquo;s own privacy policy covers it.
        </li>
      </ul>
    </section>
  );
}
