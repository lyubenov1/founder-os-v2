"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { GrowthOverview } from "../../src/growth/client";
import { errorText, opportunityRequest } from "../../src/opportunities/client";
import type { Act } from "../opportunities/opportunity-detail";
import { Tabs } from "../tabs";
import { useProjects } from "../use-projects";
import { CompaniesPanel } from "./companies-panel";
import { CountsPanel } from "./counts-panel";
import { LeadsPanel } from "./leads-panel";

const TABS = {
  leads: "Leads",
  companies: "Companies and contacts",
  counts: "Counts",
};
type Tab = keyof typeof TABS;

export function GrowthWorkspace({
  initialProjectId,
  initialTab,
}: {
  /** Empty means the initial project. */
  initialProjectId: string;
  initialTab: Tab;
}) {
  const { projects, projectId, projectsFailed, loadProjects } =
    useProjects(initialProjectId);
  const [found, setFound] = useState<GrowthOverview | null>(null);
  const [failed, setFailed] = useState("");
  const [tab, setTab] = useState<Tab>(initialTab);
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    if (!projectId) return;
    const result = await opportunityRequest<GrowthOverview>(
      "GET",
      `/api/growth?project=${projectId}`,
    );
    if (result.ok) {
      setFound(result.data);
      setFailed("");
    } else setFailed(errorText(result.error.code));
  }, [projectId]);
  useEffect(() => {
    void load();
  }, [load]);

  // The record the address names exists only once the list is loaded.
  const shown = useRef(false);
  useEffect(() => {
    if (!found || shown.current) return;
    shown.current = true;
    const { hash } = window.location;
    if (hash) document.getElementById(hash.slice(1))?.focus();
  }, [found]);

  const act: Act = async (input) => {
    setMessage("");
    const result = await opportunityRequest(
      "POST",
      `/api/growth/actions?project=${projectId}`,
      input,
    );
    if (result.ok || result.error.code !== "invalid_input") await load();
    setMessage(result.ok ? "Saved." : errorText(result.error.code));
    return result.ok ? null : result.error;
  };

  return (
    <div className="onboarding documents opportunities">
      <div className="page-heading">
        <h1>Leads and outreach</h1>
        <p>
          You enter and decide everything here. FounderOS looks nothing up and
          never sends a message.
        </p>
      </div>
      {projects.length > 0 && (
        <label>
          Project{" "}
          <select
            value={projectId}
            onChange={(event) =>
              window.location.assign(`/growth?project=${event.target.value}`)
            }
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {(failed || projectsFailed) && (
        <div role="alert">
          <p>{failed || "The projects could not be loaded."}</p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              if (projectsFailed) void loadProjects();
              void load();
            }}
          >
            Try again
          </button>
        </div>
      )}
      {!found ? (
        !failed && !projectsFailed && <p role="status">Loading…</p>
      ) : (
        <Tabs
          label="Leads and outreach"
          names={TABS}
          selected={tab}
          onSelect={(name) => {
            setTab(name);
            setMessage("");
          }}
          message={message}
          panel={(name) =>
            name === "leads" ? (
              <LeadsPanel
                found={found}
                projectId={projectId}
                act={act}
                onCompanies={() => setTab("companies")}
              />
            ) : name === "companies" ? (
              <CompaniesPanel found={found} act={act} />
            ) : (
              <CountsPanel subjects={found.subjects} />
            )
          }
        />
      )}
    </div>
  );
}
