import { projectPage } from "../project-page";
import { DocumentsWorkspace } from "./documents-workspace";

export const metadata = { title: "Documents" };

export default async function DocumentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { project } = await searchParams;
  return projectPage("documents", "Documents", project, (id) => (
    <DocumentsWorkspace key={id} initialProjectId={id} />
  ));
}
