import { Plus } from "lucide-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import { buildVideoMetricIndex, groupJobsByVideo, listActiveAccounts, resolveGroupPerformance } from "../jobGroups";
import type { BootstrapPayload, PublishJob } from "../types";
import { CalendarToolbar, type CalendarMode } from "./calendar/CalendarToolbar";
import { addDays, dayLabel, mondayOf, monthOf, todayFor, videosByDate, weekDates, weekLabel } from "./calendar/days";
import { DayBlock, DayVideos, type DayContext } from "./calendar/DayVideos";
import { MonthGrid } from "./calendar/MonthGrid";
import { Dialog } from "./Dialog";
import { EmptyState } from "./EmptyState";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  onSelectJob: (job: PublishJob) => void;
  onOpenNewPost: (defaultDate?: string) => void;
}

/** Below this width the month is a list of days. */
const GRID_QUERY = "(min-width: 1024px)";

function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    listener => {
      const media = window.matchMedia(query);
      media.addEventListener("change", listener);
      return () => media.removeEventListener("change", listener);
    },
    () => window.matchMedia(query).matches,
  );
}

export function CalendarView({ data, activeChannelId, onSelectJob, onOpenNewPost }: Props) {
  const [mode, setMode] = useState<CalendarMode>("week");
  const [offset, setOffset] = useState(0);
  const [platform, setPlatform] = useState("all");
  const [withCancelled, setWithCancelled] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const [openDay, setOpenDay] = useState<string | null>(null);
  const hasRoomForGrid = useMediaQuery(GRID_QUERY);

  const channelById = useMemo(() => new Map(data.channels.map(channel => [channel.id, channel])), [data.channels]);
  const platformById = useMemo(() => new Map(data.platforms.map(item => [item.id, item])), [data.platforms]);
  const jobs = useMemo(
    () =>
      data.jobs.filter(
        job =>
          (activeChannelId === "all" || job.channelId === activeChannelId) &&
          (platform === "all" || job.platform === platform),
      ),
    [data.jobs, activeChannelId, platform],
  );
  const cancelledCount = jobs.filter(job => job.status === "cancelled").length;
  const groups = useMemo(() => {
    const shown = withCancelled ? jobs : jobs.filter(job => job.status !== "cancelled");
    return groupJobsByVideo(shown, listActiveAccounts(data.channels));
  }, [jobs, withCancelled, data.channels]);
  const videos = useMemo(
    () => videosByDate(groups, id => channelById.get(id)?.timezone),
    [groups, channelById],
  );
  const performanceByKey = useMemo(() => {
    const index = buildVideoMetricIndex(data.analytics.videos);
    return new Map(groups.map(group => [group.key, resolveGroupPerformance(group, index)]));
  }, [groups, data.analytics.videos]);

  const today = todayFor(data.channels);
  const monday = addDays(mondayOf(today), offset * 7);
  const month = monthOf(today, offset);
  const context: DayContext = {
    today,
    channelById,
    platformById,
    performance: performanceByKey,
    withCancelled,
    onOpen: onSelectJob,
    onAdd: onOpenNewPost,
  };
  const goTo = (nextMode: CalendarMode, nextOffset: number) => {
    setMode(nextMode);
    setOffset(nextOffset);
    setShowEarlier(false);
  };

  // On a phone the month lists only days with videos, from today on in the current month.
  const listed = month.dates.filter(date => videos.has(date) || date === today);
  const earlier = offset === 0 ? listed.filter(date => date < today) : [];
  const monthDays = showEarlier ? listed : listed.filter(date => !earlier.includes(date));

  return (
    <div className="@container space-y-3">
      <CalendarToolbar
        mode={mode}
        label={mode === "week" ? weekLabel(monday) : month.title}
        isCurrent={offset === 0}
        onMode={next => goTo(next, 0)}
        onStep={step => goTo(mode, offset + step)}
        onToday={() => goTo(mode, 0)}
        platform={platform}
        platforms={data.platforms.filter(item => item.featuredOrder || item.category === "custom")}
        onPlatform={setPlatform}
        cancelledCount={cancelledCount}
        withCancelled={withCancelled}
        onCancelled={() => setWithCancelled(value => !value)}
      />

      {mode === "week" ? (
        <div className="gap-3 @3xl:columns-2 @[96rem]:columns-3">
          {weekDates(monday).map(date => (
            <DayBlock key={date} date={date} videos={videos.get(date) ?? []} context={context} />
          ))}
        </div>
      ) : hasRoomForGrid ? (
        <MonthGrid month={month} videos={videos} context={context} onOpenDay={setOpenDay} />
      ) : (
        <div>
          {earlier.length > 0 && (
            <button type="button" onClick={() => setShowEarlier(value => !value)} className="vsp-button mb-3 w-full">
              {showEarlier ? "Hide earlier days" : `Show earlier days (${earlier.length})`}
            </button>
          )}
          {monthDays.length === 0 && <EmptyState title="Nothing planned this month" />}
          {monthDays.map(date => (
            <DayBlock key={date} date={date} videos={videos.get(date) ?? []} context={context} />
          ))}
        </div>
      )}

      {openDay && (
        <Dialog
          title={dayLabel(openDay)}
          width="40rem"
          onClose={() => setOpenDay(null)}
          footer={
            <button
              type="button"
              onClick={() => {
                setOpenDay(null);
                onOpenNewPost(openDay);
              }}
              className="vsp-button-primary"
            >
              <Plus aria-hidden="true" className="h-3.5 w-3.5" />
              New post on this day
            </button>
          }
        >
          {videos.has(openDay) ? (
            <div className="-mx-5 -my-4">
              <DayVideos videos={videos.get(openDay) ?? []} context={context} />
            </div>
          ) : (
            <p className="text-[13px] text-[var(--text-secondary)]">Nothing planned on this day.</p>
          )}
        </Dialog>
      )}
    </div>
  );
}
