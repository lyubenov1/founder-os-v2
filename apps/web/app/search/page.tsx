import { projectPage } from "../project-page";
import { readSearch } from "../../src/documents/client";
import { SearchWorkspace } from "./search-workspace";

export const metadata = { title: "Search" };

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const { project } = params;
  return projectPage("search", "Search", project, (id) => (
    <SearchWorkspace
      key={id}
      initialProjectId={id}
      initial={readSearch(params)}
    />
  ));
}
