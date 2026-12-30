import { Moon, Plus, Sun, X } from "lucide-react";
import type { NavView } from "../routing";
import type { ChannelConfig } from "../types";
import { AutoPostButton } from "./AutoPostButton";
import { Dialog } from "./Dialog";
import { NavList, type NavBadges } from "./NavList";
import { VesperaLogo } from "./VesperaLogo";
import { WorkspaceSelect } from "./WorkspaceSelect";

interface MobileMenuProps {
  view: NavView;
  badges: NavBadges;
  channels?: ChannelConfig[];
  workspace: string;
  autoPost?: boolean;
  autoPostBusy: boolean;
  theme: "dark" | "light";
  onClose: () => void;
  onNavigate: (view: NavView) => void;
  onIntent: (view: NavView) => void;
  onNewPost: () => void;
  onSelectWorkspace: (workspace: string) => void;
  onAutoPost: () => void;
  onToggleTheme: () => void;
}

/** Everything the sidebar and the top bar offer that a phone has no room for. */
export function MobileMenu({
  view,
  badges,
  channels,
  workspace,
  autoPost,
  autoPostBusy,
  theme,
  onClose,
  onNavigate,
  onIntent,
  onNewPost,
  onSelectWorkspace,
  onAutoPost,
  onToggleTheme,
}: MobileMenuProps) {
  return (
    <Dialog label="Menu" placement="left" onClose={onClose}>
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
        <VesperaLogo size={28} />
        <button type="button" onClick={onClose} aria-label="Close menu" className="vsp-icon-button -mr-2">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <button type="button" data-autofocus onClick={onNewPost} className="vsp-button-primary w-full">
          <Plus className="h-4 w-4" aria-hidden="true" />
          New Post
        </button>
        <div className="space-y-2">
          <WorkspaceSelect channels={channels} value={workspace} onChange={onSelectWorkspace} className="w-full" />
          <AutoPostButton enabled={autoPost} busy={autoPostBusy} onClick={onAutoPost} className="inline-flex !w-full" />
        </div>
        <NavList view={view} badges={badges} onNavigate={onNavigate} onIntent={onIntent} />
      </div>
      <div className="border-t border-[var(--border-subtle)] p-4">
        <button type="button" onClick={onToggleTheme} className="vsp-button w-full justify-between">
          <span>
            <span className="sr-only">Theme: </span>
            {theme === "dark" ? "Obsidian" : "Light Surface"}
          </span>
          {theme === "dark" ? <Moon className="h-4 w-4" aria-hidden="true" /> : <Sun className="h-4 w-4" aria-hidden="true" />}
        </button>
      </div>
    </Dialog>
  );
}
