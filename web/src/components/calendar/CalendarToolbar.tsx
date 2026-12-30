import { ChevronLeft, ChevronRight } from "lucide-react";
import type { PlatformDefinition } from "../../types";

export type CalendarMode = "week" | "month";

interface CalendarToolbarProps {
  mode: CalendarMode;
  /** The week or month that is shown. */
  label: string;
  isCurrent: boolean;
  onMode: (mode: CalendarMode) => void;
  onStep: (step: -1 | 1) => void;
  onToday: () => void;
  platform: string;
  platforms: PlatformDefinition[];
  onPlatform: (platform: string) => void;
  cancelledCount: number;
  withCancelled: boolean;
  onCancelled: () => void;
}

const choice = (pressed: boolean) =>
  `vsp-transition vsp-tap rounded-lg px-3 py-1.5 text-[13px] font-medium ${
    pressed
      ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
  }`;

export function CalendarToolbar(props: CalendarToolbarProps) {
  const period = props.mode === "week" ? "week" : "month";
  return (
    <div className="vsp-card flex flex-wrap items-center gap-2 p-2">
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => props.onStep(-1)} aria-label={`Previous ${period}`} className="vsp-icon-button">
          <ChevronLeft aria-hidden="true" className="h-4 w-4" />
        </button>
        <h2 aria-live="polite" className="min-w-44 text-center text-sm font-semibold tabular-nums text-[var(--text-primary)]">
          {props.label}
        </h2>
        <button type="button" onClick={() => props.onStep(1)} aria-label={`Next ${period}`} className="vsp-icon-button">
          <ChevronRight aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
      <button type="button" disabled={props.isCurrent} onClick={props.onToday} className="vsp-button">
        Today
      </button>
      <div role="group" aria-label="View" className="flex gap-1">
        <button type="button" aria-pressed={props.mode === "week"} onClick={() => props.onMode("week")} className={choice(props.mode === "week")}>
          Week
        </button>
        <button type="button" aria-pressed={props.mode === "month"} onClick={() => props.onMode("month")} className={choice(props.mode === "month")}>
          Month
        </button>
      </div>
      <div className="flex w-full flex-wrap items-center justify-between gap-2 sm:ml-auto sm:w-auto">
        {props.cancelledCount > 0 && (
          <button type="button" aria-pressed={props.withCancelled} onClick={props.onCancelled} className={choice(props.withCancelled)}>
            Show cancelled ({props.cancelledCount})
          </button>
        )}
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
      </div>
    </div>
  );
}
