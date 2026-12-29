"use client";

import {
  Command,
  Diamond,
  LayoutDashboard,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  SunMoon,
} from "lucide-react";
import { CommandPalette, isMac, opensPalette } from "./command-palette";
import { PendingCount } from "./pending-count";
import { CapturedCount, QuickCapture, useQuickCapture } from "./quick-capture";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { csrfHeader } from "../src/csrf";
import type { ThemePreference } from "../src/theme-preference";
import {
  pageHref,
  workspacePages,
  type WorkspacePageId,
} from "./workspace-pages";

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
  page?: WorkspacePageId | "onboarding";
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
  const [open, setOpen] = useState<"palette" | "capture" | null>(null);
  // A late close event must not close the dialog opened after it.
  const closed = (name: "palette" | "capture") =>
    setOpen((current) => (current === name ? null : current));
  const capture = useQuickCapture();
  const commandsOffered = mounted && !onboardingPending;
  useEffect(() => {
    if (!commandsOffered) return;
    const onKey = (event: KeyboardEvent) => {
      // Never over another open dialog, or itself.
      if (
        !opensPalette(event, isMac()) ||
        document.querySelector("dialog[open]")
      )
        return;
      event.preventDefault();
      setOpen("palette");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [commandsOffered]);
  // Carried between the pages of a project. Each page checks it on the server.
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
          {onboardingPending && (
            <a
              href="/onboarding"
              aria-current={page === "onboarding" ? "page" : undefined}
              title={collapsed ? "Onboarding" : undefined}
            >
              <LayoutDashboard size={17} aria-hidden="true" />
              <span className="side-label">Onboarding</span>
            </a>
          )}
          {workspacePages
            .filter((entry) => !onboardingPending || "always" in entry)
            .map((entry) => (
              <a
                key={entry.id}
                href={pageHref(entry, projectQuery, page)}
                aria-current={page === entry.id ? "page" : undefined}
                title={collapsed ? entry.label : undefined}
              >
                <entry.icon size={17} aria-hidden="true" />
                <span className="side-label">{entry.label}</span>
                {entry.id === "approvals" && <PendingCount project={project} />}
              </a>
            ))}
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
            <span className="breadcrumb-root">Workspace</span>
            <span className="breadcrumb-divider" aria-hidden="true">
              /
            </span>
            <span>{title}</span>
          </div>
          {!onboardingPending && (
            <div className="topbar-actions">
              <button
                type="button"
                className="secondary-button"
                aria-keyshortcuts={
                  mounted ? (isMac() ? "Meta+K" : "Control+K") : undefined
                }
                title="Commands"
                disabled={!mounted}
                onClick={() => setOpen("palette")}
              >
                <Command size={15} aria-hidden="true" />
                <span className="topbar-label">Commands</span>
                {mounted && (
                  <kbd className="topbar-label" aria-hidden="true">
                    {isMac() ? "⌘K" : "Ctrl K"}
                  </kbd>
                )}
              </button>
              <button
                type="button"
                className="secondary-button"
                title="Capture a signal"
                disabled={!mounted}
                onClick={() => setOpen("capture")}
              >
                <Plus size={15} aria-hidden="true" />
                <span className="topbar-label">Capture a signal</span>
                {capture.badge && (
                  <span className="capture-badge">{capture.badge}</span>
                )}
              </button>
              <span className="visually-hidden" role="status">
                {open === "capture" || !capture.badge
                  ? ""
                  : `Quick capture: ${capture.badge}`}
              </span>
            </div>
          )}
          {topbarControl}
        </header>
        <main className="workspace-main" id="main-content" tabIndex={-1}>
          <CapturedCount value={capture.count}>{children}</CapturedCount>
        </main>
      </div>
      {open === "palette" && (
        <CommandPalette
          projectQuery={projectQuery}
          page={page}
          onCapture={() => setOpen("capture")}
          onClose={() => closed("palette")}
        />
      )}
      {open === "capture" && (
        <QuickCapture
          state={capture}
          selected={project}
          onClose={() => closed("capture")}
        />
      )}
    </div>
  );
}
