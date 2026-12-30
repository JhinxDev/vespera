import { Plus, Radio } from "lucide-react";
import { useMemo, useState } from "react";
import { buildVideoMetricIndex, groupJobsByVideo, listActiveAccounts, resolveGroupPerformance } from "../jobGroups";
import type { AnalyticsRange, BootstrapPayload, LiveBrowserSession, PublishJob } from "../types";
import { todayFor } from "./calendar/days";
import { EmptyState } from "./EmptyState";
import { attentionItems, type AttentionAction } from "./overview/attention";
import { AttentionStrip } from "./overview/AttentionStrip";
import { ChannelList } from "./overview/ChannelList";
import { LatestPosts } from "./overview/LatestPosts";
import { NextUp } from "./overview/NextUp";
import { groupByDay, listLatest, listUpcoming } from "./overview/planning";
import { useOverviewActions } from "./overview/useOverviewActions";
import { useViewsReport } from "./overview/useViewsReport";
import { ViewsCard } from "./overview/ViewsCard";
import type { QueueStatusFilter } from "./QueueView";
import { missingPostIds } from "./queue/rows";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  onSelectChannel: (channelId: string) => void;
  onSelectJob: (job: PublishJob) => void;
  onOpenNewPost: (date?: string) => void;
  onOpenNewChannel: () => void;
  onNavigateChannels: () => void;
  onNavigateCalendar: () => void;
  onNavigateAnalytics: () => void;
  onNavigateQueue: (filter?: QueueStatusFilter) => void;
  onNavigateComments: (channelId?: string, focusCommentId?: string) => void;
  onNavigateAutomations: () => void;
  onOpenLiveBrowser: (session: LiveBrowserSession) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const NEXT_SHOWN = 10;
const LATEST_SHOWN = 6;

export function OverviewView(props: Props) {
  const { data, activeChannelId, onSelectChannel, onSelectJob, onOpenNewPost } = props;
  const [range, setRange] = useState<AnalyticsRange>("7d");
  const actions = useOverviewActions(props);
  const views = useViewsReport(data.analytics.intelligence, activeChannelId, range);

  const channelById = useMemo(() => new Map(data.channels.map(channel => [channel.id, channel])), [data.channels]);
  const platformById = useMemo(() => new Map(data.platforms.map(item => [item.id, item])), [data.platforms]);
  const active = useMemo(() => listActiveAccounts(data.channels), [data.channels]);
  const channels =
    activeChannelId === "all" ? data.channels : data.channels.filter(channel => channel.id === activeChannelId);
  const today = todayFor(channels);
  const groups = useMemo(() => {
    const jobs = activeChannelId === "all" ? data.jobs : data.jobs.filter(job => job.channelId === activeChannelId);
    return groupJobsByVideo(jobs, active);
  }, [data.jobs, activeChannelId, active]);
  const performanceByKey = useMemo(() => {
    const index = buildVideoMetricIndex(data.analytics.videos);
    return new Map(groups.map(group => [group.key, resolveGroupPerformance(group, index)]));
  }, [groups, data.analytics.videos]);

  if (data.channels.length === 0) {
    return (
      <EmptyState
        icon={Radio}
        title="Add your first channel"
        action={
          <button type="button" onClick={props.onOpenNewChannel} className="vsp-button-primary">
            <Plus aria-hidden="true" className="h-3.5 w-3.5" />
            New channel
          </button>
        }
      >
        A channel holds your accounts. Videos you plan for it go out from there.
      </EmptyState>
    );
  }

  const zoneOf = (channelId: string) => channelById.get(channelId)?.timezone;
  const upcoming = listUpcoming(groups, zoneOf, Date.now());
  const items = attentionItems({ data, groups, channelId: activeChannelId, active, today });

  function act(itemId: string, action: AttentionAction) {
    switch (action.type) {
      case "fix-login":
        return void actions.fixLogin(itemId, action.job);
      case "retry":
        return void actions.retry(itemId, action.jobIds);
      case "open":
        return onSelectJob(action.job);
      case "connect":
        return void actions.connect(
          itemId,
          action.channelId,
          action.platform,
          platformById.get(action.platform)?.name ?? action.platform,
        );
      case "queue":
        return props.onNavigateQueue(action.filter);
      case "new-post":
        onSelectChannel(action.channelId);
        return onOpenNewPost();
      case "channels":
        return props.onNavigateChannels();
      case "automations":
        return props.onNavigateAutomations();
    }
  }

  return (
    <div className="@container space-y-3">
      <AttentionStrip items={items} busyId={actions.busyId} onAct={act} />

      <div className="grid grid-cols-1 items-start gap-3 @4xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @[100rem]:grid-cols-3">
        {/* On very wide screens the two lists stand side by side. */}
        <div className="flex min-w-0 flex-col gap-3 @[100rem]:contents">
          <NextUp
            days={groupByDay(upcoming.slice(0, NEXT_SHOWN))}
            more={Math.max(0, upcoming.length - NEXT_SHOWN)}
            today={today}
            channelById={channelById}
            platformById={platformById}
            autoPostOff={data.scheduler?.enabled === false}
            onOpen={onSelectJob}
            onOpenQueue={() => props.onNavigateQueue()}
            onOpenCalendar={props.onNavigateCalendar}
            onNewPost={() => onOpenNewPost()}
          />
          <LatestPosts
            videos={listLatest(groups, LATEST_SHOWN)}
            performance={performanceByKey}
            today={today}
            channelById={channelById}
            platformById={platformById}
            missing={missingPostIds(data.analytics.accountChecks)}
            onOpen={onSelectJob}
            onOpenAnalytics={props.onNavigateAnalytics}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          <ViewsCard
            range={range}
            onRange={setRange}
            views={views}
            syncing={actions.busyId === "sync"}
            onSync={() => void actions.syncViews(activeChannelId === "all" ? undefined : activeChannelId)}
          />
          <ChannelList
            data={data}
            channels={channels}
            active={active}
            today={today}
            platformById={platformById}
            onSelectChannel={onSelectChannel}
            onOpenConnections={props.onNavigateChannels}
            onOpenComments={channelId => props.onNavigateComments(channelId)}
            onOpenMonetization={channelId => {
              onSelectChannel(channelId);
              props.onNavigateAnalytics();
            }}
            onNewChannel={props.onOpenNewChannel}
          />
        </div>
      </div>
    </div>
  );
}
