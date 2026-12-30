import { FolderPlus, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { BootstrapPayload, LiveBrowserSession } from "../types";
import { accountGroup, waitingPosts, waitingText } from "./channels/accounts";
import { AccountDialog } from "./channels/AccountDialog";
import { AddAccountDialog } from "./channels/AddAccountDialog";
import { ChannelCard } from "./channels/ChannelCard";
import { MoreAboutPlatforms } from "./channels/MoreAboutPlatforms";
import { OauthNotice } from "./channels/OauthNotice";
import { useChannelActions } from "./channels/useChannelActions";
import { NewChannelModal } from "./NewChannelModal";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  activeChannelId?: string;
  onSelectChannel?: (channelId: string) => void;
  onOpenLiveBrowser: (session: LiveBrowserSession) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

export function ChannelsView({ data, activeChannelId = "all", onSelectChannel, onOpenLiveBrowser, onNotify, onRefresh }: Props) {
  const [creating, setCreating] = useState(false);
  const [addTo, setAddTo] = useState<string | null>(null);
  const [openAccountId, setOpenAccountId] = useState<string | null>(null);
  const platformName = (id: string) => data.platforms.find(p => p.id === id)?.name ?? id;
  const actions = useChannelActions({ platformName, onOpenLiveBrowser, onNotify, onRefresh });

  const chosen = data.channels.filter(c => c.id === activeChannelId);
  const channels = chosen.length > 0 ? chosen : data.channels;
  const accounts = channels.flatMap(c => c.connections);
  const paused = accounts
    .filter(account => accountGroup(account, waitingPosts(data.jobs, account)) === "off")
    .reduce((total, account) => total + waitingPosts(data.jobs, account), 0);
  const signInNeeded = accounts.filter(a => a.enabled && a.adapter !== "webhook" && a.sessionStatus !== "signed_in").length;

  // Read from the newest data, so an open panel follows a sign-in or a check.
  const openAccount = data.channels.flatMap(c => c.connections).find(a => a.id === openAccountId);
  const openChannel = openAccount && data.channels.find(c => c.id === openAccount.channelId);
  const addChannel = data.channels.find(c => c.id === addTo);
  const checkingAll = actions.busy === "check all";

  return (
    <div className="space-y-4">
      <OauthNotice channels={data.channels} />

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex flex-wrap gap-2">
          <button type="button" className="vsp-button-primary" onClick={() => setCreating(true)}>
            <FolderPlus className="h-4 w-4" aria-hidden="true" />
            New channel
          </button>
          <button type="button" className="vsp-button" disabled={checkingAll} onClick={() => void actions.checkAll()}>
            <RefreshCw className={`h-4 w-4 ${checkingAll ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
            {checkingAll ? "Checking" : "Check all sign-ins"}
          </button>
          {chosen.length > 0 && onSelectChannel && (
            <button type="button" className="vsp-button" onClick={() => onSelectChannel("all")}>
              Show all {data.channels.length} channels
            </button>
          )}
        </div>
        <p className="text-sm text-[var(--text-secondary)]">
          {signInNeeded > 0
            ? `${signInNeeded === 1 ? "1 account needs" : `${signInNeeded} accounts need`} a sign-in.`
            : "Every account that is on is signed in."}
          {paused > 0 && ` ${waitingText(paused)} for accounts that are off.`}
        </p>
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {channels.map(channel => (
          <ChannelCard
            key={channel.id}
            channel={channel}
            jobs={data.jobs}
            platformName={platformName}
            actions={actions}
            onOpenAccount={account => setOpenAccountId(account.id)}
            onAddAccount={() => setAddTo(channel.id)}
            onNotify={onNotify}
            onRefresh={onRefresh}
          />
        ))}
      </div>

      <MoreAboutPlatforms data={data} onNotify={onNotify} onRefresh={onRefresh} />

      {openAccount && openChannel && (
        <AccountDialog
          key={openAccount.id}
          channel={openChannel}
          account={openAccount}
          platformName={platformName(openAccount.platform)}
          numbers={data.analytics.intelligence.channelBreakdown
            ?.find(g => g.channelId === openChannel.id)
            ?.platforms.find(p => p.platform === openAccount.platform)}
          waiting={waitingPosts(data.jobs, openAccount)}
          actions={actions}
          onClose={() => setOpenAccountId(null)}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}
      {addChannel && (
        <AddAccountDialog
          channel={addChannel}
          platforms={data.platforms}
          onClose={() => setAddTo(null)}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}
      <NewChannelModal
        open={creating}
        platforms={data.platforms}
        onClose={() => setCreating(false)}
        onCreated={async id => {
          await onRefresh();
          if (activeChannelId !== "all" && activeChannelId !== id) onSelectChannel?.(id);
          onNotify("success", "Channel created.");
        }}
      />
    </div>
  );
}
