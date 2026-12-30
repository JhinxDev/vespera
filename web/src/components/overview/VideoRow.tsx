import type { ReactNode } from "react";
import type { VideoGroup } from "../../jobGroups";
import type { PublishJob } from "../../types";
import { Thumb } from "../Thumb";

interface VideoRowProps {
  group: VideoGroup;
  /** The post that a tap on the row opens. */
  job: PublishJob;
  onOpen: (job: PublishJob) => void;
  /** The line under the title. */
  detail: ReactNode;
  /** Platform marks and states, beside or below the text. */
  children: ReactNode;
  /** For a video that does not go out. */
  muted?: boolean;
}

/** One video as a row of the overview lists. */
export function VideoRow({ group, job, onOpen, detail, children, muted }: VideoRowProps) {
  const cover = group.activeJobs.find(other => other.coverPath) ?? job;
  return (
    <li className="@container">
      <div
        onClick={() => onOpen(job)}
        className="vsp-transition flex cursor-pointer items-start gap-2.5 px-3 py-2 hover:bg-[var(--bg-hover)]"
      >
        <Thumb jobId={cover.id} hasImage={Boolean(cover.coverPath)} width={32} height={56} className={muted ? "opacity-50" : ""} />
        <div className="flex min-w-0 flex-1 flex-col gap-1 @xl:flex-row @xl:items-center @xl:gap-3">
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={event => {
                event.stopPropagation();
                onOpen(job);
              }}
              className={`line-clamp-2 text-left text-sm font-semibold break-words pointer-coarse:min-h-11 ${
                muted ? "text-[var(--text-muted)]" : "text-[var(--text-primary)]"
              }`}
            >
              {group.title}
            </button>
            <p className="mt-0.5 text-xs tabular-nums text-[var(--text-muted)]">{detail}</p>
          </div>
          <div onClick={event => event.stopPropagation()} className="flex cursor-default flex-wrap items-center gap-2">
            {children}
          </div>
        </div>
      </div>
    </li>
  );
}
