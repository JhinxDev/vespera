import { formatCompact, formatNumber, formatPercent, formatRelativeDateLabel, MISSING } from "../../format";
import type { GroupPerformanceSummary } from "../../jobGroups";
import type { ChannelConfig, PlatformDefinition, PublishJob } from "../../types";
import { wallTimeOf } from "../../zonedTime";
import { PlatformStates } from "../queue/PlatformStates";
import type { listLatest } from "./planning";
import { VideoRow } from "./VideoRow";
import { noun } from "./words";

interface LatestPostsProps {
  videos: ReturnType<typeof listLatest>;
  performance: ReadonlyMap<string, GroupPerformanceSummary | undefined>;
  today: string;
  channelById: ReadonlyMap<string, ChannelConfig>;
  platformById: ReadonlyMap<string, PlatformDefinition>;
  missing: ReadonlySet<string>;
  onOpen: (job: PublishJob) => void;
  onOpenAnalytics: () => void;
}

function Numbers({ views }: { views?: GroupPerformanceSummary }) {
  if (!views) {
    return (
      <span className="text-xs text-[var(--text-muted)]">
        <span aria-hidden="true">{MISSING} </span>No numbers from the platform yet
      </span>
    );
  }
  return (
    <span className="text-xs tabular-nums text-[var(--text-secondary)]">
      <strong className="font-semibold text-[var(--text-primary)]">{formatCompact(views.views)}</strong> {noun(views.views, "view")}
      {` · ${formatNumber(views.likes)} ${noun(views.likes, "like")}`}
      {views.retentionPct !== undefined && ` · ${formatPercent(views.retentionPct)} watched`}
    </span>
  );
}

export function LatestPosts({
  videos,
  performance,
  today,
  channelById,
  platformById,
  missing,
  onOpen,
  onOpenAnalytics,
}: LatestPostsProps) {
  return (
    <section aria-labelledby="latest-posts" className="vsp-card overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <h2 id="latest-posts" className="text-sm font-semibold text-[var(--text-primary)]">
          Latest posts
        </h2>
        <button type="button" onClick={onOpenAnalytics} className="vsp-button">
          Analytics
        </button>
      </div>
      {videos.length === 0 ? (
        <p className="border-t border-[var(--border-subtle)] px-3 py-6 text-center text-[13px] text-[var(--text-secondary)]">
          Nothing has been published yet.
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
          {videos.map(({ group, job }) => {
            const channel = channelById.get(group.channelId);
            return (
              <VideoRow
                key={group.key}
                group={group}
                job={job}
                onOpen={onOpen}
                detail={`${channel?.name ?? group.channelId} · ${formatRelativeDateLabel(wallTimeOf(job.publishAt, channel?.timezone).date, today)}`}
              >
                <div className="flex flex-col items-start gap-y-1 @xl:flex-row @xl:items-center @xl:gap-x-3">
                  <Numbers views={performance.get(group.key)} />
                  <PlatformStates
                    posts={group.activeJobs}
                    platformById={platformById}
                    paused={group.pausedJobs}
                    missing={missing}
                    onOpen={onOpen}
                  />
                </div>
              </VideoRow>
            );
          })}
        </ul>
      )}
    </section>
  );
}
