import { Link2, Plus, RefreshCw, Settings2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, normalizeUrlInput } from "../../api";
import { formatRelativeTime, formatTime12h } from "../../format";
import type { ChannelConfig, ChannelConnection, PublishJob } from "../../types";
import { DeleteButton } from "../DeleteButton";
import { PlatformIcon } from "../PlatformIcon";
import type { NotifyFn } from "../ToastStack";
import { accountGroup, accountState, TONE_CLASS, waitingPosts, waitingText } from "./accounts";
import { ChannelClock } from "./ChannelClock";
import { failure, type ChannelActions } from "./useChannelActions";

interface Props {
  channel: ChannelConfig;
  jobs: PublishJob[];
  platformName: (id: string) => string;
  actions: ChannelActions;
  onOpenAccount: (account: ChannelConnection) => void;
  onAddAccount: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

export function ChannelCard({ channel, jobs, platformName, actions, onOpenAccount, onAddAccount, onNotify, onRefresh }: Props) {
  const [address, setAddress] = useState("");
  const accounts = channel.connections
    .map(account => {
      const waiting = waitingPosts(jobs, account);
      return { account, waiting, group: accountGroup(account, waiting) };
    })
    .sort((a, b) => b.waiting - a.waiting);
  const on = accounts.filter(a => a.group === "on");
  const off = accounts.filter(a => a.group === "off");
  const fresh = accounts.filter(a => a.group === "new");
  const scheduled = channel.cadenceMode !== "ad_hoc";

  async function switchCadence() {
    try {
      await api.patch(`/api/channels/${encodeURIComponent(channel.id)}`, { cadenceMode: scheduled ? "ad_hoc" : "scheduled" });
      await onRefresh();
      onNotify("success", scheduled ? `${channel.name} now posts when you choose.` : `${channel.name} now posts on a schedule.`);
    } catch (error) {
      onNotify("error", failure(error));
    }
  }

  function openAddress(e: FormEvent) {
    e.preventDefault();
    const url = normalizeUrlInput(address);
    if (url) void actions.connect(channel.id, undefined, url);
  }

  const row = ({ account, waiting }: (typeof accounts)[number]) => {
    const name = platformName(account.platform);
    const state = accountState(account, name);
    return (
      <li key={account.id} className="flex flex-wrap items-center gap-x-2">
        <button
          type="button"
          onClick={() => onOpenAccount(account)}
          className="vsp-transition -mx-2 flex min-h-11 min-w-56 flex-1 items-start gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-[var(--bg-hover)]"
        >
          <PlatformIcon platformId={account.platform} size="sm" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm break-words text-[var(--text-primary)]">
              <span className="font-semibold">{name}</span> <span className="text-[var(--text-secondary)]">{account.handle}</span>
            </span>
            <span className="block text-xs">
              {account.enabled ? (
                <>
                  <span className={`font-semibold ${TONE_CLASS[state.tone]}`}>{state.tone === "ok" ? "Signed in" : state.text}</span>
                  <span className="text-[var(--text-muted)]">
                    {account.lastCheckedAt ? `, checked ${formatRelativeTime(account.lastCheckedAt).toLowerCase()}` : ""}
                  </span>
                </>
              ) : (
                <span className="text-[var(--text-muted)]">Switched off. {state.text}.</span>
              )}
            </span>
            {!account.enabled && waiting > 0 && (
              <span className="block text-xs font-semibold text-[var(--text-warning)]">{waitingText(waiting)} for it</span>
            )}
          </span>
          <Settings2 className="mt-1 h-4 w-4 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          <span className="sr-only">Open account</span>
        </button>
        {account.enabled && state.tone !== "ok" && (
          <button
            type="button"
            className="vsp-button"
            disabled={actions.busy === `connect ${channel.id} ${account.platform}`}
            onClick={() => void actions.connect(channel.id, account.platform)}
          >
            <Link2 className="h-4 w-4" aria-hidden="true" />
            Sign in
          </button>
        )}
      </li>
    );
  };

  const checking = actions.busy === `check ${channel.id} `;

  return (
    <section aria-labelledby={`channel-${channel.id}`} className="vsp-card min-w-0 space-y-3 p-4 sm:p-5">
      <header className="space-y-2">
        <div>
          <h2 id={`channel-${channel.id}`} className="text-base font-semibold break-words text-[var(--text-primary)]">
            {channel.name}
          </h2>
          <p className="text-xs text-[var(--text-muted)]">
            {scheduled ? `Posts every day at ${formatTime12h(channel.defaultPostTime)}, ${channel.timezone}` : `Posts when you choose, ${channel.timezone}`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="vsp-button" onClick={onAddAccount}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add account
          </button>
          <button type="button" className="vsp-button" disabled={checking} onClick={() => void actions.check(channel.id)}>
            <RefreshCw className={`h-4 w-4 ${checking ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
            {checking ? "Checking" : "Check sign-ins"}
          </button>
        </div>
      </header>

      {on.length > 0 ? (
        <ul aria-label="Accounts that are on" className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
          {on.map(row)}
        </ul>
      ) : (
        <p className="border-t border-[var(--border-subtle)] pt-3 text-sm text-[var(--text-secondary)]">
          No account is on, so nothing goes out for this channel.
        </p>
      )}

      {off.length > 0 && (
        <div className="border-t border-[var(--border-subtle)] pt-3">
          <h3 className="text-[13px] font-semibold text-[var(--text-secondary)]">Switched off</h3>
          <ul className="divide-y divide-[var(--border-subtle)]">{off.map(row)}</ul>
        </div>
      )}

      {fresh.length > 0 && (
        <div className="border-t border-[var(--border-subtle)] pt-3">
          <h3 className="text-[13px] font-semibold text-[var(--text-secondary)]">Not connected</h3>
          <ul className="mt-2 flex flex-wrap gap-2">
            {fresh.map(({ account }) => (
              <li key={account.id}>
                <button type="button" className="vsp-button" onClick={() => onOpenAccount(account)}>
                  <PlatformIcon platformId={account.platform} size="xs" />
                  {platformName(account.platform)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <details className="vsp-details border-t border-[var(--border-subtle)] pt-2">
        <summary className="vsp-tap py-1 text-[13px] text-[var(--text-secondary)]">Channel settings</summary>
        <div className="space-y-3 pt-2">
          <button type="button" className="vsp-button" onClick={() => void switchCadence()}>
            {scheduled ? "Post only when I choose" : "Post on a schedule"}
          </button>
          <ChannelClock channel={channel} onNotify={onNotify} onRefresh={onRefresh} />
          <form onSubmit={openAddress} className="flex flex-wrap gap-2">
            <input
              aria-label={`Web address to open in the browser of ${channel.name}`}
              className="vsp-input vsp-field min-w-48 !w-auto flex-1"
              placeholder="Open any page in this channel's browser"
              value={address}
              onChange={e => setAddress(e.target.value)}
            />
            <button type="submit" className="vsp-button" disabled={!address.trim()}>
              Open
            </button>
          </form>
          <div className="flex flex-wrap">
            <DeleteButton
              label="Delete channel"
              title={`Delete ${channel.name}?`}
              description="Vespera removes its accounts, posts, comments and notes, including posts that have not gone out. Videos that are on the platforms stay there. This cannot be undone."
              confirmLabel="Delete channel"
              doneMessage={`${channel.name} deleted.`}
              className="vsp-button text-[var(--text-danger)]"
              onNotify={onNotify}
              onDelete={async () => {
                await api.del(`/api/channels/${encodeURIComponent(channel.id)}`);
                await onRefresh();
              }}
            >
              Delete channel
            </DeleteButton>
          </div>
        </div>
      </details>
    </section>
  );
}
