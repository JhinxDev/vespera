import { TriangleAlert } from "lucide-react";
import { jobStatusLabel, statusDotClass } from "../../jobGroups";
import type { PlatformDefinition, PublishJob } from "../../types";
import { PlatformIcon } from "../PlatformIcon";

const STOPPED = new Set(["failed", "needs_login", "needs_human_action"]);

interface PlatformStatesProps {
  posts: PublishJob[];
  platformById: ReadonlyMap<string, PlatformDefinition>;
  /** Posts whose account is switched off. */
  paused?: PublishJob[];
  /** Ids of published posts that their platform does not list. */
  missing?: ReadonlySet<string>;
  onOpen: (job: PublishJob) => void;
}

/** One button per platform of a video. The mark on it says where that post stands, and it opens the post. */
export function PlatformStates({ posts, platformById, paused = [], missing, onOpen }: PlatformStatesProps) {
  return (
    <span className="inline-flex flex-wrap items-center">
      {posts.map(job => {
        const platform = platformById.get(job.platform);
        const isPaused = paused.includes(job);
        const isMissing = job.status === "published" && missing?.has(job.id);
        const state = isPaused ? "paused" : isMissing ? "not on the platform" : jobStatusLabel(job.status);
        const name = `${platform?.name ?? job.platform}: ${state}`;
        return (
          <button
            key={job.id}
            type="button"
            aria-label={name}
            title={name}
            onClick={event => {
              event.stopPropagation();
              onOpen(job);
            }}
            className="vsp-icon-button"
          >
            <span className="relative inline-flex">
              <span className={`inline-flex ${isPaused || job.status === "cancelled" ? "opacity-40 grayscale" : ""}`}>
                <PlatformIcon platformId={job.platform} platform={platform} size="xs" />
              </span>
              {isMissing || (!isPaused && STOPPED.has(job.status)) ? (
                <TriangleAlert
                  aria-hidden="true"
                  className={`absolute -right-2 -bottom-1.5 h-3.5 w-3.5 fill-[var(--bg-surface)] ${
                    isMissing ? "text-[var(--text-warning)]" : "text-[var(--text-danger)]"
                  }`}
                />
              ) : (
                <span
                  aria-hidden="true"
                  className={`absolute -right-1 -bottom-1 h-2 w-2 rounded-full ring-2 ring-[var(--bg-surface)] ${
                    isPaused ? "bg-zinc-500" : statusDotClass(job.status)
                  }`}
                />
              )}
            </span>
          </button>
        );
      })}
    </span>
  );
}
