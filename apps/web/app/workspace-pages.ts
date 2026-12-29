import {
  Activity,
  BookCheck,
  FileText,
  History,
  LayoutDashboard,
  Lightbulb,
  MessageSquare,
  Radio,
  Rocket,
  Search,
  Settings,
  ShieldCheck,
  Users,
  type LucideIcon,
} from "lucide-react";

type Page = {
  id: string;
  label: string;
  href: string;
  icon: LucideIcon;
  /** The address carries the selected project. */
  scoped?: true;
  /** Also reachable before onboarding is done. */
  always?: true;
};

/** The pages of the workspace, in order. The side bar and the command palette both show this list. */
export const workspacePages = [
  { id: "overview", label: "Overview", href: "/", icon: LayoutDashboard },
  {
    id: "chat",
    label: "AI Chat",
    href: "/chat",
    icon: MessageSquare,
    scoped: true,
  },
  {
    id: "documents",
    label: "Documents",
    href: "/documents",
    icon: FileText,
    scoped: true,
  },
  {
    id: "search",
    label: "Search",
    href: "/search",
    icon: Search,
    scoped: true,
  },
  {
    id: "signals",
    label: "Signals",
    href: "/signals",
    icon: Radio,
    scoped: true,
  },
  {
    id: "opportunities",
    label: "Opportunities",
    href: "/opportunities",
    icon: Lightbulb,
    scoped: true,
  },
  {
    id: "ventures",
    label: "Ventures",
    href: "/ventures",
    icon: Rocket,
    scoped: true,
  },
  {
    id: "growth",
    label: "Leads and outreach",
    href: "/growth",
    icon: Users,
    scoped: true,
  },
  { id: "runs", label: "Runs", href: "/runs", icon: History, scoped: true },
  {
    id: "approvals",
    label: "Approvals",
    href: "/approvals",
    icon: ShieldCheck,
    scoped: true,
  },
  {
    id: "memory",
    label: "Knowledge review",
    href: "/memory",
    icon: BookCheck,
    scoped: true,
  },
  {
    id: "runtime",
    label: "Local runtime",
    href: "/#runtime",
    icon: Activity,
  },
  {
    id: "settings",
    label: "Settings",
    href: "/settings",
    icon: Settings,
    always: true,
  },
] as const satisfies readonly Page[];

export type WorkspacePageId = (typeof workspacePages)[number]["id"];

/** The page's address seen from `current`; `projectQuery` is empty or `?project=…`. */
export function pageHref(
  page: Page,
  projectQuery: string,
  current: WorkspacePageId | "onboarding",
) {
  // On the Overview the runtime section is reached without a new load.
  if (page.id === "runtime" && current === "overview") return "#runtime";
  return page.scoped ? `${page.href}${projectQuery}` : page.href;
}
