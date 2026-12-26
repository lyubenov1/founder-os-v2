import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { pageProjects } from "../src/page-projects";
import { unregisteredText } from "../src/chat/client";
import { readThemePreference } from "../src/theme-preference";
import { ProjectSelector } from "./chat/project-selector";
import { pageOwner } from "./page-owner";
import { WorkspaceShell } from "./workspace-shell";

export type Query = Record<string, string | string[] | undefined>;

/**
 * The sign-in, project choice and shell of the Runs and Approvals pages.
 * A URL without a project is redirected to `fallback`, or the default one.
 */
export async function HistoryPage({
  page,
  title,
  path,
  query,
  children,
  fallback,
}: {
  page: "runs" | "approvals";
  title: string;
  /** This page's own path. */
  path: string;
  query: Query;
  children: (project: string) => ReactNode;
  /** The project to open when the URL names none, read on the server. */
  fallback?: (workspaceId: string) => Promise<string | null>;
}) {
  const { owner, signIn } = await pageOwner();
  if (!owner) return signIn;
  if (!owner.onboardingCompletedAt) redirect("/onboarding");
  const scope = await pageProjects();
  if (scope && query.project === undefined) {
    const chosen =
      fallback && (await fallback(scope.initial.workspaceId).catch(() => null));
    const rest = new URLSearchParams({
      project:
        scope.projects.find((candidate) => candidate.id === chosen)?.id ??
        scope.initial.id,
    });
    for (const [key, value] of Object.entries(query))
      if (typeof value === "string") rest.set(key, value);
    redirect(`${path}?${rest.toString()}`);
  }
  const project = scope?.projects.find(
    (candidate) => candidate.id === query.project,
  )?.id;
  return (
    <WorkspaceShell
      page={page}
      themePreference={await readThemePreference()}
      topbarControl={
        scope &&
        project && (
          <ProjectSelector
            current={project}
            path={`/${page}`}
            projects={scope.projects.map(({ id, name }) => ({ id, name }))}
          />
        )
      }
      title={title}
    >
      {project ? (
        children(project)
      ) : (
        <div className="chat-empty" role="alert">
          {scope ? (
            <>
              <p>This project does not exist.</p>
              <a className="provider-link" href={`/${page}`}>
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
