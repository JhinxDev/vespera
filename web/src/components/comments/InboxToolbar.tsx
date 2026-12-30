import { CheckCheck, RefreshCw, Search } from "lucide-react";
import { useRef, type KeyboardEvent } from "react";
import { formatRelativeTime } from "../../format";
import type { StatusFilter } from "./inbox";

const FILTERS: Array<[StatusFilter, string]> = [
  ["needs_reply", "Needs reply"],
  ["unread", "Unread"],
  ["replied", "Replied"],
  ["handled", "Done"],
  ["all", "All"],
  ["dismissed", "Removed"],
];

interface Props {
  channels: Array<{ id: string; name: string; waiting: number }>;
  channelId: string;
  onChannel: (id: string) => void;
  filter: StatusFilter;
  counts: Record<StatusFilter, number>;
  onFilter: (filter: StatusFilter) => void;
  platforms: Array<{ id: string; name: string }>;
  platform: string;
  onPlatform: (id: string) => void;
  search: string;
  onSearch: (text: string) => void;
  lastSyncedAt?: string;
  syncError?: string;
  syncing: boolean;
  onSync: () => void;
  onMarkAllRead: () => void;
}

export function InboxToolbar(props: Props) {
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);

  function moveTab(event: KeyboardEvent, index: number) {
    const last = props.channels.length - 1;
    const next =
      event.key === "ArrowRight" ? (index + 1) % props.channels.length
      : event.key === "ArrowLeft" ? (index + last) % props.channels.length
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : null;
    if (next === null) return;
    event.preventDefault();
    props.onChannel(props.channels[next].id);
    tabs.current[next]?.focus();
  }

  return (
    <div className="space-y-3">
      <div role="tablist" aria-label="Channel" className="vsp-tablist border-b border-[var(--border-subtle)]">
        {props.channels.map((channel, index) => {
          const selected = channel.id === props.channelId;
          return (
            <button
              key={channel.id}
              ref={element => {
                tabs.current[index] = element;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className="vsp-tab vsp-tap"
              onClick={event => {
                props.onChannel(channel.id);
                event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
              }}
              onKeyDown={event => moveTab(event, index)}
            >
              {channel.name}
              {channel.waiting > 0 && (
                <span className="ml-1.5 text-xs tabular-nums text-[var(--text-warning)]">
                  {channel.waiting}
                  <span className="sr-only"> waiting</span>
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="group" aria-label="Show" className="flex flex-wrap gap-1">
          {FILTERS.filter(([id]) => id !== "dismissed" || props.counts.dismissed > 0 || props.filter === "dismissed").map(
            ([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={props.filter === id}
                onClick={() => props.onFilter(id)}
                className={`vsp-tap rounded-lg px-3 py-1.5 text-[13px] font-medium ${
                  props.filter === id
                    ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                {label} <span className="tabular-nums text-[var(--text-muted)]">{props.counts[id]}</span>
              </button>
            ),
          )}
        </div>

        {props.platforms.length > 1 && (
          <select
            aria-label="Platform"
            className="vsp-input vsp-field !w-auto"
            value={props.platform}
            onChange={event => props.onPlatform(event.target.value)}
          >
            <option value="all">All platforms</option>
            {props.platforms.map(platform => (
              <option key={platform.id} value={platform.id}>
                {platform.name}
              </option>
            ))}
          </select>
        )}

        <label className="relative block min-w-48 flex-1 sm:max-w-xs">
          <span className="sr-only">Search comments</span>
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" aria-hidden="true" />
          <input
            type="search"
            placeholder="Search comments"
            className="vsp-input vsp-field !pl-9"
            value={props.search}
            onChange={event => props.onSearch(event.target.value)}
          />
        </label>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="vsp-button" disabled={props.syncing} onClick={props.onSync}>
            <RefreshCw className={`h-4 w-4 ${props.syncing ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
            {props.syncing ? "Checking" : "Check for new comments"}
          </button>
          {props.counts.unread > 0 && (
            <button type="button" className="vsp-button" onClick={props.onMarkAllRead}>
              <CheckCheck className="h-4 w-4" aria-hidden="true" />
              Mark all as read
            </button>
          )}
          <span className="text-xs text-[var(--text-muted)]">
            Last checked {props.lastSyncedAt ? formatRelativeTime(props.lastSyncedAt).toLowerCase() : "never"}
          </span>
        </div>
      </div>

      {props.syncError && (
        <p role="alert" className="text-[13px] break-words text-[var(--text-warning)]">
          The last automatic check failed: {props.syncError}
        </p>
      )}
    </div>
  );
}
