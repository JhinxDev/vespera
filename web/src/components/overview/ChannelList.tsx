import { MessageSquare, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { formatCompact, formatNumber, formatRelativeDateLabel, MISSING } from "../../format";
import type { ActiveAccounts } from "../../jobGroups";
import type { BootstrapPayload, ChannelConfig, PlatformDefinition, YouTubeMonetizationProgress } from "../../types";
import { clockLabel, shortDate } from "../calendar/days";
import { PlatformIcon } from "../PlatformIcon";
import { channelRunway } from "./planning";

const SIGN_IN_STATE = {
  signed_in: "signed in",
  wrong_account: "signed in to another account",
  logged_out: "sign in needed",
  challenge: "sign in needed",
  unconnected: "not connected",
  unknown: "not connected",
} as const;

interface ChannelListProps {
  data: BootstrapPayload;
  channels: ChannelConfig[];
  active: ActiveAccounts;
  today: string;
  platformById: ReadonlyMap<string, PlatformDefinition>;
  onSelectChannel: (channelId: string) => void;
  onOpenConnections: () => void;
  onOpenComments: (channelId: string) => void;
  onOpenMonetization: (channelId: string) => void;
  onNewChannel: () => void;
}

export function ChannelList(props: ChannelListProps) {
  return (
    <section aria-labelledby="channels-heading" className="vsp-card overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <h2 id="channels-heading" className="text-sm font-semibold text-[var(--text-primary)]">
          Channels
        </h2>
        <button type="button" onClick={props.onNewChannel} className="vsp-button">
          <Plus aria-hidden="true" className="h-3.5 w-3.5" />
          New channel
        </button>
      </div>
      <ul className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
        {props.channels.map(channel => (
          <Channel key={channel.id} channel={channel} {...props} />
        ))}
      </ul>
    </section>
  );
}

function Fact({ name, value }: { name: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-[var(--text-muted)]">{name}</dt>
      <dd className="text-[13px] tabular-nums text-[var(--text-primary)]">{value}</dd>
    </div>
  );
}

/** A number the platforms have not given shows a dash and the reason. */
const missingNumber = (why: string) => (
  <span className="text-[var(--text-muted)]">
    {MISSING} <span className="text-xs">{why}</span>
  </span>
);

function Channel({ channel, data, active, today, platformById, ...actions }: ChannelListProps & { channel: ChannelConfig }) {
  const connections = channel.connections.filter(connection => connection.enabled);
  const runway = channelRunway(data.jobs, channel, active, today);
  const intelligence = data.analytics.intelligence;
  const group = intelligence.channelBreakdown.find(item => item.channelId === channel.id);
  const synced = group?.platforms.some(platform => platform.lastCapturedAt) ?? false;
  const followers = group?.platforms.some(platform => platform.followers !== undefined) ? group.totalFollowers : undefined;
  const viewsInWeek = intelligence.timeSeries?.channelDeltas[channel.id]?.viewsGained;
  const unread = (data.comments?.items ?? []).filter(item => item.channelId === channel.id && !item.isRead).length;
  const monetization = intelligence.monetization?.find(item => item.channelId === channel.id);
  const next = runway.next;

  return (
    <li className="space-y-2 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <button
          type="button"
          onClick={() => actions.onSelectChannel(channel.id)}
          className="vsp-tap text-left text-sm font-semibold text-[var(--text-primary)] underline-offset-2 hover:underline"
        >
          {channel.name}
        </button>
        {unread > 0 && (
          <button
            type="button"
            onClick={() => actions.onOpenComments(channel.id)}
            className="vsp-tap inline-flex items-center gap-1 text-xs font-medium text-[var(--text-info)] underline-offset-2 hover:underline"
          >
            <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />
            {unread === 1 ? "1 unread comment" : `${unread} unread comments`}
          </button>
        )}
      </div>

      {connections.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">No account is switched on.</p>
      ) : (
        <ul className="flex flex-wrap gap-x-3 gap-y-1">
          {connections.map(connection => {
            const platform = platformById.get(connection.platform);
            const ok = connection.sessionStatus === "signed_in";
            const name = platform?.name ?? connection.platform;
            return (
              <li key={connection.id}>
                <button
                  type="button"
                  onClick={actions.onOpenConnections}
                  title={`${name} ${connection.handle}: ${SIGN_IN_STATE[connection.sessionStatus]}`}
                  className={`vsp-tap inline-flex items-center gap-1.5 rounded-md text-xs pointer-coarse:min-w-11 ${
                    ok ? "text-[var(--text-secondary)]" : "text-[var(--text-warning)]"
                  }`}
                >
                  <span className="relative inline-flex">
                    <PlatformIcon platformId={connection.platform} platform={platform} size="xs" />
                    {ok && (
                      <span
                        aria-hidden="true"
                        className="absolute -right-1 -bottom-1 h-2 w-2 rounded-full bg-emerald-400 ring-2 ring-[var(--bg-surface)]"
                      />
                    )}
                  </span>
                  <span className={ok ? "sr-only" : ""}>
                    {name}: {SIGN_IN_STATE[connection.sessionStatus]}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        <Fact
          name="Next post"
          value={
            next
              ? `${formatRelativeDateLabel(next.targetDate, today)} ${clockLabel(next.publishAt, channel.timezone)}`
              : "Nothing planned"
          }
        />
        {runway.lastDate ? <Fact name="Planned until" value={shortDate(runway.lastDate)} /> : <div />}
        <Fact
          name="Views in 7 days"
          value={synced && viewsInWeek !== undefined ? formatNumber(viewsInWeek) : missingNumber("not synced yet")}
        />
        <Fact name="Followers" value={followers === undefined ? missingNumber("not reported") : formatNumber(followers)} />
      </dl>

      {monetization && <Monetization progress={monetization} onOpen={() => actions.onOpenMonetization(channel.id)} />}
    </li>
  );
}

/** How far the channel is from the full YouTube Partner Program. */
function Monetization({ progress, onOpen }: { progress: YouTubeMonetizationProgress; onOpen: () => void }) {
  const goals = [
    { name: "subscribers", now: progress.subscribers, goal: progress.tier2SubTarget },
    { name: "Shorts views", now: progress.shortsViews90d, goal: progress.tier2ShortsViewsTarget },
  ];
  return (
    <button type="button" onClick={onOpen} className="block w-full rounded-md text-left hover:bg-[var(--bg-hover)]">
      <span className="text-xs text-[var(--text-muted)]">YouTube Partner Program</span>
      <span className="grid grid-cols-2 gap-x-3">
        {goals.map(item => (
          <span key={item.name} className="min-w-0">
            <span className="block text-xs tabular-nums text-[var(--text-secondary)]">
              {formatCompact(item.now)} of {formatCompact(item.goal)} {item.name}
            </span>
            <span aria-hidden="true" className="mt-1 block h-1 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
              <span
                style={{ width: `${Math.min(100, (item.now / item.goal) * 100)}%` }}
                className="block h-full rounded-full bg-[var(--accent-primary)]"
              />
            </span>
          </span>
        ))}
      </span>
    </button>
  );
}
