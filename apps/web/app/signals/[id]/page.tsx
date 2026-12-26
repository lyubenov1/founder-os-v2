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
  return projectPage("signals", "Signals", project, (projectId) => (
    <SignalDetailView
      key={`${projectId}:${id}`}
      signalId={id}
      projectId={projectId}
      duplicate={captured === "before"}
    />
  ));
}
