"use client";

import { useCallback, useEffect, useState } from "react";
import {
  dateTime,
  errorText,
  opportunityRequest,
  UNKNOWN,
} from "../../src/opportunities/client";
import type { VentureSummary } from "../../src/ventures/client";
import { ModelOriginNote } from "../opportunities/model-origin";
import { useProjects } from "../use-projects";

export function VenturesWorkspace({
  initialProjectId,
}: {
  /** Empty means the initial project. */
  initialProjectId: string;
}) {
  const { projects, projectId, projectsFailed, loadProjects } =
    useProjects(initialProjectId);
  const [ventures, setVentures] = useState<VentureSummary[] | null>(null);
  const [failed, setFailed] = useState("");

  const load = useCallback(async () => {
    if (!projectId) return;
    const result = await opportunityRequest<{ ventures: VentureSummary[] }>(
      "GET",
      `/api/ventures?project=${projectId}`,
    );
    if (result.ok) {
      setVentures(result.data.ventures);
      setFailed("");
    } else setFailed(errorText(result.error.code));
  }, [projectId]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="onboarding documents opportunities">
      <div className="page-heading">
        <h1>Ventures</h1>
        <p>
          A project has one venture at most. It starts when you decide that a
          validated opportunity becomes one.
        </p>
      </div>
      {projects.length > 0 && (
        <label>
          Project{" "}
          <select
            value={projectId}
            onChange={(event) =>
              window.location.assign(`/ventures?project=${event.target.value}`)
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
      {failed || projectsFailed ? (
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
      ) : !ventures ? (
        <p role="status">Loading…</p>
      ) : ventures.length === 0 ? (
        <p>
          This project has no venture yet.{" "}
          <a
            className="provider-link"
            href={`/opportunities?project=${projectId}&stage=validated`}
          >
            View validated opportunities
          </a>
        </p>
      ) : (
        ventures.map((venture) => (
          <section
            key={venture.id}
            className="panel detail-panel"
            aria-label={venture.fields.name}
          >
            <h2>
              <a
                className="provider-link"
                href={`/ventures/${venture.id}?project=${projectId}`}
              >
                {venture.fields.name}
              </a>
            </h2>
            <ModelOriginNote
              origin={venture.modelOrigin}
              query={`?project=${projectId}`}
            />
            <p className="signal-text">
              Objective: {venture.fields.objective || UNKNOWN}
            </p>
            <p>Updated {dateTime(venture.updatedAt)}</p>
          </section>
        ))
      )}
    </div>
  );
}
