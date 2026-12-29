import { projectPage } from "../../project-page";
import { VentureDetailView } from "../venture-detail";

export const metadata = { title: "Ventures" };

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ ventureId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { ventureId } = await params;
  const { project } = await searchParams;
  return projectPage("ventures", "Ventures", project, (projectId) => (
    <VentureDetailView
      key={`${projectId}:${ventureId}`}
      projectId={projectId}
      id={ventureId}
    />
  ));
}
