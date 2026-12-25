import { useCallback, useEffect, useState } from "react";
import { documentRequest } from "../src/documents/client";

export type Project = { id: string; name: string; isInitial: boolean };

/** The projects to choose from. Without a given one, the initial is chosen. */
export function useProjects(given: string) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(given);
  const [projectsFailed, setProjectsFailed] = useState(false);

  const loadProjects = useCallback(async () => {
    setProjectsFailed(false);
    const result = await documentRequest<{ projects: Project[] }>(
      "GET",
      "/api/projects",
    );
    if (!result.ok) return setProjectsFailed(true);
    setProjects(result.data.projects);
    const initial = result.data.projects.find((p) => p.isInitial);
    setProjectId((current) => current || (initial?.id ?? ""));
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  return { projects, projectId, setProjectId, projectsFailed, loadProjects };
}
