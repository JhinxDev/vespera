/** The views report for one channel and time range. A chosen channel never shows numbers of all of them. */
import { useEffect, useState } from "react";
import { api } from "../../api";
import type { AnalyticsRange, VideoIntelligenceReport } from "../../types";

export type ViewsReport =
  | { status: "loading" }
  | { status: "error"; message: string; retry: () => void }
  | { status: "ready"; report: VideoIntelligenceReport };

interface Loaded {
  scope: string;
  report?: VideoIntelligenceReport;
  message?: string;
}

/** `everything` is the report that came with the page: all channels over seven days. */
export function useViewsReport(everything: VideoIntelligenceReport, channelId: string, range: AnalyticsRange): ViewsReport {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fromPage = channelId === "all" && range === "7d";
  const scope = `${channelId}:${range}`;

  useEffect(() => {
    if (fromPage) return;
    let current = true;
    const query = new URLSearchParams({ range, granularity: range === "7d" || range === "30d" ? "daily" : "weekly" });
    if (channelId !== "all") query.set("channelId", channelId);
    api
      .get<{ report: VideoIntelligenceReport }>(`/api/analytics/intelligence?${query}`)
      .then(res => current && setLoaded({ scope, report: res.report }))
      .catch(
        err => current && setLoaded({ scope, message: err instanceof Error ? err.message : String(err) }),
      );
    return () => {
      current = false;
    };
  }, [fromPage, scope, channelId, range, attempt, everything.generatedAt]);

  if (fromPage) return { status: "ready", report: everything };
  if (loaded?.scope !== scope) return { status: "loading" };
  if (loaded.report) return { status: "ready", report: loaded.report };
  return {
    status: "error",
    message: loaded.message ?? "The server sent no report.",
    retry: () => {
      setLoaded(null);
      setAttempt(count => count + 1);
    },
  };
}
