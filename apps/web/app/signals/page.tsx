import { projectPage } from "../project-page";
import { SignalsWorkspace } from "./signals-workspace";

export default async function SignalsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { project, tab, state } = await searchParams;
  return projectPage("signals", "Signals", project, (id) => (
    <SignalsWorkspace
      key={id}
      initialProjectId={id}
      initialTab={tab === "insights" ? "insights" : "signals"}
      initialState={state === "active" ? "active" : ""}
    />
  ));
}
