import { readListView } from "../../src/signals/client";
import { projectPage } from "../project-page";
import { SignalsWorkspace } from "./signals-workspace";

export const metadata = { title: "Signals" };

export default async function SignalsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  return projectPage("signals", "Signals", params.project, (id) => (
    <SignalsWorkspace
      key={id}
      initialProjectId={id}
      initial={readListView(params)}
    />
  ));
}
