"use client";

import {
  Activity,
  BookCheck,
  Diamond,
  History,
  FileText,
  LayoutDashboard,
  Lightbulb,
  LogOut,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  Rocket,
  Search,
  Settings,
  ShieldCheck,
  SunMoon,
} from "lucide-react";
import { PendingCount } from "./pending-count";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { csrfHeader } from "../src/csrf";
import type { ThemePreference } from "../src/theme-preference";

export function WorkspaceShell({
  title,
  children,
  themePreference,
  page = "overview",
  onboardingPending = false,
  topbarControl,
}: {
  /** The page name in the breadcrumb. */
  title: string;
  children: ReactNode;
  themePreference: ThemePreference;
  page?:
    | "overview"
    | "chat"
    | "documents"
    | "search"
    | "signals"
    | "opportunities"
    | "ventures"
    | "runs"
    | "approvals"
    | "memory"
    | "settings"
    | "onboarding";
  onboardingPending?: boolean;
  topbarControl?: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [theme, setTheme] = useState(themePreference.value);
  const [signingOut, setSigningOut] = useState(false);
  const [message, setMessage] = useState("");
  // A sign-out click before the page script is ready would be lost.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  // Carried between Chat, Documents, Search and Signals. Each page checks it on the server.
  const project = useSearchParams().get("project") ?? "";
  const projectQuery = /^[0-9a-f-]{36}$/i.test(project)
    ? `?project=${project}`
    : "";

  function changeTheme(value: string) {
    if (value !== "dark" && value !== "light" && value !== "system") return;
    setTheme(value);
    document.documentElement.dataset.theme = value;
    document.cookie = `${themePreference.name}=${value}; Path=/; Max-Age=31536000; Secure; SameSite=Strict`;
  }

  async function signOut() {
    setSigningOut(true);
    setMessage("");
    try {
      const response = await fetch("/api/auth/session", {
        method: "DELETE",
        headers: { [csrfHeader]: "1" },
      });
      if (response.ok || response.status === 401) {
        // Let the auth response finish before replacing the document.
        await response.text();
        window.location.reload();
        return;
      }
      setMessage("Could not sign out. Try again.");
    } catch {
      setMessage("Could not reach FounderOS. Try again.");
    }
    setSigningOut(false);
  }

  const landingPage = onboardingPending ? "onboarding" : "overview";
  const landingLabel = onboardingPending ? "Onboarding" : "Overview";
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;

  return (
    <div className="workspace" data-collapsed={collapsed}>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <aside className="sidebar" id="workspace-sidebar">
        <div className="wordmark">
          <span className="brand-icon">
            <Diamond size={17} aria-hidden="true" />
          </span>
          <span className="side-label">FounderOS</span>
        </div>
        <nav className="side-nav" aria-label="Workspace">
          <div className="nav-heading side-label" aria-hidden="true">
            Workspace
          </div>
          <a
            href={onboardingPending ? "/onboarding" : "/"}
            aria-current={page === landingPage ? "page" : undefined}
            title={collapsed ? landingLabel : undefined}
          >
            <LayoutDashboard size={17} aria-hidden="true" />
            <span className="side-label">{landingLabel}</span>
          </a>
          {!onboardingPending && (
            <a
              href={`/chat${projectQuery}`}
              aria-current={page === "chat" ? "page" : undefined}
              title={collapsed ? "AI Chat" : undefined}
            >
              <MessageSquare size={17} aria-hidden="true" />
              <span className="side-label">AI Chat</span>
            </a>
          )}
          {!onboardingPending && (
            <a
              href={`/documents${projectQuery}`}
              aria-current={page === "documents" ? "page" : undefined}
              title={collapsed ? "Documents" : undefined}
            >
              <FileText size={17} aria-hidden="true" />
              <span className="side-label">Documents</span>
            </a>
          )}
          {!onboardingPending && (
            <a
              href={`/search${projectQuery}`}
              aria-current={page === "search" ? "page" : undefined}
              title={collapsed ? "Search" : undefined}
            >
              <Search size={17} aria-hidden="true" />
              <span className="side-label">Search</span>
            </a>
          )}
          {!onboardingPending && (
            <a
              href={`/signals${projectQuery}`}
              aria-current={page === "signals" ? "page" : undefined}
              title={collapsed ? "Signals" : undefined}
            >
              <Radio size={17} aria-hidden="true" />
              <span className="side-label">Signals</span>
            </a>
          )}
          {!onboardingPending && (
            <a
              href={`/opportunities${projectQuery}`}
              aria-current={page === "opportunities" ? "page" : undefined}
              title={collapsed ? "Opportunities" : undefined}
            >
              <Lightbulb size={17} aria-hidden="true" />
              <span className="side-label">Opportunities</span>
            </a>
          )}
          {!onboardingPending && (
            <a
              href={`/ventures${projectQuery}`}
              aria-current={page === "ventures" ? "page" : undefined}
              title={collapsed ? "Ventures" : undefined}
            >
              <Rocket size={17} aria-hidden="true" />
              <span className="side-label">Ventures</span>
            </a>
          )}
          {!onboardingPending && (
            <a
              href={`/runs${projectQuery}`}
              aria-current={page === "runs" ? "page" : undefined}
              title={collapsed ? "Runs" : undefined}
            >
              <History size={17} aria-hidden="true" />
              <span className="side-label">Runs</span>
            </a>
          )}
          {!onboardingPending && (
            <a
              href={`/approvals${projectQuery}`}
              aria-current={page === "approvals" ? "page" : undefined}
              title={collapsed ? "Approvals" : undefined}
            >
              <ShieldCheck size={17} aria-hidden="true" />
              <span className="side-label">Approvals</span>
              <PendingCount project={project} />
            </a>
          )}
          {!onboardingPending && (
            <a
              href={`/memory${projectQuery}`}
              aria-current={page === "memory" ? "page" : undefined}
              title={collapsed ? "Knowledge review" : undefined}
            >
              <BookCheck size={17} aria-hidden="true" />
              <span className="side-label">Knowledge review</span>
            </a>
          )}
          {!onboardingPending && (
            <a
              href={page === "overview" ? "#runtime" : "/#runtime"}
              title={collapsed ? "Local runtime" : undefined}
            >
              <Activity size={17} aria-hidden="true" />
              <span className="side-label">Local runtime</span>
            </a>
          )}
          <a
            href="/settings"
            aria-current={page === "settings" ? "page" : undefined}
            title={collapsed ? "Settings" : undefined}
          >
            <Settings size={17} aria-hidden="true" />
            <span className="side-label">Settings</span>
          </a>
        </nav>
        <div className="sidebar-footer">
          <label className="appearance">
            <SunMoon size={17} aria-hidden="true" />
            <select
              aria-label="Color theme"
              title="Color theme"
              value={theme}
              onChange={(event) => changeTheme(event.target.value)}
            >
              <option value="dark">Dark</option>
              <option value="light">Light</option>
              <option value="system">System</option>
            </select>
          </label>
          <button
            type="button"
            className="side-action"
            title={collapsed ? "Sign out" : undefined}
            disabled={signingOut || !mounted}
            onClick={() => void signOut()}
          >
            <LogOut size={17} aria-hidden="true" />
            <span className="side-label">
              {signingOut ? "Signing out…" : "Sign out"}
            </span>
          </button>
          <div className="form-message" role="status">
            {message}
          </div>
        </div>
      </aside>

      <div className="workspace-body">
        <header className="topbar">
          <button
            className="icon-button"
            aria-controls="workspace-sidebar"
            type="button"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={() => setCollapsed(!collapsed)}
          >
            <ToggleIcon size={18} aria-hidden="true" />
          </button>
          <div className="breadcrumbs">
            <span>Workspace</span>
            <span className="breadcrumb-divider" aria-hidden="true">
              /
            </span>
            <span>{title}</span>
          </div>
          {topbarControl}
        </header>
        <main className="workspace-main" id="main-content" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
