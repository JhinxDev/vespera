import { useState } from "react";
import { usePauseAfterChange } from "../../doubleClick";
import type { PublishJob } from "../../types";
import { closeQuestion, ConfirmQuestion } from "../ConfirmQuestion";
import type { NotifyFn } from "../ToastStack";
import { setBackToDraft } from "./draft";

interface NotOnPlatformProps {
  job: PublishJob;
  platformName: string;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

/** For a post that is published here but not listed by its platform, with the way back to draft. */
export function NotOnPlatform({ job, platformName, onNotify, onRefresh }: NotOnPlatformProps) {
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  usePauseAfterChange(askedAt === null ? "" : String(askedAt));
  const askId = `draft-${job.id}`;
  const close = () => closeQuestion(() => setAskedAt(null), askId, () => document.querySelector("main")?.focus());

  async function apply() {
    setBusy(true);
    try {
      await setBackToDraft(job.id);
      await onRefresh();
      onNotify("success", `The ${platformName} post is a draft again.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setAskedAt(null);
    }
  }

  return (
    <div onClick={event => event.stopPropagation()} className="mt-1 cursor-default">
      {askedAt === null ? (
        <p className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-warning)]">
          Not found on {platformName}.
          <button
            type="button"
            id={askId}
            onClick={() => setAskedAt(performance.now())}
            className="vsp-tap font-semibold underline underline-offset-2"
          >
            Back to draft
          </button>
        </p>
      ) : (
        <ConfirmQuestion
          title="Set this post back to draft?"
          confirmLabel={busy ? "Saving..." : "Set to draft"}
          keepLabel="Leave it"
          busy={busy}
          askedAt={askedAt}
          onConfirm={() => void apply()}
          onKeep={close}
        >
          {platformName} does not list it. As a draft it can be checked and planned again. Nothing is published.
        </ConfirmQuestion>
      )}
    </div>
  );
}
