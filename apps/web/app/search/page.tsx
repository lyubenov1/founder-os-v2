import { projectPage } from "../project-page";
import { SearchWorkspace } from "./search-workspace";

export const metadata = { title: "Search" };

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { project } = await searchParams;
  return projectPage("search", "Search", project, (id) => (
    <SearchWorkspace key={id} initialProjectId={id} />
  ));
}
