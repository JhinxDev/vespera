import { Check, Menu, RefreshCw, Search } from "lucide-react";
import type { ReactNode } from "react";
import type { ChannelConfig } from "../types";
import { AutoPostButton } from "./AutoPostButton";
import { WorkspaceSelect } from "./WorkspaceSelect";

interface TopBarProps {
  title: string;
  /** How many channels and posts there are. Null while loading. */
  counts: { channels: string; posts: string } | null;
  updatedAt: string | null;
  channels?: ChannelConfig[];
  workspace: string;
  autoPost?: boolean;
  autoPostBusy: boolean;
  refreshing: boolean;
  justSynced: boolean;
  /** The notification button, once there is data. */
  alerts: ReactNode;
  onOpenMenu: () => void;
  onOpenSearch: () => void;
  onSelectWorkspace: (workspace: string) => void;
  onAutoPost: () => void;
  onRefresh: () => void;
}

/**
 * One row on a phone and from 1024px up. On a tablet the title has a row of its own, always, so the header
 * does not change its height when the numbers arrive.
 */
export function TopBar({
  title,
  counts,
  updatedAt,
  channels,
  workspace,
  autoPost,
  autoPostBusy,
  refreshing,
  justSynced,
  alerts,
  onOpenMenu,
  onOpenSearch,
  onSelectWorkspace,
  onAutoPost,
  onRefresh,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/95 px-3 py-2 backdrop-blur-md md:flex-wrap md:gap-3 md:px-5 lg:flex-nowrap">
      <button type="button" onClick={onOpenMenu} aria-label="Open navigation" className="vsp-icon-button -ml-1 md:hidden">
        <Menu className="h-4 w-4" aria-hidden="true" />
      </button>
      {/* A phone has room for the posts only, and a second line if the numbers get long. */}
      <div className="mr-auto min-w-0 md:basis-full lg:basis-auto xl:shrink-0">
        <h1 className="truncate text-lg font-semibold tracking-tight text-[var(--text-primary)]">{title}</h1>
        <p className="line-clamp-2 text-xs tabular-nums text-[var(--text-muted)] md:line-clamp-1">
          {counts && (
            <>
              <span className="hidden md:inline">{counts.channels} · </span>
              {counts.posts}
            </>
          )}
          {!counts && "Loading workspace..."}
          {updatedAt && <span className="hidden xl:inline"> · Updated {updatedAt}</span>}
        </p>
      </div>

      <button
        type="button"
        onClick={onOpenSearch}
        className="vsp-tap hidden h-9 w-full min-w-24 max-w-md shrink items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 text-[13px] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-secondary)] xl:flex"
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="truncate min-[1400px]:hidden">Search...</span>
          <span className="hidden truncate min-[1400px]:inline">Search pages, channels, jobs...</span>
        </span>
        <kbd className="shrink-0 whitespace-nowrap rounded border font-sans border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs font-medium">
          Ctrl K
        </kbd>
      </button>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onOpenSearch}
          aria-label="Search workspace"
          className="vsp-icon-button min-h-9 min-w-9 border border-[var(--border-subtle)] bg-[var(--bg-elevated)] xl:hidden"
        >
          <Search className="h-4 w-4" aria-hidden="true" />
        </button>
        <WorkspaceSelect channels={channels} value={workspace} onChange={onSelectWorkspace} className="hidden w-44 md:block" />
        <AutoPostButton enabled={autoPost} busy={autoPostBusy} onClick={onAutoPost} className="hidden md:inline-flex" />
        {alerts ?? <span aria-hidden="true" className="h-9 w-9" />}
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label="Refresh workspace"
          title={refreshing ? "Refreshing..." : "Refresh"}
          className={`vsp-icon-button min-h-9 min-w-9 border bg-[var(--bg-elevated)] ${
            justSynced ? "border-emerald-500/40 text-[var(--text-success)]" : "border-[var(--border-subtle)]"
          }`}
        >
          {justSynced && !refreshing ? (
            <Check className="h-4 w-4" aria-hidden="true" />
          ) : (
            <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin text-[var(--accent-text)]" : ""}`} aria-hidden="true" />
          )}
        </button>
        <span role="status" className="sr-only">
          {refreshing ? "Refreshing" : justSynced ? "Refreshed" : ""}
        </span>
      </div>
    </header>
  );
}
