import { AlertTriangle, RefreshCw } from "lucide-react";
import { formatDate, formatDateTime, formatNumber, formatRelativeTime, formatTime12h } from "../../format";
import type { AccountCheck, PlatformDefinition, VideoIntelligenceReport } from "../../types";
import { PlatformIcon } from "../PlatformIcon";
import { plainDates, signed } from "./report";

interface Props {
  report: VideoIntelligenceReport;
  channelId: string;
  checks: AccountCheck[];
  platforms: PlatformDefinition[];
  syncing: string | null;
  onSync: (channelId: string) => void;
  onSelectChannel: (channelId: string) => void;
}

export function ChannelAccounts({ report, channelId, checks, platforms, syncing, onSync, onSelectChannel }: Props) {
  const groups = report.channelBreakdown.filter(g => channelId === "all" || g.channelId === channelId);
  const platformName = (id: string) => platforms.find(p => p.id === id)?.name ?? id;

  return (
    <section aria-labelledby="by-account" className="vsp-card min-w-0 space-y-3 p-4 sm:p-5">
      <h2 id="by-account" className="text-base font-semibold text-[var(--text-primary)]">
        Each account
      </h2>
      <div className={`grid items-start gap-x-8 gap-y-6 ${groups.length > 1 ? "lg:grid-cols-2 xl:grid-cols-3" : ""}`}>
      {groups.map(group => {
        const delta = report.timeSeries?.channelDeltas[group.channelId];
        const problems = group.attentionEpisodes ?? group.failedJobs;
        return (
          <div key={group.channelId} className="max-w-2xl min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold break-words text-[var(--text-primary)]">{group.channelName}</h3>
                <p className="text-xs tabular-nums text-[var(--text-muted)]">
                  {delta ? `${signed(delta.viewsGained)} views, ` : ""}
                  {formatNumber(group.queuedEpisodes)} waiting.{" "}
                  <span className="whitespace-nowrap">
                    {group.nextPublishAt
                      ? `Next post ${formatDateTime(group.nextPublishAt, group.timezone)}.`
                      : `Daily time ${formatTime12h(group.defaultPostTime)}.`}
                  </span>
                  {problems > 0 && <span className="text-[var(--text-danger)]"> {problems} need attention.</span>}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {channelId === "all" && (
                  <button type="button" className="vsp-button" onClick={() => onSelectChannel(group.channelId)}>
                    Only this channel
                  </button>
                )}
                <button type="button" className="vsp-button" disabled={Boolean(syncing)} onClick={() => onSync(group.channelId)}>
                  <RefreshCw className={`h-4 w-4 ${syncing === group.channelId ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
                  Sync now
                </button>
              </div>
            </div>

            <table className="w-full text-left text-[13px] tabular-nums">
              <thead>
                <tr className="text-xs text-[var(--text-muted)]">
                  <th scope="col" className="py-1.5 pr-2 font-medium">Account</th>
                  <th scope="col" className="px-2 py-1.5 text-right font-medium">Views</th>
                  <th scope="col" className="px-2 py-1.5 text-right font-medium">Followers</th>
                  <th scope="col" className="py-1.5 pl-2 text-right font-medium">Likes</th>
                </tr>
              </thead>
              {group.platforms.map(account => (
                <tbody key={account.platform} className="border-t border-[var(--border-subtle)]">
                  <tr>
                    <th scope="row" className="pt-2 pr-2 font-semibold text-[var(--text-primary)]">
                      <span className="flex items-center gap-2">
                        <PlatformIcon platformId={account.platform} platform={platforms.find(p => p.id === account.platform)} size="xs" />
                        {platformName(account.platform)}
                      </span>
                    </th>
                    <td className="px-2 pt-2 text-right font-semibold">{formatNumber(account.views)}</td>
                    <td className="px-2 pt-2 text-right">{formatNumber(account.followers)}</td>
                    <td className="pt-2 pl-2 text-right">{formatNumber(account.likes)}</td>
                  </tr>
                  {/* A row of its own, so a long name or message does not squeeze into the first column. */}
                  <tr>
                    <td colSpan={4} className="pb-2 pl-7 text-xs text-[var(--text-muted)]">
                      <span className="flex flex-wrap gap-x-3">
                        {account.handle && <span className="break-all">{account.handle}</span>}
                        <span>
                          {!account.enabled && "Switched off. "}
                          {account.lastCapturedAt ? `Synced ${formatRelativeTime(account.lastCapturedAt).toLowerCase()}` : "Never synced"}
                        </span>
                      </span>
                      {!account.syncOk && account.note && (
                        <span className="block text-[var(--text-warning)]">Sync failed: {plainDates(account.note)}</span>
                      )}
                    </td>
                  </tr>
                </tbody>
              ))}
            </table>

            {checks
              .filter(check => check.channelId === group.channelId && (check.note || check.missing.length > 0))
              .map(check => (
                <div key={check.platform} className="flex items-start gap-2 text-[13px]">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-warning)]" aria-hidden="true" />
                  <div className="min-w-0">
                    {check.note && <p className="text-[var(--text-warning)]">{plainDates(check.note)}</p>}
                    {check.missing.length > 0 && (
                      <details className="vsp-details">
                        <summary className="vsp-tap text-[var(--text-warning)]">
                          {check.missing.length === 1 ? "1 post is" : `${check.missing.length} posts are`} marked as published, but{" "}
                          {platformName(check.platform)} does not list {check.missing.length === 1 ? "it" : "them"}
                        </summary>
                        <ul className="mt-1 max-h-60 space-y-1 overflow-y-auto">
                          {check.missing.map(post => (
                            <li key={post.jobId} className="break-words text-[var(--text-secondary)]">
                              {post.title} <span className="text-[var(--text-muted)]">({formatDate(post.publishAt)})</span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                    <p className="text-xs text-[var(--text-muted)]">
                      Checked on {platformName(check.platform)} {formatRelativeTime(check.checkedAt).toLowerCase()}
                    </p>
                  </div>
                </div>
              ))}
          </div>
        );
      })}
      </div>
    </section>
  );
}
