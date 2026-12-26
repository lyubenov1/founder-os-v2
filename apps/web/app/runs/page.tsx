import { HistoryPage, type Query } from "../history-page";
import { providerNames } from "../provider-names";
import { parseRunFilters } from "../../src/history/view";
import { RunsList } from "./runs-list";

export const metadata = { title: "Runs" };

export default async function RunsPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const query = await searchParams;
  const filters = parseRunFilters(query);
  return (
    <HistoryPage page="runs" title="Runs" path="/runs" query={query}>
      {(project) => (
        <RunsList
          key={JSON.stringify([project, filters])}
          project={project}
          filters={filters}
          providers={providerNames()}
        />
      )}
    </HistoryPage>
  );
}
