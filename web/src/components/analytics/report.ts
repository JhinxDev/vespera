import { formatDate, formatNumber, MISSING } from "../../format";
import type { AnalyticsGranularity, AnalyticsRange, VideoIntelligenceReport } from "../../types";

export interface ReportScope {
  channelId: string;
  range: AnalyticsRange;
  granularity: AnalyticsGranularity;
}

export const RANGE_WORDS: Record<AnalyticsRange, string> = {
  "7d": "last 7 days",
  "30d": "last 30 days",
  "90d": "last 90 days",
  all: "all time",
};

export const reportKey = ({ channelId, range, granularity }: ReportScope) => `${channelId}|${range}|${granularity}`;

/** The page's own data is the report of exactly this scope, so it needs no request. */
export const isStartScope = (scope: ReportScope) => reportKey(scope) === "all|7d|daily";

export function reportUrl({ channelId, range, granularity }: ReportScope): string {
  const params = new URLSearchParams({ range, granularity });
  if (channelId !== "all") params.set("channelId", channelId);
  return `/api/analytics/intelligence?${params.toString()}`;
}

export interface LoadedReport {
  key: string;
  report: VideoIntelligenceReport;
}

/** The numbers of the chosen scope, or nothing. Never those of another channel or range. */
export function shownReport(
  scope: ReportScope,
  start: VideoIntelligenceReport,
  loaded: LoadedReport | null,
): VideoIntelligenceReport | null {
  if (isStartScope(scope)) return start;
  return loaded && loaded.key === reportKey(scope) ? loaded.report : null;
}

/** Server notes carry dates such as 2026-11-10; people read "Tue, Nov 10". */
export const plainDates = (text: string) => text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, day => formatDate(day));

/** "Dec 18", without the weekday. */
export const shortDate = (day: string) => formatDate(day).replace(/^\w+, /, "");

/** "34 uploads, needs 3" */
export const uploadsText = (made: number, needed: number) => `${formatNumber(made)} ${made === 1 ? "upload" : "uploads"}, needs ${needed}`;

export const percent = (value: number | undefined) => (value === undefined ? MISSING : `${value}%`);

export const signed = (value: number) => (value > 0 ? `+${formatNumber(value)}` : formatNumber(value));

/** When there is no estimate, the server says why. */
export function forecast(days: number | undefined, perDay: number, reason: string | undefined): string {
  if (days === 0) return "Reached";
  if (days !== undefined) return `About ${formatNumber(days)} days at ${formatNumber(perDay)} a day`;
  return reason || "Not enough readings for an estimate yet.";
}
