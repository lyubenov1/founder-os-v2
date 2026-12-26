import { Activity, Lightbulb, Radio, Sparkles, Workflow } from "lucide-react";
import type { WorkerHealth } from "@founderos/worker/health";
import {
  opportunityCountCard,
  runCountCard,
  signalCountCard,
} from "../src/overview-counts";
import type { OverviewData } from "../src/overview-read";
import type { ThemePreference } from "../src/theme-preference";
import { OverviewProjectFilter } from "./overview-project-filter";
import { RefreshStatus } from "./refresh-status";
import { WorkspaceShell } from "./workspace-shell";

export type RuntimeSnapshot = Omit<WorkerHealth, "status"> & {
  status: WorkerHealth["status"] | "unavailable";
  checkedAt: Date;
};

const statusText = {
  healthy: "Running",
  starting: "Starting",
  stopped: "Stopped",
  stale: "Heartbeat stale",
  missing: "No heartbeat",
  unavailable: "Status unavailable",
} satisfies Record<RuntimeSnapshot["status"], string>;

const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  dateStyle: "medium",
  timeStyle: "medium",
});

function RuntimeTime({ value }: { value: Date }) {
  return <time dateTime={value.toISOString()}>{clock.format(value)} UTC</time>;
}

export function Overview({
  runtime,
  data,
  projects,
  projectId,
  liveChat,
  theme,
}: {
  runtime: RuntimeSnapshot;
  data: OverviewData;
  /** Open projects; empty when they cannot be read. */
  projects: { id: string; name: string }[];
  /** The filter, or all projects without it. */
  projectId?: string;
  liveChat: boolean;
  theme: ThemePreference;
}) {
  const status = statusText[runtime.status];
  // Lists show one project, so "all" links to each project's list.
  const shown = projectId
    ? projects.filter((project) => project.id === projectId)
    : projects;
  const runs = runCountCard(data.runs);
  // Without a filter, the Approvals page opens the project of the approval
  // that expires first.
  const waiting = data.pending !== "unavailable" && data.pending > 0;
  const cards = [
    {
      card: signalCountCard(data.signals),
      Icon: Radio,
      path: "/signals?state=active&",
      open: "View captured list",
    },
    {
      card: opportunityCountCard(data.opportunities),
      Icon: Lightbulb,
      path: "/opportunities?stage=open&",
      open: "View pipeline",
    },
    {
      card: runs,
      Icon: Workflow,
      path: "/runs?state=active&",
      open: "View active runs",
    },
  ];
  return (
    <WorkspaceShell
      themePreference={theme}
      title="Overview"
      topbarControl={
        <div className="topbar-status" data-status={runtime.status}>
          <span className="status-dot" aria-hidden="true" />
          <span>
            Worker at last check · <strong>{status}</strong>
          </span>
        </div>
      }
    >
      <div className="page-heading">
        <h1>Founder dashboard</h1>
        <p>Review workspace activity and check the local runtime.</p>
      </div>

      <section aria-labelledby="activity-title" className="overview-section">
        <h2 id="activity-title">Workspace activity</h2>
        {projects.length > 0 && (
          <OverviewProjectFilter
            projects={projects}
            current={projectId ?? ""}
          />
        )}
        <div className="activity-grid">
          {cards.map(({ card, Icon, path, open }) => (
            <div key={card.title} className="panel activity-card">
              <Icon size={18} aria-hidden="true" />
              <h3>{card.title}</h3>
              <p className="activity-count">{card.value}</p>
              <p>{card.description}</p>
              {shown.map((project) => (
                <a
                  key={project.id}
                  className="provider-link activity-link"
                  href={`${path}project=${project.id}`}
                >
                  {open}
                  {shown.length > 1 && `: ${project.name}`}
                </a>
              ))}
              {card === runs && waiting && (
                <a
                  className="provider-link activity-link"
                  href={
                    projectId ? `/approvals?project=${projectId}` : "/approvals"
                  }
                >
                  Review waiting approval
                </a>
              )}
            </div>
          ))}
          <div className="panel activity-card">
            <h3>Recent signals</h3>
            {data.recent === "unavailable" ? (
              <p>Unavailable</p>
            ) : data.recent.length === 0 ? (
              <p>No signals to show.</p>
            ) : (
              <ul className="document-list">
                {data.recent.map((signal) => (
                  <li key={signal.id}>
                    <a
                      className="provider-link"
                      href={`/signals/${signal.id}?project=${signal.projectId}`}
                    >
                      {signal.title || "Untitled signal"}
                    </a>{" "}
                    · {signal.verdict?.replaceAll("_", " ") ?? "not assessed"}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>

      <div className="detail-grid">
        <section
          className="panel detail-panel"
          id="runtime"
          tabIndex={-1}
          aria-labelledby="runtime-title"
        >
          <div className="detail-heading">
            <span className="panel-icon">
              <Activity size={18} aria-hidden="true" />
            </span>
            <h2 id="runtime-title">Local runtime</h2>
          </div>

          <h3>Background worker</h3>
          <div className="runtime-feedback" role="status">
            <span className="status-badge" data-status={runtime.status}>
              <span className="status-dot" aria-hidden="true" />
              {status}
            </span>
            <p>
              {runtime.action ??
                "The background worker is reporting a current heartbeat."}
            </p>
          </div>
          <dl className="runtime-times">
            <div>
              <dt>Reported heartbeat</dt>
              <dd>
                {runtime.heartbeatAt ? (
                  <RuntimeTime value={runtime.heartbeatAt} />
                ) : (
                  "Unavailable"
                )}
              </dd>
            </div>
            <div>
              <dt>Checked at</dt>
              <dd>
                <RuntimeTime value={runtime.checkedAt} />
              </dd>
            </div>
          </dl>
          <RefreshStatus />
        </section>

        <section className="panel detail-panel" aria-labelledby="ai-title">
          <div className="detail-heading">
            <span className="panel-icon">
              <Sparkles size={18} aria-hidden="true" />
            </span>
            <h2 id="ai-title">AI workspace</h2>
          </div>
          <p className="provider-state">Provider status is shown in Settings</p>
          <p>
            {liveChat
              ? "Live chat is allowed. If a provider is connected, it receives the messages you send, with their context and the files it reads."
              : "Live chat is off, so no cloud provider receives your prompts or files. With a live provider, selected prompts and context would be sent to it."}
          </p>
          <p>
            <a className="provider-link" href="/settings">
              View provider settings
            </a>
          </p>
          <div className="unavailable-input">
            <label htmlFor="quick-prompt">Quick prompt</label>
            <input
              id="quick-prompt"
              disabled
              placeholder="Unavailable"
              aria-describedby="quick-prompt-help"
            />
            <p id="quick-prompt-help">
              This box does not send anything. Chat is on the{" "}
              <a className="provider-link" href="/chat">
                AI Chat
              </a>{" "}
              page.
            </p>
          </div>
        </section>
      </div>
    </WorkspaceShell>
  );
}
