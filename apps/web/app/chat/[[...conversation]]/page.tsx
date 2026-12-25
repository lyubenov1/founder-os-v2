import { fixtureProviderEnabled } from "@founderos/worker/fixture-provider";
import { notFound, redirect } from "next/navigation";
import { chatProviderOptions } from "../../../src/chat/provider-options";
import { liveProvidersEnabled } from "../../../src/chat/run-spec";
import { readThemePreference } from "../../../src/theme-preference";
import { pageOwner } from "../../page-owner";
import { WorkspaceShell } from "../../workspace-shell";
import { ChatWorkspace } from "../chat-workspace";
import { ProjectSelector } from "../project-selector";
import { liveIsolationMessage } from "../../../src/chat/api";
import { unregisteredText } from "../../../src/chat/client";
import { pageProjects } from "../../../src/page-projects";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function ChatPage({
  params,
  searchParams,
}: {
  params: Promise<{ conversation?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { owner, signIn } = await pageOwner();
  if (!owner) return signIn;
  if (!owner.onboardingCompletedAt) redirect("/onboarding");

  const { conversation = [] } = await params;
  if (conversation.length > 1) notFound();
  const conversationId = conversation[0] ?? null;
  if (conversationId !== null && !uuid.test(conversationId)) notFound();
  const query = await searchParams;
  const branch = query.branch;
  const branchId =
    typeof branch === "string" && uuid.test(branch) ? branch : null;

  const scope = await pageProjects();
  if (scope && query.project === undefined) {
    const path = conversationId ? `/chat/${conversationId}` : "/chat";
    const rest = branchId ? `&branch=${branchId}` : "";
    redirect(`${path}?project=${scope.initial.id}${rest}`);
  }
  const project = scope?.projects.find(
    (candidate) => candidate.id === query.project,
  )?.id;

  const theme = await readThemePreference();
  const providers = chatProviderOptions({
    fixtureEnabled: fixtureProviderEnabled(),
    liveProvidersEnabled: liveProvidersEnabled(),
  }).map((option) =>
    // Refused again by the server at turn creation and at claim.
    (scope?.projects.length ?? 0) > 1 &&
    option.providerId !== "fixture" &&
    option.selectable
      ? {
          ...option,
          selectable: false,
          status: "Off",
          detail: liveIsolationMessage,
          billingMode: null,
        }
      : option,
  );

  return (
    <WorkspaceShell
      page="chat"
      themePreference={theme}
      topbarControl={
        scope &&
        project && (
          <ProjectSelector
            current={project}
            projects={scope.projects.map(({ id, name }) => ({ id, name }))}
          />
        )
      }
      title="AI Chat"
    >
      {project ? (
        <ChatWorkspace
          key={project}
          project={project}
          providers={providers}
          initialConversationId={conversationId}
          initialBranchId={branchId}
        />
      ) : (
        <div className="chat-empty" role="alert">
          {scope ? (
            <>
              <p>This project does not exist.</p>
              <a className="provider-link" href="/chat">
                Open the default project
              </a>
            </>
          ) : (
            <p>{unregisteredText}</p>
          )}
        </div>
      )}
    </WorkspaceShell>
  );
}
