import type {
  AnalyticsGranularity,
  AnalyticsRange,
  AnalyticsTimeBucket,
  AnalyticsTimeSeries,
  ChannelAnalyticsSnapshot,
  ChannelConfig,
  ChannelPeriodDelta,
} from "../types.js";

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function parseUtcDayMs(dayIso: string): number {
  const [y, m, d] = dayIso.split("-").map(Number);
  return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
}

function formatUtcDay(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function shiftUtcDay(dayIso: string, deltaDays: number): string {
  return formatUtcDay(parseUtcDayMs(dayIso) + deltaDays * 86_400_000);
}

function diffCalendarDays(fromDayIso: string, toDayIso: string): number {
  return Math.max(0, Math.round((parseUtcDayMs(toDayIso) - parseUtcDayMs(fromDayIso)) / 86_400_000));
}

function formatShortDay(dayIso: string): string {
  const [, mStr, dStr] = dayIso.split("-");
  const mIdx = Math.max(0, Math.min(11, Number(mStr) - 1));
  return `${MONTH_NAMES[mIdx]} ${Number(dStr)}`;
}

function getMondayKey(dayIso: string): string {
  const dt = new Date(parseUtcDayMs(dayIso));
  const dow = dt.getUTCDay(); // 0=Sun..6=Sat
  const offsetToMon = dow === 0 ? -6 : 1 - dow;
  return shiftUtcDay(dayIso, offsetToMon);
}

function getMonthLabel(monthKey: string): string {
  const [yStr, mStr] = monthKey.split("-");
  const mIdx = Math.max(0, Math.min(11, Number(mStr) - 1));
  return `${MONTH_NAMES[mIdx]} ${yStr}`;
}

function resolveViewsBasis(snap: ChannelAnalyticsSnapshot): string {
  const explicit = snap.rawJson && typeof snap.rawJson.viewsBasis === "string" ? snap.rawJson.viewsBasis.trim() : "";
  if (explicit) return explicit;
  if (snap.platform === "youtube") {
    const url = typeof snap.rawJson?.url === "string" ? snap.rawJson.url : "";
    if (/\/monetization/i.test(url)) return "lifetime";
    if (/studio\.youtube\.com/i.test(url)) return "legacy_28d";
  }
  return "default";
}

interface DailyPoint {
  day: string;
  totalViews: number;
  totalFollowers: number;
  viewsGained: number;
  followersGained: number;
  channelGains: Record<string, { viewsGained: number; followersGained: number }>;
}

export function buildAnalyticsTimeSeries(
  history: ChannelAnalyticsSnapshot[],
  channels: ChannelConfig[],
  options?: {
    channelId?: string;
    range?: AnalyticsRange;
    granularity?: AnalyticsGranularity;
  },
): AnalyticsTimeSeries {
  const range: AnalyticsRange = options?.range ?? "7d";
  const granularity: AnalyticsGranularity = options?.granularity ?? "daily";

  const enabledByChannel = new Map<string, Set<string>>();
  for (const ch of channels) {
    enabledByChannel.set(
      ch.id,
      new Set(ch.connections.filter(c => c.enabled).map(c => c.platform)),
    );
  }

  const scoped = history
    .filter(s => {
      if (options?.channelId && s.channelId !== options.channelId) return false;
      const enabled = enabledByChannel.get(s.channelId);
      return enabled ? enabled.has(s.platform) : true;
    })
    .slice()
    .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));

  if (scoped.length === 0) {
    return {
      range,
      granularity,
      elapsedDays: 0,
      viewsGained: 0,
      followersGained: 0,
      viewsPerDay: 0,
      viewsPerWeek: 0,
      momentum: "flat",
      buckets: [],
      channelDeltas: {},
    };
  }

  // Collapse snapshots by (day, channelId, platform), keeping non-null readings from that day
  // plus the first same-basis reading on that day so intra-day basis switches (28d -> lifetime)
  // still credit genuine growth accrued later that day without spiking across the basis jump.
  const perDayAccount = new Map<
    string,
    Map<
      string,
      {
        channelId: string;
        views?: number;
        viewsBasis?: string;
        firstSameBasisViews?: number;
        followers?: number;
      }
    >
  >();

  for (const snap of scoped) {
    const day = snap.capturedAt.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    let dayMap = perDayAccount.get(day);
    if (!dayMap) {
      dayMap = new Map();
      perDayAccount.set(day, dayMap);
    }
    const accKey = `${snap.channelId}:${snap.platform}`;
    const prev = dayMap.get(accKey) ?? { channelId: snap.channelId };
    if (typeof snap.totalViews === "number" && Number.isFinite(snap.totalViews)) {
      const basis = resolveViewsBasis(snap);
      if (prev.viewsBasis !== basis || prev.firstSameBasisViews === undefined) {
        prev.firstSameBasisViews = snap.totalViews;
      }
      prev.views = snap.totalViews;
      prev.viewsBasis = basis;
    }
    if (typeof snap.followers === "number" && Number.isFinite(snap.followers)) {
      prev.followers = snap.followers;
    }
    dayMap.set(accKey, prev);
  }

  const sortedDays = Array.from(perDayAccount.keys()).sort((a, b) => a.localeCompare(b));
  if (sortedDays.length === 0) {
    return {
      range,
      granularity,
      elapsedDays: 0,
      viewsGained: 0,
      followersGained: 0,
      viewsPerDay: 0,
      viewsPerWeek: 0,
      momentum: "flat",
      buckets: [],
      channelDeltas: {},
    };
  }

  // Track carry-forward cumulative state per account so partial nulls, first-time baselines,
  // or metric-basis switches (28d -> lifetime) never cause fake zeros or one-day spikes.
  const lastAccountState = new Map<
    string,
    { channelId: string; views?: number; viewsBasis?: string; followers?: number }
  >();
  const dailyPoints: DailyPoint[] = [];

  for (const day of sortedDays) {
    const updates = perDayAccount.get(day)!;
    let dayViewsGained = 0;
    let dayFollowersGained = 0;
    const channelGains: Record<string, { viewsGained: number; followersGained: number }> = {};

    for (const [accKey, upd] of updates.entries()) {
      const prev = lastAccountState.get(accKey) ?? { channelId: upd.channelId };
      let vDelta = 0;
      let fDelta = 0;

      if (upd.views !== undefined) {
        const basisChanged = Boolean(prev.viewsBasis && upd.viewsBasis && prev.viewsBasis !== upd.viewsBasis);
        if (prev.views !== undefined && !basisChanged) {
          vDelta = Math.max(0, upd.views - prev.views);
        } else if (upd.firstSameBasisViews !== undefined) {
          vDelta = Math.max(0, upd.views - upd.firstSameBasisViews);
        }
        prev.views = upd.views;
        if (upd.viewsBasis) prev.viewsBasis = upd.viewsBasis;
      }

      if (upd.followers !== undefined) {
        if (prev.followers !== undefined) {
          fDelta = upd.followers - prev.followers;
        }
        prev.followers = upd.followers;
      }

      lastAccountState.set(accKey, prev);

      if (vDelta !== 0 || fDelta !== 0) {
        const chEntry = channelGains[upd.channelId] ?? { viewsGained: 0, followersGained: 0 };
        chEntry.viewsGained += vDelta;
        chEntry.followersGained += fDelta;
        channelGains[upd.channelId] = chEntry;
        dayViewsGained += vDelta;
        dayFollowersGained += fDelta;
      }
    }

    let dayTotalViews = 0;
    let dayTotalFollowers = 0;
    for (const acc of lastAccountState.values()) {
      dayTotalViews += acc.views ?? 0;
      dayTotalFollowers += acc.followers ?? 0;
    }

    dailyPoints.push({
      day,
      totalViews: dayTotalViews,
      totalFollowers: dayTotalFollowers,
      viewsGained: dayViewsGained,
      followersGained: dayFollowersGained,
      channelGains,
    });
  }

  const endDate = dailyPoints[dailyPoints.length - 1].day;
  const rangeDays = range === "7d" ? 7 : range === "30d" ? 30 : range === "90d" ? 90 : undefined;
  const cutoffDay = rangeDays ? shiftUtcDay(endDate, -(rangeDays - 1)) : undefined;

  const firstWindowIdx = cutoffDay
    ? dailyPoints.findIndex(p => p.day >= cutoffDay)
    : 0;
  const startIdx = firstWindowIdx === -1 ? Math.max(0, dailyPoints.length - 1) : firstWindowIdx;
  const windowDays = dailyPoints.slice(startIdx);
  const startDate = windowDays[0]?.day ?? endDate;

  // When a prior snapshot day exists right before the window, the deltas summed across windowDays
  // span from that prior snapshot day to endDate. Otherwise they span from the first baseline day.
  const anchorDay = startIdx > 0 ? dailyPoints[startIdx - 1].day : startDate;
  const elapsedDays = Math.max(1, diffCalendarDays(anchorDay, endDate));

  let viewsGained = 0;
  let followersGained = 0;
  const channelAccum = new Map<string, { viewsGained: number; followersGained: number }>();

  for (const pt of windowDays) {
    viewsGained += pt.viewsGained;
    followersGained += pt.followersGained;
    for (const [chId, g] of Object.entries(pt.channelGains)) {
      const cur = channelAccum.get(chId) ?? { viewsGained: 0, followersGained: 0 };
      cur.viewsGained += g.viewsGained;
      cur.followersGained += g.followersGained;
      channelAccum.set(chId, cur);
    }
  }

  const viewsPerDay = Math.round(viewsGained / elapsedDays);
  const viewsPerWeek = Math.round((viewsGained / elapsedDays) * 7);

  const channelDeltas: Record<string, ChannelPeriodDelta> = {};
  for (const ch of channels) {
    if (options?.channelId && ch.id !== options.channelId) continue;
    const chTotals = channelAccum.get(ch.id) ?? { viewsGained: 0, followersGained: 0 };
    channelDeltas[ch.id] = {
      channelId: ch.id,
      viewsGained: chTotals.viewsGained,
      followersGained: chTotals.followersGained,
      viewsPerDay: Math.round(chTotals.viewsGained / elapsedDays),
      viewsPerWeek: Math.round((chTotals.viewsGained / elapsedDays) * 7),
    };
  }

  let momentum: "growing" | "steady" | "flat" = "flat";
  if (viewsGained > 0) {
    if (windowDays.length >= 4) {
      const mid = Math.floor(windowDays.length / 2);
      const firstHalf = windowDays.slice(0, mid).reduce((s, d) => s + d.viewsGained, 0);
      const secondHalf = windowDays.slice(mid).reduce((s, d) => s + d.viewsGained, 0);
      momentum = secondHalf >= firstHalf * 1.1 && secondHalf > 0 ? "growing" : "steady";
    } else {
      momentum = "growing";
    }
  }

  const bucketMap = new Map<string, AnalyticsTimeBucket>();
  for (const pt of windowDays) {
    const key =
      granularity === "monthly"
        ? pt.day.slice(0, 7)
        : granularity === "weekly"
          ? getMondayKey(pt.day)
          : pt.day;
    const label =
      granularity === "monthly"
        ? getMonthLabel(key)
        : granularity === "weekly"
          ? `Wk ${formatShortDay(key)}`
          : formatShortDay(key);

    const existing = bucketMap.get(key);
    if (!existing) {
      bucketMap.set(key, {
        key,
        label,
        startDate: pt.day,
        endDate: pt.day,
        viewsGained: pt.viewsGained,
        followersGained: pt.followersGained,
        totalViews: pt.totalViews,
        totalFollowers: pt.totalFollowers,
        daysCovered: 1,
      });
    } else {
      existing.endDate = pt.day;
      existing.viewsGained += pt.viewsGained;
      existing.followersGained += pt.followersGained;
      existing.totalViews = pt.totalViews;
      existing.totalFollowers = pt.totalFollowers;
      existing.daysCovered += 1;
    }
  }

  const buckets = Array.from(bucketMap.values()).sort((a, b) => a.key.localeCompare(b.key));

  return {
    range,
    granularity,
    startDate,
    endDate,
    elapsedDays,
    viewsGained,
    followersGained,
    viewsPerDay,
    viewsPerWeek,
    momentum,
    buckets,
    channelDeltas,
  };
}
