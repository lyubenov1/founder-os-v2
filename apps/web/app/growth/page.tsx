import { projectPage } from "../project-page";
import { GrowthWorkspace } from "./growth-workspace";

export const metadata = { title: "Leads and outreach" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { project, tab } = await searchParams;
  return projectPage("growth", "Leads and outreach", project, (id) => (
    <GrowthWorkspace
      key={id}
      initialProjectId={id ?? ""}
      initialTab={tab === "companies" ? tab : "leads"}
    />
  ));
}
