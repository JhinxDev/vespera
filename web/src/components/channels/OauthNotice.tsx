import { X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ChannelConfig } from "../../types";
import { readOauthReturn, withoutOauthReturn } from "./oauthReturn";

export function OauthNotice({ channels }: { channels: ChannelConfig[] }) {
  const [answer, setAnswer] = useState(() => readOauthReturn(window.location.search));

  useEffect(() => {
    const { pathname, search } = window.location;
    if (readOauthReturn(search)) window.history.replaceState(window.history.state, "", withoutOauthReturn(pathname, search));
  }, []);

  if (!answer) return null;
  const channel = channels.find(c => c.id === answer.channelId)?.name;
  return (
    <div
      role={answer.ok ? "status" : "alert"}
      className={`flex items-start gap-3 rounded-xl border bg-[var(--bg-surface)] px-4 py-3 ${
        answer.ok ? "border-[var(--status-green)]" : "border-[var(--status-rose)]"
      }`}
    >
      <div className="min-w-0 flex-1 text-sm">
        <p className={`font-semibold ${answer.ok ? "text-[var(--text-success)]" : "text-[var(--text-danger)]"}`}>
          {answer.ok ? `Signed in${channel ? ` for ${channel}` : ""}.` : "The sign-in did not work."}
        </p>
        {!answer.ok && (
          <>
            {answer.reason && <p className="mt-1 break-words text-[var(--text-secondary)]">The answer was: {answer.reason}</p>}
            <p className="mt-1 text-[var(--text-secondary)]">Open the account below and press Sign in to try again.</p>
          </>
        )}
      </div>
      <button type="button" className="vsp-icon-button" aria-label="Dismiss" onClick={() => setAnswer(null)}>
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
