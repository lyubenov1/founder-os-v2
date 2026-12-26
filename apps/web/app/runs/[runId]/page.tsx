import { notFound } from "next/navigation";
import { HistoryPage, type Query } from "../../history-page";
import { providerNames } from "../../provider-names";
import { RunDetail } from "./run-detail";

export const metadata = { title: "Run" };

export default async function RunPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<Query>;
}) {
  const { runId } = await params;
  if (!/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(runId)) notFound();
  return (
    <HistoryPage
      page="runs"
      title="Run"
      path={`/runs/${runId}`}
      query={await searchParams}
    >
      {(project) => (
        <RunDetail
          key={`${project}:${runId}`}
          project={project}
          runId={runId}
          providers={providerNames()}
        />
      )}
    </HistoryPage>
  );
}
