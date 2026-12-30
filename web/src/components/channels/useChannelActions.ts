import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import type { ChannelConnection, LiveBrowserSession } from "../../types";
import type { NotifyFn } from "../ToastStack";
import { heldBackText } from "./accounts";

interface Options {
  platformName: (id: string) => string;
  onOpenLiveBrowser: (session: LiveBrowserSession) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

interface CheckResult {
  platform: string;
  status: string;
  observedHandle?: string;
  note?: string;
  switchedOff?: boolean;
}

export const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const accountUrl = (account: ChannelConnection) =>
  `/api/channels/${encodeURIComponent(account.channelId)}/connections/${encodeURIComponent(account.id)}`;

export function useChannelActions({ platformName, onOpenLiveBrowser, onNotify, onRefresh }: Options) {
  const [busy, setBusy] = useState<string | null>(null);
  const timers = useRef<number[]>([]);
  const stopPolling = () => {
    for (const id of timers.current) window.clearTimeout(id);
    timers.current = [];
  };
  useEffect(() => stopPolling, []);

  async function during(key: string, work: () => Promise<void>) {
    setBusy(key);
    try {
      await work();
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setBusy(null);
    }
  }

  /** Opens a browser window to sign in, or a page of the owner's choice in that channel's browser. */
  const connect = (channelId: string, platform?: string, customUrl?: string) =>
    during(`connect ${channelId} ${platform ?? ""}`, async () => {
      const answer = await api.post<{ mode?: string; oauthUrl?: string; command?: string; session?: LiveBrowserSession }>(
        `/api/channels/${encodeURIComponent(channelId)}/connect`,
        { platform, customUrl },
      );
      if (answer.oauthUrl) {
        window.location.href = answer.oauthUrl;
        return;
      }
      if (answer.mode === "live_browser" && answer.session) {
        onOpenLiveBrowser(answer.session);
        await onRefresh();
        return;
      }
      await onRefresh();
      onNotify(
        "info",
        answer.mode === "local_sync" && answer.command
          ? `This server cannot open a browser window. On your PC, run: ${answer.command}`
          : "A browser window opened. Sign in there, close it, then press Check now.",
      );
      // The sign-in is checked on its own, so the page looks again for a while.
      stopPolling();
      for (let tick = 1; tick <= 12; tick += 1) timers.current.push(window.setTimeout(() => void onRefresh(), tick * 4000));
    });

  const check = (channelId: string, platform?: string) =>
    during(`check ${channelId} ${platform ?? ""}`, async () => {
      const answer = await api.post<{ results?: CheckResult[] }>(`/api/channels/${encodeURIComponent(channelId)}/check`, {
        platform,
      });
      await onRefresh();
      const results = answer.results ?? [];
      const signedIn = results.filter(r => r.status === "signed_in").length;
      const problem = results.find(r => r.status !== "signed_in");
      onNotify(
        problem || results.length === 0 ? "warning" : "success",
        problem
          ? `${platformName(problem.platform)} is not signed in. ${problem.note ?? ""}`.trim()
          : results.length === 1
            ? `${platformName(results[0].platform)} is signed in${results[0].switchedOff ? ", but switched off" : ""}.`
            : `${signedIn} of ${results.length} accounts are signed in.`,
      );
    });

  const checkAll = () =>
    during("check all", async () => {
      const answer = await api.post<{ degraded: number; summary: string }>("/api/channels/check-all");
      await onRefresh();
      onNotify(answer.degraded === 0 ? "success" : "warning", `Sign-in check finished: ${answer.summary}.`);
    });

  const setEnabled = (account: ChannelConnection, enabled: boolean) =>
    during(`switch ${account.id}`, async () => {
      const { putOnHold = 0 } = await api.patch<{ putOnHold?: number }>(accountUrl(account), { enabled });
      await onRefresh();
      const text = `${platformName(account.platform)} is ${enabled ? "on" : "off"}.${heldBackText(putOnHold)}`;
      onNotify(putOnHold > 0 ? "warning" : "success", text);
    });

  const rename = (account: ChannelConnection, handle: string) =>
    during(`rename ${account.id}`, async () => {
      await api.patch(accountUrl(account), { handle });
      await onRefresh();
      onNotify("success", "Name saved.");
    });

  return { busy, connect, check, checkAll, setEnabled, rename };
}

export type ChannelActions = ReturnType<typeof useChannelActions>;
