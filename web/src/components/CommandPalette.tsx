import { Search, X } from "lucide-react";
import { useState } from "react";
import { formatDate } from "../format";
import { normalizeTitleKey, type VideoGroup } from "../jobGroups";
import { NAV_ITEMS, type NavView } from "../routing";
import type { ChannelConfig, PlatformDefinition, PublishJob } from "../types";
import { Dialog } from "./Dialog";
import { PlatformIcon } from "./PlatformIcon";

interface CommandPaletteProps {
  videos: VideoGroup[];
  channels: ChannelConfig[];
  platforms: PlatformDefinition[];
  onClose: () => void;
  onNavigate: (view: NavView, workspace?: string) => void;
  onIntent: (view: NavView) => void;
  onOpenPost: (job: PublishJob) => void;
}

const heading = "px-3 pb-1 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]";
const row = "vsp-tap flex min-h-8 w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] hover:bg-[var(--bg-hover)]";

/** Jumps to a page, a channel or a video. Opened with Ctrl+K or the search button. */
export function CommandPalette({ videos, channels, platforms, onClose, onNavigate, onIntent, onOpenPost }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const views = NAV_ITEMS.filter(item => !q || item.label.toLowerCase().includes(q) || item.section.toLowerCase().includes(q));
  const found = channels.filter(c => !q || c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q));
  const matches = videos
    .filter(g => g.activeJobs.some(j => j.status !== "cancelled"))
    .filter(g => {
      if (!q) return true;
      const accounts = g.activeJobs.map(j => `${j.platform} ${j.handle}`).join(" ");
      const text = `${g.title} ${g.episode} ${g.channelId} ${accounts}`.toLowerCase();
      return text.includes(q) || normalizeTitleKey(text).includes(q);
    })
    .slice(0, 6);
  const platformById = new Map(platforms.map(p => [p.id, p]));

  return (
    <Dialog label="Search workspace" placement="top" onClose={onClose}>
      <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-2">
        <Search className="h-4 w-4 text-[var(--text-muted)]" aria-hidden="true" />
        <input
          data-autofocus
          aria-label="Search pages, workspaces and videos"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Jump to page, workspace, or queue item..."
          className="min-h-9 flex-1 bg-transparent text-base text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none sm:text-sm"
        />
        <button type="button" onClick={onClose} aria-label="Close search" className="vsp-icon-button -mr-2">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 space-y-3 overflow-y-auto p-2">
        {views.length > 0 && (
          <div>
            <p className={heading}>Pages</p>
            <div className="grid grid-cols-2 gap-1">
              {views.map(item => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onClose();
                      onNavigate(item.id);
                    }}
                    onPointerEnter={() => onIntent(item.id)}
                    onFocus={() => onIntent(item.id)}
                    className={`${row} font-medium text-[var(--text-primary)]`}
                  >
                    <Icon className="h-3.5 w-3.5 text-[var(--accent-text)]" aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {found.length > 0 && (
          <div>
            <p className={heading}>Channels &amp; Workspaces</p>
            {found.map(ch => (
              <button
                key={ch.id}
                type="button"
                onClick={() => {
                  onClose();
                  onNavigate("channels", ch.id);
                }}
                className={`${row} justify-between`}
              >
                <span className="font-medium text-[var(--text-primary)]">{ch.name}</span>
                <span className="text-xs tabular-nums text-[var(--text-muted)]">
                  {ch.connections.filter(c => c.enabled).length} enabled
                </span>
              </button>
            ))}
          </div>
        )}

        <div>
          <p className={heading}>Videos</p>
          {matches.map(group => (
            <button
              key={group.key}
              type="button"
              onClick={() => {
                onClose();
                onOpenPost(group.primaryJob);
              }}
              className={`${row} justify-between`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="flex shrink-0 items-center gap-0.5">
                  {group.activeJobs.slice(0, 4).map(j => (
                    <PlatformIcon key={j.id} platformId={j.platform} platform={platformById.get(j.platform)} size="xs" />
                  ))}
                </span>
                <span className="truncate font-medium text-[var(--text-primary)]">{group.title}</span>
              </span>
              <span className="shrink-0 text-xs tabular-nums text-[var(--text-muted)]">
                {group.isPaused ? "Paused · " : ""}
                {formatDate(group.targetDate)}
              </span>
            </button>
          ))}
          {matches.length === 0 && <p className="px-3 py-4 text-center text-xs text-[var(--text-muted)]">No matching videos.</p>}
        </div>
      </div>
    </Dialog>
  );
}
