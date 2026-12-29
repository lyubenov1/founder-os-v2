import { projectPage } from "../../project-page";
import { LeadDetailView } from "../lead-detail";

export const metadata = { title: "Leads and outreach" };

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ leadId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { leadId } = await params;
  const { project } = await searchParams;
  return projectPage("growth", "Leads and outreach", project, (projectId) => (
    <LeadDetailView
      key={`${projectId}:${leadId}`}
      projectId={projectId}
      id={leadId}
    />
  ));
}
