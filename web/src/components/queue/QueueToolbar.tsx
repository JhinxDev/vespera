import { RotateCw, Search } from "lucide-react";
import type { ReactNode } from "react";
import type { PlatformDefinition } from "../../types";
import { QUEUE_FILTERS, type QueueStatusFilter } from "./rows";

interface QueueToolbarProps {
  filter: QueueStatusFilter;
  counts: Record<QueueStatusFilter, number>;
  search: string;
  platform: string;
  platforms: PlatformDefinition[];
  /** Failed posts in the list, and what retries them. */
  failedCount: number;
  busy: boolean;
  onFilter: (filter: QueueStatusFilter) => void;
  onSearch: (search: string) => void;
  onPlatform: (platform: string) => void;
  onRetryFailed: () => void;
  children?: ReactNode;
}

export function QueueToolbar(props: QueueToolbarProps) {
  const tabs = QUEUE_FILTERS.filter(tab => "always" in tab || props.counts[tab.id] > 0 || props.filter === tab.id);
  return (
    <div className="vsp-card space-y-2 p-2">
      <div role="group" aria-label="Show" className="vsp-tablist !flex-wrap">
        {tabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            aria-pressed={props.filter === tab.id}
            onClick={() => props.onFilter(tab.id)}
            className={`vsp-transition vsp-tap flex-none rounded-lg px-3 py-1.5 text-[13px] font-medium whitespace-nowrap ${
              props.filter === tab.id
                ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            {tab.label}{" "}
            <span
              className={`tabular-nums ${
                (tab.id === "failed" || tab.id === "attention") && props.counts[tab.id] > 0
                  ? "text-[var(--text-danger)]"
                  : "text-[var(--text-muted)]"
              }`}
            >
              {props.counts[tab.id]}
            </span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-40 flex-1 sm:max-w-xs">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
          />
          <input
            type="search"
            value={props.search}
            onChange={event => props.onSearch(event.target.value)}
            placeholder="Search videos"
            aria-label="Search videos"
            className="vsp-input vsp-field !pl-8"
          />
        </div>
        <select
          aria-label="Platform"
          value={props.platform}
          onChange={event => props.onPlatform(event.target.value)}
          className="vsp-input vsp-field !w-auto"
        >
          <option value="all">All platforms</option>
          {props.platforms.map(platform => (
            <option key={platform.id} value={platform.id}>
              {platform.name}
            </option>
          ))}
        </select>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {props.failedCount > 0 && (
            <button type="button" disabled={props.busy} onClick={props.onRetryFailed} className="vsp-button">
              <RotateCw aria-hidden="true" className="h-3.5 w-3.5" />
              Retry failed ({props.failedCount})
            </button>
          )}
        </div>
        {props.children}
      </div>
    </div>
  );
}
