import type { ReactNode } from "react";
import { pageProjects } from "../src/page-projects";
import { readThemePreference } from "../src/theme-preference";
import { pageOwner } from "./page-owner";
import { WorkspaceShell } from "./workspace-shell";

/** The sign-in, project check and shell of a page whose content loads itself. */
export async function projectPage(
  page: "documents" | "search" | "signals" | "ventures" | "growth" | "memory",
  title: string,
  requested: string | string[] | undefined,
  children: (projectId: string | undefined) => ReactNode,
) {
  const { owner, signIn } = await pageOwner();
  if (!owner) return signIn;
  const project =
    requested === undefined
      ? undefined
      : (await pageProjects())?.projects.find(
          (candidate) => candidate.id === requested,
        )?.id;
  return (
    <WorkspaceShell
      page={page}
      title={title}
      themePreference={await readThemePreference()}
      onboardingPending={!owner.onboardingCompletedAt}
    >
      {requested !== undefined && !project ? (
        <div className="chat-empty" role="alert">
          <h1>This project does not exist.</h1>
          <a className="provider-link" href={`/${page}`}>
            Open the default project
          </a>
        </div>
      ) : (
        children(project)
      )}
    </WorkspaceShell>
  );
}
