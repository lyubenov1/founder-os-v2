import { pageProviderOptions } from "../../../src/chat/page-providers";
import { pageProjects } from "../../../src/page-projects";
import { projectPage } from "../../project-page";
import { SignalDetailView } from "../signal-detail";

export const metadata = { title: "Signals" };

export default async function SignalPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const { project, captured } = await searchParams;
  const providers = pageProviderOptions(
    (await pageProjects())?.projects.length ?? 0,
  );
  return projectPage("signals", "Signals", project, (projectId) => (
    <SignalDetailView
      key={`${projectId}:${id}`}
      signalId={id}
      projectId={projectId}
      providers={providers}
      duplicate={captured === "before"}
    />
  ));
}
