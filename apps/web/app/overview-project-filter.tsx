"use client";

import { useRouter } from "next/navigation";

export function OverviewProjectFilter({
  projects,
  current,
}: {
  projects: { id: string; name: string }[];
  /** A project ID, or empty for all projects. */
  current: string;
}) {
  const router = useRouter();
  return (
    <label>
      Project{" "}
      <select
        value={current}
        onChange={(event) =>
          router.push(
            event.target.value ? `/?project=${event.target.value}` : "/",
          )
        }
      >
        <option value="">All projects</option>
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </select>
    </label>
  );
}
