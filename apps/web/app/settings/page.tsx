import {
  capabilityNames,
  CHATGPT_USAGE_SETTINGS_URL,
  codexChatRefusal,
  type BillingMode,
  type CapabilityName,
} from "@founderos/providers";
import { readPlanConnectionSummary } from "../../src/codex-plan";
import {
  providerStatusLabel,
  readProviderStatusForEnv,
} from "../../src/provider-status";
import { readThemePreference } from "../../src/theme-preference";
import { pageOwner } from "../page-owner";
import { WorkspaceShell } from "../workspace-shell";
import { pageProviderOptions } from "../../src/chat/page-providers";
import { pageProjects } from "../../src/page-projects";
import { PlanPrivacyNotice } from "./plan-privacy-notice";
import { PlanSignOut } from "./plan-sign-out";

const planOutcomeMessages: Record<string, string> = {
  connected:
    "ChatGPT plan connected. FounderOS will send chat requests through Codex using your ChatGPT plan and its usage limits.",
  consent_missing:
    "Signed in, but ChatGPT plan usage was not enabled. Sign in again and allow plan usage.",
  signed_out: "Signed out of the ChatGPT plan connection.",
  signed_out_unconfirmed:
    "Signed out on this device. Remote revocation was not confirmed — you can disconnect FounderOS in ChatGPT settings.",
  error: "ChatGPT sign-in did not complete. Please try again.",
  error_unrevoked:
    "ChatGPT sign-in did not complete, and ending its new session was not confirmed — you can disconnect FounderOS in ChatGPT settings.",
};

const billingLabels: Record<BillingMode, string> = {
  plan: "ChatGPT plan",
  api: "Separately billed API",
  local: "Local",
  manual: "Manual",
};

const capabilityLabels: Record<CapabilityName, string> = {
  streaming: "Streaming",
  nativeThreads: "Conversation threads",
  resume: "Resume a thread",
  interrupt: "Stop a run",
  approvals: "Approvals",
  tools: "Tools",
  mcp: "MCP servers",
  structuredOutput: "Structured output",
  attachments: "Attachments",
  tokenUsage: "Token usage",
};

export const metadata = { title: "Settings" };

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ codexPlan?: string }>;
}) {
  const { owner, signIn } = await pageOwner();
  if (!owner) return signIn;

  const theme = await readThemePreference();
  const { providers } = await readProviderStatusForEnv();
  const plan = await readPlanConnectionSummary();
  const codexHealth = providers.find(
    (entry) => entry.declaration.providerId === "codex-app-server",
  )?.health;
  const workerBilling =
    codexHealth && codexHealth.status !== "not_configured"
      ? codexHealth.billing
      : null;
  const chatRefusal = codexChatRefusal();
  const outcome = (await searchParams).codexPlan;
  // Unknown projects count as off: the chat page could not offer chat either.
  const scope = await pageProjects().catch(() => undefined);
  const codexOption = pageProviderOptions(scope?.projects.length ?? 0).find(
    (option) => option.providerId === "codex-app-server",
  );
  const chatOn = scope !== undefined && codexOption?.selectable === true;
  const chatOff = chatRefusal ?? (chatOn ? null : codexOption?.detail);
  const outcomeMessage =
    outcome === "connected"
      ? `${planOutcomeMessages.connected} ${chatOn ? "Live chat is on." : "Live chat is off, so nothing uses the plan yet."}`
      : outcome
        ? planOutcomeMessages[outcome]
        : undefined;

  return (
    <WorkspaceShell
      page="settings"
      themePreference={theme}
      onboardingPending={!owner.onboardingCompletedAt}
      title="Settings"
    >
      <div className="page-heading">
        <h1>Settings</h1>
        <p>
          Providers are optional. You can use the local workspace without
          connecting one.
        </p>
        {outcomeMessage ? (
          <p role="status">
            {outcomeMessage}
            {outcome === "connected" && (
              <>
                {" "}
                <a className="provider-link" href={CHATGPT_USAGE_SETTINGS_URL}>
                  Manage usage
                </a>
              </>
            )}
          </p>
        ) : null}
      </div>
      <section className="overview-section" aria-labelledby="onboarding-title">
        <h2 id="onboarding-title">Workspace setup</h2>
        <div className="panel detail-panel settings-onboarding">
          <p>
            Review your workspace location, inference options, and which setup
            steps are available.
          </p>
          <a className="secondary-button" href="/onboarding">
            {owner.onboardingCompletedAt
              ? "Reopen onboarding"
              : "Continue onboarding"}
          </a>
        </div>
      </section>
      <section
        id="providers"
        className="overview-section"
        aria-labelledby="providers-title"
      >
        <h2 id="providers-title">Providers</h2>
        <div className="provider-list">
          {providers.map(({ declaration, health }) => (
            <article
              className="panel detail-panel"
              key={declaration.providerId}
              aria-labelledby={declaration.providerId}
            >
              <div className="provider-heading">
                <h3 id={declaration.providerId}>{declaration.displayName}</h3>
                <span className="status-badge">
                  {providerStatusLabel(health.billing.status)}
                </span>
              </div>
              {"reason" in declaration.availability && (
                <p>{declaration.availability.reason}</p>
              )}
              {declaration.providerId === "codex-app-server" && chatOff && (
                <p>
                  <strong>{chatOff}</strong> No setting or sign-in on this page
                  turns it on.
                </p>
              )}
              <dl className="provider-facts">
                <div>
                  <dt>Availability</dt>
                  <dd>
                    {providerStatusLabel(declaration.availability.status)}
                  </dd>
                </div>
                <div>
                  <dt>Health</dt>
                  <dd>
                    {health.status === "not_configured"
                      ? "Not checked"
                      : providerStatusLabel(health.status)}
                  </dd>
                </div>
                <div>
                  <dt>Sign-in</dt>
                  <dd>{providerStatusLabel(health.auth.status)}</dd>
                </div>
                <div>
                  <dt>Billing in use</dt>
                  <dd>
                    {health.billing.mode
                      ? billingLabels[health.billing.mode]
                      : "None selected"}
                  </dd>
                </div>
                <div>
                  <dt>Possible billing</dt>
                  <dd>
                    {declaration.billingModes
                      .map((mode) => billingLabels[mode])
                      .join(", ") || "None approved"}
                  </dd>
                </div>
                <div>
                  <dt>Running version</dt>
                  <dd>{health.runtimeVersion ?? "Unknown"}</dd>
                </div>
                <div>
                  <dt>Tested version</dt>
                  <dd>
                    {declaration.runtime
                      ? `${declaration.runtime.name} ${declaration.runtime.version}`
                      : "Unknown"}
                  </dd>
                </div>
                <div>
                  <dt>Last tested</dt>
                  <dd>
                    {declaration.lastVerifiedAt ? (
                      <time dateTime={declaration.lastVerifiedAt}>
                        {declaration.lastVerifiedAt.slice(0, 10)}
                      </time>
                    ) : (
                      "Unknown"
                    )}
                  </dd>
                </div>
              </dl>
              <h4>Connection requirements</h4>
              {declaration.providerId === "codex-app-server" ? (
                <>
                  <p>
                    &ldquo;Available&rdquo; means FounderOS includes this
                    adapter; it does not mean Codex is connected. To connect it,
                    the worker must be explicitly configured with a Codex
                    executable, a Codex home of its own, an isolated process
                    home and a billing mode.
                  </p>
                  <p>
                    ChatGPT plan access needs an eligible account and your
                    consent to plan usage. OpenAI documents it for open-source
                    apps and personal projects that run locally, so it is meant
                    for your own local installation. See the{" "}
                    <a
                      className="provider-link"
                      href="https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server"
                    >
                      Sign in with ChatGPT setup guide
                    </a>
                    .
                  </p>
                  <p>
                    In plan mode, with <code>FOUNDEROS_CHATGPT_PLAN_DIR</code>{" "}
                    set, the worker uses FounderOS&rsquo;s own Sign in with
                    ChatGPT connection below; without it, the sign-in stored in
                    that Codex home. API billing needs an OpenAI Platform API
                    key and is charged separately.
                  </p>
                </>
              ) : (
                <p>Claude integration is not supported yet.</p>
              )}
              {declaration.providerId === "codex-app-server" ? (
                <div className="provider-plan-connection">
                  <h4>ChatGPT plan connection</h4>
                  <p>
                    Connecting a plan lets FounderOS show its status. It does
                    not turn on chat.
                  </p>
                  {!plan.configured ? (
                    <p>
                      Plan sign-in is not configured. It needs{" "}
                      <code>FOUNDEROS_CHATGPT_PLAN_DIR</code> for the web app
                      and the worker, and the Codex settings above for the
                      worker. The steps are under &ldquo;ChatGPT plan
                      connection&rdquo; in{" "}
                      <code>docs/LOCAL_DEVELOPMENT.md</code>.
                    </p>
                  ) : (
                    <PlanPrivacyNotice chatOn={chatOn} />
                  )}
                  {!plan.configured ? null : plan.planEnabled ? (
                    <>
                      <p>
                        {workerBilling?.status === "active" ? (
                          <>
                            <strong>Using ChatGPT plan.</strong> The worker
                            reports active plan usage.
                          </>
                        ) : workerBilling ? (
                          <>
                            ChatGPT plan permission is saved, but the worker
                            reports{" "}
                            <strong>
                              {providerStatusLabel(workerBilling.status)}
                            </strong>{" "}
                            instead of active plan usage.
                          </>
                        ) : (
                          <>
                            ChatGPT plan permission is saved. The worker has not
                            reported verified plan usage yet; a saved grant
                            alone does not prove access.
                          </>
                        )}
                        {plan.state === "refreshable"
                          ? " The session renews automatically at next use."
                          : ""}
                      </p>
                      <p>
                        <a
                          className="provider-link"
                          href={CHATGPT_USAGE_SETTINGS_URL}
                        >
                          Manage usage in ChatGPT settings
                        </a>
                      </p>
                      <PlanSignOut />
                    </>
                  ) : (
                    <>
                      <p>
                        {plan.state === "consent_required"
                          ? "Signed in with ChatGPT, but plan usage is not enabled for FounderOS yet. Enable it explicitly:"
                          : "Not signed in with ChatGPT."}{" "}
                        {!plan.planEnabled
                          ? "Plan requests stay disabled until plan usage is granted."
                          : ""}
                      </p>
                      {plan.state === "consent_required" ? (
                        <a
                          className="secondary-button"
                          href="/api/codex-plan/sign-in?consent=1"
                        >
                          Enable ChatGPT plan usage
                        </a>
                      ) : (
                        <a
                          className="secondary-button"
                          href="/api/codex-plan/sign-in"
                        >
                          Continue with ChatGPT
                        </a>
                      )}
                    </>
                  )}
                </div>
              ) : null}
              <details className="provider-capabilities">
                <summary>Capabilities</summary>
                <dl>
                  {capabilityNames.map((name) => {
                    const state = declaration.capabilities[name];
                    return (
                      <div key={name}>
                        <dt>{capabilityLabels[name]}</dt>
                        <dd>
                          <strong>{providerStatusLabel(state.status)}</strong>
                          {state.status === "blocked" && <p>{state.reason}</p>}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
                {capabilityNames.some(
                  (name) =>
                    declaration.capabilities[name].status === "unverified",
                ) && (
                  <p>
                    Unverified means not tested with FounderOS yet. Details are
                    in <code>docs/PROVIDER_COMPATIBILITY.md</code>.
                  </p>
                )}
              </details>
            </article>
          ))}
        </div>
      </section>
    </WorkspaceShell>
  );
}
