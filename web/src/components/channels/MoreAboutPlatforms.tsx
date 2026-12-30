import { Copy, Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../../api";
import type { BootstrapPayload } from "../../types";
import { copyText } from "../automations/copyText";
import { DeleteButton } from "../DeleteButton";
import { PlatformIcon } from "../PlatformIcon";
import type { NotifyFn } from "../ToastStack";
import { CustomPlatformDialog } from "./CustomPlatformDialog";

interface Props {
  data: BootstrapPayload;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

/** What is rarely needed: the other platforms, official APIs and signing in from another computer. */
export function MoreAboutPlatforms({ data, onNotify, onRefresh }: Props) {
  const [adding, setAdding] = useState(false);
  const own = data.platforms.filter(p => !p.builtIn);
  const apis: Array<[string, boolean | undefined, string?]> = [
    ["YouTube", data.oauth?.youtubeConfigured],
    ["Reddit", data.oauth?.redditConfigured],
    ["Instagram", data.oauth?.instagramConfigured, "/api/oauth/instagram/callback"],
    ["Threads", data.oauth?.threadsConfigured, "/api/oauth/threads/callback"],
  ];

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <details className="vsp-details vsp-card px-4 py-2 sm:px-5">
        <summary className="vsp-tap py-2 text-sm font-semibold text-[var(--text-primary)]">
          Platforms ({data.platforms.length})
        </summary>
        <div className="space-y-3 pb-3">
          <ul className="flex flex-wrap gap-x-4 gap-y-2">
            {data.platforms.map(platform => (
              <li key={platform.id} className="flex items-center gap-2 text-[13px] text-[var(--text-secondary)]">
                <PlatformIcon platformId={platform.id} platform={platform} size="xs" />
                {platform.name}
              </li>
            ))}
          </ul>
          {own.length > 0 && (
            <ul aria-label="Your own platforms" className="divide-y divide-[var(--border-subtle)]">
              {own.map(platform => (
                <li key={platform.id} className="flex flex-wrap items-center gap-2 py-1">
                  <span className="text-[13px] text-[var(--text-primary)]">{platform.name}</span>
                  <DeleteButton
                    label={`Delete ${platform.name}`}
                    title={`Delete ${platform.name}?`}
                    description="It is no longer offered when you add an account."
                    confirmLabel="Delete platform"
                    doneMessage={`${platform.name} deleted.`}
                    onNotify={onNotify}
                    onDelete={async () => {
                      await api.del(`/api/platforms/${encodeURIComponent(platform.id)}`);
                      await onRefresh();
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="vsp-button" onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add your own platform
          </button>
        </div>
      </details>

      <details className="vsp-details vsp-card px-4 py-2 sm:px-5">
        <summary className="vsp-tap py-2 text-sm font-semibold text-[var(--text-primary)]">Other ways to sign in</summary>
        <div className="space-y-3 pb-3 text-[13px] text-[var(--text-secondary)]">
          <p>Sign in on an account above. A browser window opens in Vespera and keeps you signed in.</p>
          <ul className="space-y-1">
            {apis.map(([name, ready, callback]) => (
              <li key={name} className="flex flex-wrap items-center gap-2">
                <span>
                  {name} official API: {ready ? "set up on the server" : "not set up on the server"}
                </span>
                {callback && (
                  <button
                    type="button"
                    className="vsp-button"
                    onClick={() => void copyText(`${window.location.origin}${callback}`, onNotify, `${name} callback address copied.`)}
                  >
                    <Copy className="h-4 w-4" aria-hidden="true" />
                    Copy callback address
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p>You can also sign in on your own computer and send the sign-in to the server.</p>
          <pre className="overflow-x-auto rounded-lg bg-[var(--bg-elevated)] p-3 text-xs">
            <code>npm run sync-sessions -- &lt;channel&gt; &lt;platform&gt;</code>
          </pre>
          <a className="vsp-button" href="/connect">
            Open the sign-in page
          </a>
        </div>
      </details>

      {adding && <CustomPlatformDialog onClose={() => setAdding(false)} onNotify={onNotify} onRefresh={onRefresh} />}
    </div>
  );
}
