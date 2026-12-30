import { CalendarDays, CirclePause, Layers, Plus } from "lucide-react";
import { formatRelativeDateLabel } from "../../format";
import type { ChannelConfig, PlatformDefinition, PublishJob } from "../../types";
import { clockLabel } from "../calendar/days";
import { EmptyState } from "../EmptyState";
import { PlatformStates } from "../queue/PlatformStates";
import { StatusChip } from "../StatusChip";
import type { groupByDay } from "./planning";
import { VideoRow } from "./VideoRow";

/** A waiting post needs no badge. These states do. */
const ORDINARY = new Set(["queued", "scheduled"]);

interface NextUpProps {
  days: ReturnType<typeof groupByDay>;
  /** How many videos wait in total, when more wait than are listed. */
  more: number;
  today: string;
  channelById: ReadonlyMap<string, ChannelConfig>;
  platformById: ReadonlyMap<string, PlatformDefinition>;
  autoPostOff: boolean;
  onOpen: (job: PublishJob) => void;
  onOpenQueue: () => void;
  onOpenCalendar: () => void;
  onNewPost: () => void;
}

export function NextUp({
  days,
  more,
  today,
  channelById,
  platformById,
  autoPostOff,
  onOpen,
  onOpenQueue,
  onOpenCalendar,
  onNewPost,
}: NextUpProps) {
  return (
    <section aria-labelledby="next-up" className="vsp-card overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <h2 id="next-up" className="text-sm font-semibold text-[var(--text-primary)]">
          Next up
        </h2>
        <button type="button" onClick={onOpenQueue} className="vsp-button ml-auto">
          <Layers aria-hidden="true" className="h-3.5 w-3.5" />
          Queue
        </button>
        <button type="button" onClick={onOpenCalendar} className="vsp-button">
          <CalendarDays aria-hidden="true" className="h-3.5 w-3.5" />
          Calendar
        </button>
      </div>
      {autoPostOff && days.length > 0 && (
        <p className="flex items-center gap-2 border-t border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-warning)]">
          <CirclePause aria-hidden="true" className="h-4 w-4 shrink-0" />
          Auto-Post is paused, so Vespera publishes nothing by itself.
        </p>
      )}
      {days.length === 0 ? (
        <EmptyState
          title="Nothing is planned"
          className="border-t border-[var(--border-subtle)]"
          action={
            <button type="button" onClick={onNewPost} className="vsp-button-primary">
              <Plus aria-hidden="true" className="h-3.5 w-3.5" />
              New post
            </button>
          }
        />
      ) : (
        days.map(({ day, videos }) => (
          <div key={day} className="border-t border-[var(--border-subtle)]">
            <h3
              className={`bg-[var(--bg-elevated)] px-3 py-1 text-xs font-semibold ${
                day === "late" ? "text-[var(--text-warning)]" : "text-[var(--text-secondary)]"
              }`}
            >
              {day === "late" ? "Late" : formatRelativeDateLabel(day, today)}
            </h3>
            <ul className="divide-y divide-[var(--border-subtle)]">
              {videos.map(({ group, job, late }) => {
                const channel = channelById.get(group.channelId);
                return (
                  <VideoRow
                    key={group.key}
                    group={group}
                    job={group.issueJobs[0] ?? job}
                    onOpen={onOpen}
                    detail={`${channel?.name ?? group.channelId} · ${late ? `${formatRelativeDateLabel(job.targetDate, today)} ` : ""}${clockLabel(job.publishAt, channel?.timezone)}`}
                  >
                    <PlatformStates posts={group.activeJobs} platformById={platformById} paused={group.pausedJobs} onOpen={onOpen} />
                    {!ORDINARY.has(group.status) && <StatusChip status={group.status} />}
                  </VideoRow>
                );
              })}
            </ul>
          </div>
        ))
      )}
      {more > 0 && (
        <div className="border-t border-[var(--border-subtle)] px-3 py-2 text-center">
          <button
            type="button"
            onClick={onOpenQueue}
            className="vsp-tap px-3 text-[13px] font-medium text-[var(--accent-text)] underline-offset-2 hover:underline"
          >
            {more} more in the queue
          </button>
        </div>
      )}
    </section>
  );
}
