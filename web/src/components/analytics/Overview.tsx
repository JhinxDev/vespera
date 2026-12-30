import type { AnalyticsGranularity, AnalyticsRange, BootstrapPayload, VideoIntelligenceReport } from "../../types";
import { ChannelAccounts } from "./ChannelAccounts";
import { Monetization } from "./Monetization";
import { NextSteps } from "./NextSteps";
import { WhatChanged } from "./WhatChanged";
import { WhatWorked } from "./WhatWorked";
import { Why } from "./Why";

interface Props {
  data: BootstrapPayload;
  report: VideoIntelligenceReport;
  channelId: string;
  range: AnalyticsRange;
  granularity: AnalyticsGranularity;
  syncing: string | null;
  onGranularity: (value: AnalyticsGranularity) => void;
  onSync: (channelId: string) => void;
  onSelectChannel: (channelId: string) => void;
  onOpenPlaybook: () => void;
}

/** What changed, what worked, why, and what to do next, in that order. */
export function Overview({ data, report, channelId, range, granularity, syncing, ...on }: Props) {
  const one = channelId !== "all";
  const why = <Why report={report} channelId={channelId} channels={data.channels} />;
  const next = (
    <NextSteps
      report={report}
      channelId={channelId}
      learnings={data.analytics.learnings ?? []}
      channels={data.channels}
      platforms={data.platforms}
      onOpenPlaybook={on.onOpenPlaybook}
    />
  );
  const money = <Monetization channels={(report.monetization ?? []).filter(m => !one || m.channelId === channelId)} />;

  // One channel has little per account, so its sections sit side by side.
  return (
    <div className="grid items-start gap-4 xl:grid-cols-12">
      <div className={`min-w-0 ${one ? "xl:col-span-7" : "xl:col-span-12"}`}>
        <WhatChanged report={report} range={range} granularity={granularity} onGranularity={on.onGranularity} />
      </div>
      <div className={`min-w-0 ${one ? "xl:col-span-5" : "xl:col-span-12"}`}>
        <ChannelAccounts
          report={report}
          channelId={channelId}
          checks={data.analytics.accountChecks ?? []}
          platforms={data.platforms}
          syncing={syncing}
          onSync={on.onSync}
          onSelectChannel={on.onSelectChannel}
        />
      </div>
      <div className="min-w-0 xl:col-span-7">
        <WhatWorked report={report} channelId={channelId} channels={data.channels} platforms={data.platforms} />
      </div>
      {one ? (
        <div className="min-w-0 space-y-4 xl:col-span-5">
          {why}
          {next}
          {money}
        </div>
      ) : (
        <>
          <div className="min-w-0 xl:col-span-5">{why}</div>
          <div className="min-w-0 xl:col-span-5">{next}</div>
          <div className="min-w-0 xl:col-span-7">{money}</div>
        </>
      )}
    </div>
  );
}
