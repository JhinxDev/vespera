import { useEffect, useState } from "react";
import { api } from "../../api";
import type { VideoIntelligenceReport } from "../../types";
import { isStartScope, type LoadedReport, reportKey, reportUrl, type ReportScope, shownReport } from "./report";

export function useReport(scope: ReportScope, start: VideoIntelligenceReport) {
  const [loaded, setLoaded] = useState<LoadedReport | null>(null);
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = reportKey(scope);

  // The start data gets a new stamp when anything was read again, so the chosen report is fetched again too.
  useEffect(() => {
    if (isStartScope(scope)) return;
    let cancelled = false;
    setFailed(null);
    api
      .get<{ report: VideoIntelligenceReport }>(reportUrl(scope))
      .then(answer => {
        if (!cancelled) setLoaded({ key, report: answer.report });
      })
      .catch(error => {
        if (!cancelled) setFailed({ key, message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [key, start.generatedAt, attempt]);

  return {
    report: shownReport(scope, start, loaded),
    error: !isStartScope(scope) && failed?.key === key ? failed.message : null,
    retry: () => setAttempt(n => n + 1),
  };
}
