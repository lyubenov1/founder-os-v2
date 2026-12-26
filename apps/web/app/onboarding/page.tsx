import {
  providerStatusLabel,
  readProviderStatus,
} from "../../src/provider-status";
import { readThemePreference } from "../../src/theme-preference";
import { webWorkspace } from "../../src/web-workspace";
import { pageOwner } from "../page-owner";
import { WorkspaceShell } from "../workspace-shell";
import { CompleteOnboarding } from "./complete-onboarding";
import { StarterPreferences } from "./starter-preferences";

export const metadata = { title: "Onboarding" };

export default async function OnboardingPage() {
  const { owner, signIn } = await pageOwner();
  if (!owner) return signIn;

  const [theme, workspace] = await Promise.all([
    readThemePreference(),
    webWorkspace(),
  ]);
  const { providers } = readProviderStatus();

  return (
    <WorkspaceShell
      page="onboarding"
      themePreference={theme}
      onboardingPending={!owner.onboardingCompletedAt}
      title="Onboarding"
    >
      <div className="onboarding">
        <div className="page-heading">
          <h1>Set up your workspace</h1>
        </div>

        <section
          className="panel detail-panel"
          aria-labelledby="workspace-location"
        >
          <h2 id="workspace-location">Workspace location</h2>
          {workspace ? (
            <p>
              Your local workspace is at{" "}
              <code className="onboarding-path">{workspace.dir}</code>
            </p>
          ) : (
            <p>
              The workspace folder could not be verified. Check{" "}
              <code>FOUNDEROS_WORKSPACE_DIR</code> in <code>.env</code>, run{" "}
              <code>pnpm local:setup</code>, then reload this page.
            </p>
          )}
        </section>

        <section
          className="panel detail-panel"
          aria-labelledby="inference-providers"
        >
          <h2 id="inference-providers">Inference and providers</h2>
          <p>
            FounderOS has no local model provider. Remote inference sends
            prompts and any context you include to the provider. Your workspace
            files are stored locally.
          </p>
          <ul className="onboarding-status-list">
            {providers.map(({ declaration, health }) => (
              <li key={declaration.providerId}>
                <span>{declaration.displayName}</span>
                <span className="status-badge">
                  {providerStatusLabel(health.status)}
                </span>
                {"reason" in declaration.availability && (
                  <span className="onboarding-status-detail">
                    {declaration.availability.reason}
                  </span>
                )}
              </li>
            ))}
          </ul>
          <a className="provider-link" href="/settings#providers">
            View provider connection requirements
          </a>
        </section>

        {workspace && <StarterPreferences />}

        {owner.onboardingCompletedAt ? (
          <a className="secondary-button" href="/settings">
            Back to Settings
          </a>
        ) : (
          <div>
            <p className="onboarding-note">
              You can use the workspace without a provider. Connecting one is a
              separate owner action.
            </p>
            <CompleteOnboarding workspaceAvailable={workspace !== null} />
          </div>
        )}
      </div>
    </WorkspaceShell>
  );
}
