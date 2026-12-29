import { projectPage } from "../project-page";
import { VenturesWorkspace } from "./ventures-workspace";

export const metadata = { title: "Ventures" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { project } = await searchParams;
  return projectPage("ventures", "Ventures", project, (id) => (
    <VenturesWorkspace key={id} initialProjectId={id ?? ""} />
  ));
}
