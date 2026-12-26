import { workerHealth } from "@founderos/worker/health";
import { redirect } from "next/navigation";
import { codexChatOn } from "../src/chat/page-providers";
import { webDatabase } from "../src/live-auth";
import { readThemePreference } from "../src/theme-preference";
import { pageOwner } from "./page-owner";
import { pageProjects } from "../src/page-projects";
import { readOverview } from "../src/overview-read";
import { webWorkspace } from "../src/web-workspace";
import { Overview, type RuntimeSnapshot } from "./overview";

// The title template of the layout does not apply to a page in its own segment.
export const metadata = { title: { absolute: "Overview · FounderOS" } };

async function readRuntime(): Promise<RuntimeSnapshot> {
  try {
    const health = await workerHealth(webDatabase());
    return { ...health, checkedAt: new Date() };
  } catch {
    return {
      status: "unavailable",
      action:
        "Check the local database and worker terminal, then refresh status.",
      checkedAt: new Date(),
    };
  }
}

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { owner, signIn } = await pageOwner();
  if (!owner) return signIn;

  if (!owner.onboardingCompletedAt) redirect("/onboarding");

  const requested = (await searchParams).project;
  const [workspace, available] = await Promise.all([
    webWorkspace(),
    pageProjects().catch(() => null),
  ]);
  const projects = available?.projects ?? [];
  const projectId = projects.find((project) => project.id === requested)?.id;
  // A filter that cannot be checked is not replaced by all projects.
  if (requested !== undefined && !projectId) redirect("/");
  const [runtime, data, theme] = await Promise.all([
    readRuntime(),
    readOverview(webDatabase(), workspace?.id ?? null, projectId),
    readThemePreference(),
  ]);
  return (
    <Overview
      runtime={runtime}
      data={data}
      projects={projects.map(({ id, name }) => ({ id, name }))}
      projectId={projectId}
      liveChat={available !== null && codexChatOn(projects.length)}
      theme={theme}
    />
  );
}
