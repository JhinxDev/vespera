import { ChevronsLeft, ChevronsRight, Moon, Plus, Sun } from "lucide-react";
import { NavList } from "./NavList";
import type { NavBadges } from "./NavList";
import type { NavView } from "../routing";
import { VesperaLogo } from "./VesperaLogo";

interface SidebarProps {
  view: NavView;
  badges: NavBadges;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onNavigate: (view: NavView) => void;
  onIntent: (view: NavView) => void;
  onNewPost: () => void;
  onNewPostIntent: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  mode?: string;
  version?: string;
}

/** The left column from tablet width up. */
export function Sidebar({
  view,
  badges,
  collapsed,
  onToggleCollapsed,
  onNavigate,
  onIntent,
  onNewPost,
  onNewPostIntent,
  theme,
  onToggleTheme,
  mode,
  version,
}: SidebarProps) {
  return (
    <aside
      className={`vsp-transition sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] md:flex ${
        collapsed ? "w-[68px]" : "w-[228px]"
      }`}
    >
      <div className={`flex items-center justify-between gap-1 border-b border-[var(--border-subtle)] py-3 ${collapsed ? "px-1.5" : "px-3.5"}`}>
        <button type="button" onClick={() => onNavigate("overview")} title="Go to Overview" className="vsp-tap min-h-7 min-w-0 text-left">
          <VesperaLogo size={28} compact={collapsed} subtitle="Creator Studio" />
          <span className="sr-only">{collapsed ? "Vespera, go to Overview" : ", go to Overview"}</span>
        </button>
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          className="vsp-icon-button min-h-7 min-w-7 text-[var(--text-muted)]"
        >
          {collapsed ? <ChevronsRight className="h-4 w-4" aria-hidden="true" /> : <ChevronsLeft className="h-4 w-4" aria-hidden="true" />}
        </button>
      </div>

      <div className="p-2.5">
        <button
          type="button"
          onClick={onNewPost}
          onPointerEnter={onNewPostIntent}
          onFocus={onNewPostIntent}
          className="vsp-button-primary w-full hover:bg-[var(--accent-hover)]"
          title="Schedule Post"
        >
          <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className={collapsed ? "sr-only" : undefined}>New Post</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-1">
        <NavList view={view} badges={badges} collapsed={collapsed} onNavigate={onNavigate} onIntent={onIntent} />
      </div>

      <div className="space-y-1.5 border-t border-[var(--border-subtle)] p-2.5 text-xs">
        <button
          type="button"
          onClick={onToggleTheme}
          className={`vsp-button w-full font-medium ${collapsed ? "px-0" : "justify-between"}`}
        >
          <span className={collapsed ? "sr-only" : undefined}>
            <span className="sr-only">Theme: </span>
            {theme === "dark" ? "Obsidian" : "Light Surface"}
          </span>
          {theme === "dark" ? <Moon className="h-4 w-4 shrink-0" aria-hidden="true" /> : <Sun className="h-4 w-4 shrink-0" aria-hidden="true" />}
        </button>
        {!collapsed && (
          <div className="flex h-4 items-center justify-between px-1 text-xs text-[var(--text-muted)]">
            {version && (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  {mode === "docker" ? "Docker Node" : "Local Node"}
                </span>
                <span className="tabular-nums">v{version}</span>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
