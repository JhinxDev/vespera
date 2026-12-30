import { Plus } from "lucide-react";
import type { KeyboardEvent } from "react";
import { jobStatusLabel, statusDotClass, type VideoGroup } from "../../jobGroups";
import { noun } from "../overview/words";
import type { DayContext } from "./DayVideos";
import { dayLabel, monthOf, WEEKDAYS } from "./days";

const SHOWN = 3;
/** A day of the month before or after, which only fills its week. */
const blank = (key: string) => <li key={key} aria-hidden="true" className="bg-[var(--bg-canvas)]" />;
const STEPS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

interface MonthGridProps {
  month: ReturnType<typeof monthOf>;
  videos: ReadonlyMap<string, VideoGroup[]>;
  context: DayContext;
  onOpenDay: (date: string) => void;
}

/** Seven columns of days. Tab or the arrow keys reach every day, and a day opens with all its videos. */
export function MonthGrid({ month, videos, context, onOpenDay }: MonthGridProps) {
  function move(event: KeyboardEvent<HTMLOListElement>) {
    const step = STEPS[event.key];
    const from = (event.target as HTMLElement).dataset.day;
    if (!step || !from) return;
    event.preventDefault();
    const next = month.dates[month.dates.indexOf(from) + step];
    if (next) event.currentTarget.querySelector<HTMLElement>(`[data-day="${next}"]`)?.focus();
  }

  return (
    <div className="vsp-card overflow-hidden">
      <div aria-hidden="true" className="grid grid-cols-7 border-b border-[var(--border-subtle)]">
        {WEEKDAYS.map(name => (
          <span key={name} className="px-2 py-1.5 text-xs font-semibold text-[var(--text-muted)]">
            {name}
          </span>
        ))}
      </div>
      <ol onKeyDown={move} className="grid grid-cols-7 gap-px bg-[var(--border-subtle)]">
        {Array.from({ length: month.leadingBlanks }, (_, i) => blank(`before-${i}`))}
        {month.dates.map(date => {
          const list = videos.get(date) ?? [];
          const isToday = date === context.today;
          const count = `${list.length} ${noun(list.length, "video")}`;
          return (
            <li key={date} className="group flex min-h-28 min-w-0 flex-col gap-0.5 bg-[var(--bg-surface)] p-1">
              <div className="flex items-center justify-between gap-1">
                <button
                  type="button"
                  data-day={date}
                  onClick={() => onOpenDay(date)}
                  aria-label={`${dayLabel(date)}, ${count}`}
                  aria-current={isToday ? "date" : undefined}
                  className={`vsp-icon-button text-[13px] font-semibold tabular-nums ${
                    isToday ? "bg-[var(--accent-primary)] !text-white" : "text-[var(--text-primary)]"
                  }`}
                >
                  {Number(date.slice(8))}
                </button>
                <button
                  type="button"
                  onClick={() => context.onAdd(date)}
                  aria-label={`New post on ${dayLabel(date)}`}
                  className="vsp-icon-button opacity-60 group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <Plus aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              </div>
              {list.slice(0, SHOWN).map(group => {
                const state = group.isPaused ? "paused" : jobStatusLabel(group.status);
                return (
                  <button
                    key={group.key}
                    type="button"
                    onClick={() => context.onOpen(group.issueJobs[0] ?? group.primaryJob)}
                    title={`${group.title} (${state})`}
                    className={`vsp-tap flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs hover:bg-[var(--bg-hover)] ${
                      group.isPaused || group.status === "cancelled"
                        ? "text-[var(--text-muted)]"
                        : "text-[var(--text-primary)]"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-2 w-2 shrink-0 rounded-full ${group.isPaused ? "bg-zinc-500" : statusDotClass(group.status)}`}
                    />
                    <span className="truncate">{group.title}</span>
                    <span className="sr-only">, {state}</span>
                  </button>
                );
              })}
              {list.length > SHOWN && (
                <button
                  type="button"
                  onClick={() => onOpenDay(date)}
                  className="vsp-tap rounded px-1 py-0.5 text-left text-xs font-semibold text-[var(--accent-text)] hover:bg-[var(--bg-hover)]"
                >
                  +{list.length - SHOWN} more
                </button>
              )}
            </li>
          );
        })}
        {Array.from({ length: (7 - ((month.leadingBlanks + month.dates.length) % 7)) % 7 }, (_, i) => blank(`after-${i}`))}
      </ol>
    </div>
  );
}
