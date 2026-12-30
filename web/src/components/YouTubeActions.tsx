import { Trash2, Upload } from "lucide-react";
import { useId, useState } from "react";
import { usePauseAfterChange } from "../doubleClick";
import { formatDate } from "../format";
import type { PublishJob } from "../types";
import { closeQuestion, ConfirmQuestion } from "./ConfirmQuestion";

interface Props {
  job: PublishJob;
  /** Something else is running. */
  busy: boolean;
  file: File | null;
  onPickFile: (file: File | null) => void;
  /** Percent while the new video uploads, null before and after. */
  uploaded: number | null;
  running: "replace" | "remoteDelete" | null;
  onReplace: (deleteOld: boolean) => Promise<void>;
  onDelete: () => Promise<void>;
  onFocusLost: () => void;
}

/** Changes to a video that YouTube already has. Both change what the public sees, so both ask first. */
export function YouTubeActions({ job, busy, file, onPickFile, uploaded, running, onReplace, onDelete, onFocusLost }: Props) {
  const [deleteOld, setDeleteOld] = useState(false);
  const [question, setQuestion] = useState<{ about: "replace" | "delete"; askedAt: number } | null>(null);
  const id = useId();
  const fileId = `${id}-file`;
  usePauseAfterChange(question ? `${question.about} ${question.askedAt}` : "");

  if (job.platform !== "youtube") return null;

  if (job.payload.remoteDeletedAt) {
    return (
      <div className="vsp-subcard rounded-xl px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
        <span className="font-semibold text-[var(--text-primary)]">Deleted from YouTube</span>
        <span className="tabular-nums text-[var(--text-muted)]">
          {" · "}
          {formatDate(job.payload.remoteDeletedAt)}
          {job.payload.deletedRemoteId ? ` (${job.payload.deletedRemoteId})` : ""}
        </span>
        {job.payload.replacedByRemoteId && (
          <div className="mt-1 text-[var(--text-muted)]">
            Replaced by{" "}
            <a
              href={`https://youtu.be/${job.payload.replacedByRemoteId}`}
              target="_blank"
              rel="noreferrer"
              className="font-medium text-[var(--accent-text)] hover:underline"
            >
              https://youtu.be/{job.payload.replacedByRemoteId}
            </a>
          </div>
        )}
      </div>
    );
  }

  if (!job.remoteId || (job.status !== "published" && job.status !== "scheduled")) return null;

  const ask = (about: "replace" | "delete") => setQuestion({ about, askedAt: performance.now() });
  const close = (about: "replace" | "delete") => closeQuestion(() => setQuestion(null), `${id}-${about}`, onFocusLost);

  return (
    <section aria-label="YouTube live actions" className="vsp-subcard space-y-3 rounded-xl p-3.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">YouTube live actions</h3>
        <span className="text-xs tabular-nums text-[var(--text-muted)]">{job.remoteId}</span>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium text-[var(--text-secondary)]">Safe upload-first replace</p>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={fileId} className="vsp-button min-w-0 max-w-full cursor-pointer has-focus-visible:outline-2 has-focus-visible:outline-[var(--accent-text)]">
            <Upload className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
            <span className="max-w-[180px] truncate">{file ? file.name : "Choose replacement video"}</span>
            <input
              id={fileId}
              type="file"
              accept=".mp4,.mov,.webm,.m4v"
              className="sr-only"
              disabled={busy}
              onChange={e => onPickFile(e.target.files?.[0] ?? null)}
            />
          </label>
          <button type="button" id={`${id}-replace`} disabled={busy || !file} onClick={() => ask("replace")} className="vsp-button-primary">
            {running === "replace" ? (uploaded !== null && uploaded < 100 ? `Uploading ${uploaded}%` : "Replacing...") : "Upload & Replace"}
          </button>
        </div>
        <label className="vsp-check">
          <input type="checkbox" checked={deleteOld} disabled={busy} onChange={e => setDeleteOld(e.target.checked)} />
          Delete the previous YouTube video after the new one is up
        </label>
      </div>

      {question?.about === "replace" && (
        <ConfirmQuestion
          key={question.askedAt}
          title={deleteOld ? "Publish a new video and delete the old one?" : "Publish a new video?"}
          confirmLabel={deleteOld ? "Publish and delete" : "Publish new video"}
          keepLabel="Do nothing"
          keepFirst
          isDanger={deleteOld}
          busy={busy}
          askedAt={question.askedAt}
          onConfirm={() => void onReplace(deleteOld).then(() => close("replace"))}
          onKeep={() => close("replace")}
        >
          {deleteOld
            ? `${file?.name} goes up on YouTube as a new video. Once that works, ${job.remoteId} is deleted from YouTube for good, with its views and comments.`
            : `${file?.name} goes up on YouTube as a new video. ${job.remoteId} stays online as it is.`}
        </ConfirmQuestion>
      )}

      <div className="border-t border-[var(--border-subtle)] pt-2.5">
        {question?.about === "delete" ? (
          <ConfirmQuestion
            key={question.askedAt}
            title="Delete this video from YouTube?"
            confirmLabel={running === "remoteDelete" ? "Deleting..." : "Delete from YouTube"}
            keepLabel="Keep video"
            keepFirst
            isDanger
            busy={busy}
            askedAt={question.askedAt}
            onConfirm={() => void onDelete().then(() => close("delete"))}
            onKeep={() => close("delete")}
          >
            {`${job.remoteId} is deleted from YouTube for good, with its views and comments. This cannot be undone.`}
          </ConfirmQuestion>
        ) : (
          <button type="button" id={`${id}-delete`} disabled={busy} onClick={() => ask("delete")} className="vsp-button text-[var(--text-danger)]">
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Delete from YouTube
          </button>
        )}
      </div>
    </section>
  );
}
