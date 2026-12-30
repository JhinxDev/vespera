import { Monitor, RotateCw, TriangleAlert } from "lucide-react";
import { memo, type MouseEvent } from "react";
import { diagnoseJobError, formatFriendlyError, mayBePublic } from "../../api";
import { formatCompact, formatPercent, formatRelativeTime } from "../../format";
import type { GroupPerformanceSummary, VideoGroup } from "../../jobGroups";
import type { PlatformDefinition, PublishJob } from "../../types";
import { clockLabel } from "../calendar/days";
import { noun } from "../overview/words";
import { StatusChip } from "../StatusChip";
import { Thumb } from "../Thumb";
import type { NotifyFn } from "../ToastStack";
import { NotOnPlatform } from "./NotOnPlatform";
import { PlatformStates } from "./PlatformStates";

/** What a row can do. Every one of these keeps its identity, so a row only renders when it changes. */
export interface RowActions {
  onToggle: (key: string) => void;
  onOpen: (job: PublishJob) => void;
  onRetry: (group: VideoGroup) => void;
  onFixLogin?: (job: PublishJob) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

interface QueueRowProps {
  group: VideoGroup;
  posts: PublishJob[];
  channelName: string;
  zone?: string;
  dateLabel: string;
  selected: boolean;
  busy: boolean;
  performance?: GroupPerformanceSummary;
  platformById: ReadonlyMap<string, PlatformDefinition>;
  missing: ReadonlySet<string>;
  actions: RowActions;
}

const stop = (event: MouseEvent) => event.stopPropagation();

export const QueueRow = memo(function QueueRow({
  group,
  posts,
  channelName,
  zone,
  dateLabel,
  selected,
  busy,
  performance: views,
  platformById,
  missing,
  actions,
}: QueueRowProps) {
  const issue = group.issueJobs[0];
  const opens = issue ?? group.primaryJob;
  const platformName = (id: string) => platformById.get(id)?.name ?? id;
  // Such a post may be public already. A new sign-in does not help there, a look at the platform does.
  const checkNeeded = issue !== undefined && mayBePublic(issue);
  const signInNeeded = !checkNeeded && (issue?.status === "needs_login" || issue?.status === "needs_human_action");
  const problem = issue ? (diagnoseJobError(issue)?.headline ?? formatFriendlyError(issue.lastError)) : "";
  const notFound = posts.find(job => job.status === "published" && missing.has(job.id));
  const canRetry = group.issueJobs.some(job => !mayBePublic(job));
  const cover = posts.find(job => job.coverPath) ?? group.primaryJob;
  const episode = group.episode && group.episode !== group.title ? group.episode : "";

  return (
    <li className="@container break-inside-avoid border-b border-[var(--border-subtle)] last:border-b-0">
      <div
        onClick={() => actions.onOpen(opens)}
        className={`vsp-transition flex cursor-pointer items-start gap-2 px-3 py-2.5 ${
          selected ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--bg-hover)]"
        }`}
      >
        <label onClick={stop} className="vsp-icon-button -ml-1.5 cursor-pointer">
          <input
            type="checkbox"
            aria-label={`Select ${group.title}`}
            checked={selected}
            onChange={() => actions.onToggle(group.key)}
            className="h-4 w-4 accent-[var(--accent-primary)]"
          />
        </label>
        <Thumb jobId={cover.id} hasImage={Boolean(cover.coverPath)} width={36} height={64} />

        <div className="flex min-w-0 flex-1 flex-col gap-1 @2xl:flex-row @2xl:items-center @2xl:gap-4">
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={event => {
                stop(event);
                actions.onOpen(opens);
              }}
              className="line-clamp-2 text-left text-sm font-semibold break-words text-[var(--text-primary)] pointer-coarse:min-h-11"
            >
              {group.title}
            </button>
            <p className="mt-0.5 text-xs tabular-nums text-[var(--text-muted)]">
              {[channelName, episode].filter(Boolean).join(" · ")}
              {/* The date takes its own line on a narrow row. */}
              <span className="hidden @md:inline">{" · "}</span>
              <span className="block whitespace-nowrap @md:inline">
                {dateLabel} {clockLabel(group.nextPublishAt ?? group.publishAt, zone)}
              </span>
              {group.isOverdue && <span className="ml-2 font-semibold text-[var(--text-warning)]">Overdue</span>}
              {group.nextRetryAt && <span className="ml-2">Tries again {formatRelativeTime(group.nextRetryAt).toLowerCase()}</span>}
            </p>
            {issue && (
              <p className="mt-1 flex items-start gap-1.5 text-xs text-[var(--text-danger)]">
                <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words">
                  {problem.toLowerCase().startsWith(platformName(issue.platform).toLowerCase())
                    ? problem
                    : `${platformName(issue.platform)}: ${problem || "did not go out"}`}
                </span>
              </p>
            )}
            {notFound && (
              <NotOnPlatform
                job={notFound}
                platformName={platformName(notFound.platform)}
                onNotify={actions.onNotify}
                onRefresh={actions.onRefresh}
              />
            )}
          </div>

          <div onClick={stop} className="flex cursor-default flex-wrap items-center gap-x-3 gap-y-1 @2xl:justify-end">
            <PlatformStates
              posts={posts}
              platformById={platformById}
              paused={group.pausedJobs}
              missing={missing}
              onOpen={actions.onOpen}
            />
            {views && (views.views > 0 || group.status === "published") && (
              // Views come first, so that the platform marks of all rows line up on the right.
              <span
                title={views.breakdown
                  .map(part => `${platformName(part.platform)}: ${part.views.toLocaleString("en-US")} ${noun(part.views, "view")}`)
                  .join(", ")}
                className="order-first basis-full text-xs tabular-nums text-[var(--text-secondary)] @2xl:basis-auto"
              >
                {formatCompact(views.views)} {noun(views.views, "view")}
                {views.retentionPct !== undefined && ` · ${formatPercent(views.retentionPct)} watched`}
              </span>
            )}
            {(group.isPaused || group.status !== "published") && (
              <StatusChip status={group.status} paused={group.isPaused} />
            )}
            {checkNeeded && (
              <button type="button" onClick={() => actions.onOpen(issue)} className="vsp-button">
                Check post
              </button>
            )}
            {signInNeeded && actions.onFixLogin && (
              <button type="button" disabled={busy} onClick={() => actions.onFixLogin?.(issue)} className="vsp-button">
                <Monitor aria-hidden="true" className="h-3.5 w-3.5" />
                Fix sign-in
              </button>
            )}
            {issue?.status === "failed" && actions.onFixLogin && (
              <button
                type="button"
                disabled={busy}
                onClick={() => actions.onFixLogin?.(issue)}
                aria-label={`Open ${platformName(issue.platform)} in the live browser`}
                title={`Open ${platformName(issue.platform)} in the live browser`}
                className="vsp-icon-button"
              >
                <Monitor aria-hidden="true" className="h-4 w-4" />
              </button>
            )}
            {issue?.status === "failed" && canRetry && (
              <button type="button" disabled={busy} onClick={() => actions.onRetry(group)} className="vsp-button">
                <RotateCw aria-hidden="true" className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
                Retry
              </button>
            )}
          </div>
        </div>
      </div>
    </li>
  );
});
