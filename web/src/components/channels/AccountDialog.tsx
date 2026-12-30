import { ExternalLink, Link2, RefreshCw } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api } from "../../api";
import { formatCompact, formatRelativeTime } from "../../format";
import type { ChannelConfig, ChannelConnection, ChannelPlatformAnalytics } from "../../types";
import { DeleteButton } from "../DeleteButton";
import { Dialog } from "../Dialog";
import { Field } from "../Field";
import { PlatformIcon } from "../PlatformIcon";
import type { NotifyFn } from "../ToastStack";
import { accountState, TONE_CLASS, usesOfficialApi, waitingText } from "./accounts";
import { accountUrl, type ChannelActions } from "./useChannelActions";

interface Props {
  channel: ChannelConfig;
  account: ChannelConnection;
  platformName: string;
  numbers?: ChannelPlatformAnalytics;
  waiting: number;
  actions: ChannelActions;
  onClose: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const signInKind = (account: ChannelConnection) =>
  usesOfficialApi(account)
    ? "the platform's official API"
    : account.authMethod === "cookie_sync"
      ? "copied cookies, which run out sooner. Sign in here to make it last"
      : "a browser window in Vespera";

/** Everything about one account, including switching it off and removing it. */
export function AccountDialog({ channel, account, platformName, numbers, waiting, actions, onClose, onNotify, onRefresh }: Props) {
  const [handle, setHandle] = useState(account.handle);
  const state = accountState(account, platformName);
  const youtubeId = typeof account.metadata?.youtubeChannelId === "string" ? account.metadata.youtubeChannelId : "";
  const connecting = actions.busy === `connect ${channel.id} ${account.platform}`;
  const checking = actions.busy === `check ${channel.id} ${account.platform}`;

  function save(e: FormEvent) {
    e.preventDefault();
    const next = handle.trim();
    if (next && next !== account.handle) void actions.rename(account, next);
  }

  return (
    <Dialog title={`${platformName} for ${channel.name}`} placement="right" onClose={onClose}>
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <PlatformIcon platformId={account.platform} size="md" />
          <div className="min-w-0">
            <p className={`text-sm font-semibold break-words ${account.enabled ? TONE_CLASS[state.tone] : "text-[var(--text-secondary)]"}`}>
              {account.enabled ? state.text : `Switched off. ${state.text}.`}
            </p>
            <p className="text-xs text-[var(--text-muted)]">
              {account.lastCheckedAt ? `Checked ${formatRelativeTime(account.lastCheckedAt).toLowerCase()}` : "Never checked"}
            </p>
          </div>
        </div>

        {state.advice && <p className="text-sm text-[var(--text-secondary)]">{state.advice}</p>}
        {account.sessionNote && (
          <p className="text-xs break-words text-[var(--text-muted)]">Last message: {account.sessionNote}</p>
        )}
        {!account.enabled && waiting > 0 && (
          <p className="text-sm font-semibold text-[var(--text-warning)]">
            {waitingText(waiting)} for this account. None goes out while it is off. If you switch it on, posts whose time has
            passed go on hold first.
          </p>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={state.tone === "action" ? "vsp-button-primary" : "vsp-button"}
            disabled={connecting}
            onClick={() => void actions.connect(channel.id, account.platform)}
          >
            <Link2 className="h-4 w-4" aria-hidden="true" />
            Sign in
          </button>
          <button type="button" className="vsp-button" disabled={checking} onClick={() => void actions.check(channel.id, account.platform)}>
            <RefreshCw className={`h-4 w-4 ${checking ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
            {checking ? "Checking" : "Check now"}
          </button>
          <button
            type="button"
            className="vsp-button"
            disabled={actions.busy === `switch ${account.id}`}
            onClick={() => void actions.setEnabled(account, !account.enabled)}
          >
            {account.enabled ? "Switch off" : "Switch on"}
          </button>
        </div>

        <dl className="space-y-1 text-[13px]">
          <div className="flex gap-2">
            <dt className="text-[var(--text-muted)]">Signs in with</dt>
            <dd className="min-w-0 text-[var(--text-secondary)]">{signInKind(account)}</dd>
          </div>
          {numbers && (
            <div className="flex gap-2">
              <dt className="text-[var(--text-muted)]">So far</dt>
              <dd className="tabular-nums text-[var(--text-secondary)]">
                {formatCompact(numbers.followers)} followers, {formatCompact(numbers.views)} views
              </dd>
            </div>
          )}
          {youtubeId && (
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-[var(--text-muted)]">YouTube channel ID</dt>
              <dd className="min-w-0 break-all text-[var(--text-secondary)]">{youtubeId}</dd>
            </div>
          )}
        </dl>

        <form onSubmit={save} className="flex flex-wrap items-end gap-2">
          <Field label="Account name" className="min-w-48 flex-1">
            {control => (
              <input {...control} required className="vsp-input vsp-field" value={handle} onChange={e => setHandle(e.target.value)} />
            )}
          </Field>
          <button type="submit" className="vsp-button" disabled={!handle.trim() || handle.trim() === account.handle}>
            Save name
          </button>
        </form>

        {account.evidenceFile && (
          <a className="vsp-button" href={`/api/evidence/${account.evidenceFile}`} target="_blank" rel="noreferrer">
            See the picture from the last check
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
          </a>
        )}

        <div className="flex flex-wrap border-t border-[var(--border-subtle)] pt-4">
          <DeleteButton
            label="Remove account"
            title={`Remove ${platformName} from ${channel.name}?`}
            description={
              waiting > 0
                ? `${waitingText(waiting)} for it and will not go out.`
                : "Vespera no longer posts or reads anything there. The account itself stays."
            }
            confirmLabel="Remove account"
            doneMessage={`${platformName} removed from ${channel.name}.`}
            className="vsp-button text-[var(--text-danger)]"
            onNotify={onNotify}
            onDelete={async () => {
              await api.del(accountUrl(account));
              onClose();
              await onRefresh();
            }}
          >
            Remove account
          </DeleteButton>
        </div>
      </div>
    </Dialog>
  );
}
