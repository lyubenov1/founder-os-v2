import { createRunHistoryStore } from "@founderos/agents";
import { webDatabase } from "../../src/live-auth";
import { HistoryPage, type Query } from "../history-page";
import { ApprovalsWorkspace } from "./approvals-workspace";

export const metadata = { title: "Approvals" };

export default async function ApprovalsPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const query = await searchParams;
  const before = typeof query.before === "string" ? query.before : "";
  return (
    <HistoryPage
      page="approvals"
      title="Approvals"
      path="/approvals"
      query={query}
      fallback={async (workspaceId) =>
        (
          await createRunHistoryStore(webDatabase()).pendingInWorkspace(
            workspaceId,
          )
        ).firstProjectId
      }
    >
      {(project) => (
        <ApprovalsWorkspace
          key={`${project}:${before}`}
          project={project}
          before={before}
        />
      )}
    </HistoryPage>
  );
}
