import { Plus } from "lucide-react";
import { formatCompact, formatNumber } from "../../format";
import type { GroupPerformanceSummary, VideoGroup } from "../../jobGroups";
import type { ChannelConfig, PlatformDefinition, PublishJob } from "../../types";
import { VideoRow } from "../overview/VideoRow";
import { noun } from "../overview/words";
import { PlatformStates } from "../queue/PlatformStates";
import { StatusChip } from "../StatusChip";
import { clockLabel, dayLabel } from "./days";

/** What every place that lists videos of a day needs. */
export interface DayContext {
  today: string;
  channelById: ReadonlyMap<string, ChannelConfig>;
  platformById: ReadonlyMap<string, PlatformDefinition>;
  performance: ReadonlyMap<string, GroupPerformanceSummary | undefined>;
  withCancelled: boolean;
  onOpen: (job: PublishJob) => void;
  onAdd: (date: string) => void;
}

/** A published or waiting video needs no badge. Other states do. */
const ORDINARY = new Set(["queued", "scheduled", "published"]);

export function DayVideos({ videos, context }: { videos: VideoGroup[]; context: DayContext }) {
  return (
    <ul className="divide-y divide-[var(--border-subtle)]">
      {videos.map(group => {
        const channel = context.channelById.get(group.channelId);
        const views = context.performance.get(group.key);
        const showChip = group.isPaused || group.isOverdue || !ORDINARY.has(group.status);
        return (
          <VideoRow
            key={group.key}
            group={group}
            job={group.issueJobs[0] ?? group.primaryJob}
            onOpen={context.onOpen}
            muted={group.isPaused || group.status === "cancelled"}
            detail={
              <>
                {channel?.name ?? group.channelId} · {clockLabel(group.publishAt, channel?.timezone)}
                {views && ` · ${formatCompact(views.views)} ${noun(views.views, "view")}`}
                {group.isOverdue && <span className="ml-2 font-semibold text-[var(--text-warning)]">Overdue</span>}
              </>
            }
          >
            <PlatformStates
              posts={context.withCancelled ? group.jobs : group.activeJobs}
              platformById={context.platformById}
              paused={group.pausedJobs}
              onOpen={context.onOpen}
            />
            {showChip && <StatusChip status={group.status} paused={group.isPaused} />}
          </VideoRow>
        );
      })}
    </ul>
  );
}

/** One day with its videos, as a block of the week view and of the month on a phone. */
export function DayBlock({ date, videos, context }: { date: string; videos: VideoGroup[]; context: DayContext }) {
  const isToday = date === context.today;
  const counted = videos.map(group => context.performance.get(group.key)).filter(Boolean);
  const views = counted.reduce((sum, item) => sum + (item?.views ?? 0), 0);
  return (
    <section
      aria-label={dayLabel(date)}
      className={`vsp-card mb-3 break-inside-avoid overflow-hidden ${isToday ? "!border-[var(--accent-primary)]" : ""}`}
    >
      <div
        className={`flex items-center gap-2 px-3 py-1.5 ${videos.length > 0 ? "border-b border-[var(--border-subtle)]" : ""}`}
      >
        <h3 className="text-sm font-semibold text-[var(--text-primary)]">
          {dayLabel(date)}
          {isToday && <span className="ml-2 text-[var(--accent-text)]">Today</span>}
        </h3>
        <p className="min-w-0 text-xs tabular-nums text-[var(--text-muted)]">
          {videos.length === 0 ? "Nothing planned" : `${videos.length} ${noun(videos.length, "video")}`}
          {counted.length > 0 && ` · ${formatNumber(views)} ${noun(views, "view")}`}
        </p>
        <button
          type="button"
          onClick={() => context.onAdd(date)}
          aria-label={`New post on ${dayLabel(date)}`}
          title="New post on this day"
          className="vsp-icon-button ml-auto"
        >
          <Plus aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
      {videos.length > 0 && <DayVideos videos={videos} context={context} />}
    </section>
  );
}
