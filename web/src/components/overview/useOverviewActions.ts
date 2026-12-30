/** The things the overview starts on the server. */
import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { asShown, describeBulkResult } from "../../jobGroups";
import type { LiveBrowserSession, PublishJob } from "../../types";
import type { NotifyFn } from "../ToastStack";
import { noun } from "./words";

interface Options {
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
  onOpenLiveBrowser: (session: LiveBrowserSession) => void;
}

interface ConnectResponse {
  mode?: string;
  oauthUrl?: string;
  command?: string;
  session?: LiveBrowserSession;
}

/** After a sign-in in another window, the account shows as signed in within this many looks. */
const LOOKS = 12;
const LOOK_EVERY_MS = 4000;

export function useOverviewActions({ onNotify, onRefresh, onOpenLiveBrowser }: Options) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const timers = useRef<number[]>([]);
  const stopLooking = () => {
    for (const timer of timers.current) window.clearTimeout(timer);
    timers.current = [];
  };
  useEffect(() => stopLooking, []);

  async function run(id: string, work: () => Promise<void>) {
    setBusyId(id);
    try {
      await work();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  const fixLogin = (id: string, job: PublishJob) =>
    run(id, async () => {
      const res = await api.post<{ session?: LiveBrowserSession }>("/api/live-browser/start", {
        channelId: job.channelId,
        platform: job.platform,
      });
      if (res.session) onOpenLiveBrowser(res.session);
      await onRefresh();
    });

  const retry = (id: string, posts: PublishJob[]) =>
    run(id, async () => {
      const result = describeBulkResult("retry", await api.post("/api/jobs/bulk", { action: "retry", ...asShown(posts) }));
      await onRefresh();
      onNotify(result.tone, result.text);
    });

  const connect = (id: string, channelId: string, platform: string, platformName: string) =>
    run(id, async () => {
      const res = await api.post<ConnectResponse>(`/api/channels/${encodeURIComponent(channelId)}/connect`, { platform });
      if (res.oauthUrl) {
        window.location.href = res.oauthUrl;
        return;
      }
      await onRefresh();
      if (res.mode === "live_browser" && res.session) {
        onOpenLiveBrowser(res.session);
        return;
      }
      onNotify(
        "info",
        res.mode === "local_sync" && res.command
          ? `Run "${res.command}" on your PC to sign in there and send the session here.`
          : `An Edge window opened for ${platformName}. Sign in there, then close it.`,
      );
      stopLooking();
      for (let look = 1; look <= LOOKS; look += 1) {
        timers.current.push(window.setTimeout(() => void onRefresh(), look * LOOK_EVERY_MS));
      }
    });

  const syncViews = (channelId: string | undefined) =>
    run("sync", async () => {
      const res = await api.post<{ snapshots: unknown[]; videosUpserted: number; errors?: Array<{ platform: string; message: string }> }>(
        "/api/analytics/sync",
        { channelId },
      );
      await onRefresh();
      const failed = res.errors ?? [];
      if (failed.length > 0) {
        const count = `${failed.length} ${noun(failed.length, "account")}`;
        onNotify("warning", `Could not read ${count}, so the old numbers stay. ${failed[0].platform}: ${failed[0].message}`);
        return;
      }
      const [accounts, videos] = [res.snapshots.length, res.videosUpserted];
      onNotify("success", `Read ${accounts} ${noun(accounts, "account")} and ${videos} ${noun(videos, "video")}.`);
    });

  return { busyId, fixLogin, retry, connect, syncViews };
}
