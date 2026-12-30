import { Film } from "lucide-react";
import { useState } from "react";

/** The widths the server makes. */
const serverWidth = (px: number) => (px <= 96 ? 96 : px <= 192 ? 192 : 480);

interface ThumbProps {
  /** Id of the post. */
  jobId: string;
  /** Pass false when the post has no cover, so no request is made. */
  hasImage?: boolean;
  /** Size on screen in CSS pixels; the box keeps it, so nothing moves when the image arrives. */
  width: number;
  height: number;
  /** Leave empty when the title stands next to the image. */
  alt?: string;
  className?: string;
}

/**
 * A small cover image of a post, loaded when it comes into view.
 *
 *     <Thumb jobId={job.id} hasImage={Boolean(job.coverPath)} width={36} height={64} />
 */
export function Thumb({ jobId, hasImage = true, width, height, alt = "", className = "" }: ThumbProps) {
  const [failedId, setFailedId] = useState<string | null>(null);
  const src = (w: number) => `/api/media/thumb/${encodeURIComponent(jobId)}?w=${w}`;
  const shown = hasImage && failedId !== jobId;
  return (
    <span
      style={{ width, height }}
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] ${className}`}
    >
      {shown ? (
        <img
          src={src(serverWidth(width))}
          srcSet={`${src(serverWidth(width))} 1x, ${src(serverWidth(width * 2))} 2x`}
          width={width}
          height={height}
          loading="lazy"
          decoding="async"
          alt={alt}
          onError={() => setFailedId(jobId)}
          className="h-full w-full object-cover"
        />
      ) : (
        <Film className="h-4 w-4 text-[var(--text-muted)]" aria-hidden={alt ? undefined : true} aria-label={alt || undefined} />
      )}
    </span>
  );
}
