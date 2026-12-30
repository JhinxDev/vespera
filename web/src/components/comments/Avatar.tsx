import { useState } from "react";

/** The viewer's picture, or their first letter when there is none or it no longer loads. */
export function Avatar({ name, url, className = "h-9 w-9" }: { name: string; url: string; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (url && broken !== url) {
    return (
      <img
        src={url}
        alt=""
        onError={() => setBroken(url)}
        referrerPolicy="no-referrer"
        className={`shrink-0 rounded-full border border-[var(--border-subtle)] object-cover ${className}`}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] text-sm font-semibold text-[var(--text-secondary)] ${className}`}
    >
      {name.replace(/^(@|u\/)+/, "").slice(0, 1).toUpperCase() || "?"}
    </span>
  );
}
