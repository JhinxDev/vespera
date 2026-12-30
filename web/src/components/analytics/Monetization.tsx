import { ExternalLink } from "lucide-react";
import { formatCompact, formatNumber, formatRelativeTime } from "../../format";
import type { YouTubeMonetizationProgress } from "../../types";
import { forecast, uploadsText } from "./report";

function Meter({ name, value, goal, share, note }: { name: string; value: string; goal: string; share: number; note?: string }) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <dt className="text-[var(--text-secondary)]">{name}</dt>
        <dd className="shrink-0 tabular-nums">
          <strong className="text-[var(--text-primary)]">{value}</strong> <span className="text-[var(--text-muted)]">of {goal}</span>
        </dd>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-elevated)]" aria-hidden="true">
        <div className="h-full rounded-r bg-[var(--accent-primary)]" style={{ width: `${Math.min(100, share)}%` }} />
      </div>
      {note && <dd className="text-xs text-[var(--text-muted)]">{note}</dd>}
    </div>
  );
}

export function Monetization({ channels }: { channels: YouTubeMonetizationProgress[] }) {
  return (
    <section aria-labelledby="money" className="vsp-card min-w-0 space-y-4 p-4 sm:p-5">
      <div>
        <h2 id="money" className="text-base font-semibold text-[var(--text-primary)]">
          YouTube Partner Program
        </h2>
        <p className="text-[13px] text-[var(--text-muted)]">
          Ad money needs 1,000 subscribers and either 10M Shorts views in 90 days or 4,000 watch hours in a year. The first step
          is 500 subscribers with 3M or 3,000.
        </p>
      </div>
      <ul className={`grid gap-x-8 gap-y-5 ${channels.length > 1 ? "md:grid-cols-2 xl:grid-cols-3" : ""}`}>
        {channels.map(channel => (
          <li key={channel.channelId} className="min-w-0 space-y-3">
            <div>
              <h3 className="text-sm font-semibold break-words text-[var(--text-primary)]">{channel.channelName}</h3>
              <p className="text-xs text-[var(--text-muted)]">
                {channel.tier2Eligible ? "Ready for ad money. " : channel.tier1Eligible ? "Ready for the first step. " : ""}
                {channel.dataSource === "youtube_studio_earn" ? "From YouTube Studio" : "Estimated"}
                {channel.lastSyncedAt ? `, synced ${formatRelativeTime(channel.lastSyncedAt).toLowerCase()}` : ""}
              </p>
            </div>
            <dl className="space-y-3">
              <Meter
                name="Subscribers"
                value={formatNumber(channel.subscribers)}
                goal="1,000"
                share={channel.tier2SubPct}
                note={forecast(channel.estDaysTo1000Subs, channel.subsPerDay, channel.estDaysTo1000SubsReason)}
              />
              <Meter
                name="Shorts views, 90 days"
                value={formatCompact(channel.shortsViews90d)}
                goal="10M"
                share={channel.tier2ShortsViewsPct}
                note={forecast(channel.estDaysTo10MShorts, channel.viewsPerDay, channel.estDaysTo10MShortsReason)}
              />
              {channel.watchHours365d !== undefined && (
                <Meter
                  name="Watch hours, one year"
                  value={formatNumber(channel.watchHours365d)}
                  goal="4,000"
                  share={channel.tier2WatchHoursPct}
                />
              )}
            </dl>
            <p className="text-xs tabular-nums text-[var(--text-muted)]">
              In 90 days: {uploadsText(channel.uploads90d, channel.tier1UploadsTarget)}.
              {channel.twoStepEnabled === false && " Turn on 2-Step Verification in your Google account."}
              {channel.noActiveStrikes === false && " There is an active strike on the channel."}
            </p>
            {channel.countryNotSet && (
              <a href="https://studio.youtube.com/" target="_blank" rel="noreferrer" className="vsp-button">
                Set your country in YouTube Studio
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
              </a>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
