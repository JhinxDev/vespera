import { Play } from "lucide-react";
import { useState } from "react";
import { api } from "../../api";
import { usePauseAfterChange } from "../../doubleClick";
import { closeQuestion, ConfirmQuestion } from "../ConfirmQuestion";
import type { NotifyFn } from "../ToastStack";

interface RunDueProps {
  due: number;
  /** Set while one channel is shown. The button still publishes for all of them, so it asks first. */
  channelName?: string;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

export function RunDue({ due, channelName, onNotify, onRefresh }: RunDueProps) {
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  usePauseAfterChange(askedAt === null ? "" : String(askedAt));
  const close = () => closeQuestion(() => setAskedAt(null), "run-due", () => document.querySelector("main")?.focus());

  async function run() {
    setBusy(true);
    try {
      const { ran = 0 } = await api.post<{ ran?: number }>("/api/scheduler", { runNow: true, dryRun: false });
      await onRefresh();
      onNotify("success", ran === 0 ? "No post was due." : ran === 1 ? "Ran 1 due post." : `Ran ${ran} due posts.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (askedAt !== null && channelName) {
    return (
      <div className="order-last w-full">
        <ConfirmQuestion
          title="Run due posts in all channels?"
          confirmLabel="Run all channels"
          keepLabel="Not now"
          busy={busy}
          askedAt={askedAt}
          onConfirm={() => void run().then(close)}
          onKeep={close}
        >
          This publishes every post that is due now, not only the ones of {channelName}.
        </ConfirmQuestion>
      </div>
    );
  }

  return (
    <button
      type="button"
      id="run-due"
      disabled={busy}
      onClick={() => (channelName ? setAskedAt(performance.now()) : void run())}
      className="vsp-button-primary"
    >
      <Play aria-hidden="true" className="h-3.5 w-3.5" />
      Run due posts{channelName && " in all channels"}
      {due > 0 && <span className="tabular-nums">({due})</span>}
    </button>
  );
}
