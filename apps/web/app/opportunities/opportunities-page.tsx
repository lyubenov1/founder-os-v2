import { readListFilters } from "../../src/opportunities/client";
import { pageProjects } from "../../src/page-projects";
import { readThemePreference } from "../../src/theme-preference";
import { pageOwner } from "../page-owner";
import { WorkspaceShell } from "../workspace-shell";
import { OpportunitiesWorkspace } from "./opportunities-workspace";
import { OpportunityDetailView } from "./opportunity-detail";

/** The list, or one opportunity, behind the same session and project checks. */
export async function OpportunitiesPage({
  searchParams,
  opportunityId,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
  opportunityId?: string;
}) {
  const { owner, signIn } = await pageOwner();
  if (!owner) return signIn;
  const params = await searchParams;
  const requested = params.project;
  const available = await pageProjects();
  const project =
    requested === undefined
      ? available?.initial.id
      : available?.projects.find((candidate) => candidate.id === requested)?.id;
  return (
    <WorkspaceShell
      page="opportunities"
      themePreference={await readThemePreference()}
      onboardingPending={!owner.onboardingCompletedAt}
      title="Opportunities"
    >
      {!project ? (
        <div className="chat-empty" role="alert">
          <h1>
            {requested === undefined
              ? "The workspace is not available."
              : "This project does not exist."}
          </h1>
          <a className="provider-link" href="/opportunities">
            Open the default project
          </a>
        </div>
      ) : opportunityId ? (
        <OpportunityDetailView
          key={`${project}:${opportunityId}`}
          projectId={project}
          id={opportunityId}
        />
      ) : (
        <OpportunitiesWorkspace
          key={project}
          projectId={project}
          projects={available!.projects.map(({ id, name }) => ({ id, name }))}
          initial={readListFilters(params)}
        />
      )}
    </WorkspaceShell>
  );
}
