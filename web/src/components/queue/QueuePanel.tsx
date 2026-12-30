import { ChevronRight, Layers } from "lucide-react";
import type { ReactNode } from "react";
import type { VideoGroup } from "../../jobGroups";
import { EmptyState } from "../EmptyState";

interface QueuePanelProps {
  heading: string;
  /** How many videos there are, also those that "Show all" still hides. */
  total: number;
  rows: VideoGroup[];
  selected: ReadonlySet<string>;
  note?: ReactNode;
  emptyTitle: string;
  footer?: ReactNode;
  /** Lets the rows run in two columns when there is room. */
  columns?: boolean;
  /** Set for a panel that can be folded away. */
  fold?: { open: boolean; onToggle: () => void };
  onToggleAll: (keys: string[]) => void;
  children: (group: VideoGroup) => ReactNode;
}

export function QueuePanel({
  heading,
  total,
  rows,
  selected,
  note,
  emptyTitle,
  footer,
  columns,
  fold,
  onToggleAll,
  children,
}: QueuePanelProps) {
  const open = fold?.open ?? true;
  const title = (
    <>
      {heading} <span className="tabular-nums font-normal text-[var(--text-muted)]">{total}</span>
    </>
  );
  return (
    <section className="vsp-card @container min-w-0" aria-label={heading}>
      <div
        className={`flex flex-wrap items-center gap-x-2 px-3 py-1.5 ${open ? "border-b border-[var(--border-subtle)]" : ""}`}
      >
        {open && (
          <label className="vsp-icon-button -ml-1.5 cursor-pointer">
            <input
              type="checkbox"
              aria-label={`Select all videos under ${heading}`}
              disabled={rows.length === 0}
              checked={rows.length > 0 && rows.every(row => selected.has(row.key))}
              onChange={() => onToggleAll(rows.map(row => row.key))}
              className="h-4 w-4 accent-[var(--accent-primary)]"
            />
          </label>
        )}
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">
          {fold ? (
            <button type="button" aria-expanded={open} onClick={fold.onToggle} className="vsp-tap inline-flex items-center gap-1.5">
              <ChevronRight aria-hidden="true" className={`h-4 w-4 shrink-0 ${open ? "rotate-90" : ""}`} />
              {title}
            </button>
          ) : (
            title
          )}
        </h2>
        {note && <span className="ml-auto text-xs tabular-nums text-[var(--text-muted)]">{note}</span>}
      </div>
      {open &&
        (rows.length === 0 ? (
          <EmptyState icon={Layers} title={emptyTitle} />
        ) : (
          <ul className={columns ? "@5xl:columns-2 @5xl:gap-0 @5xl:[column-rule:1px_solid_var(--border-subtle)]" : ""}>
            {rows.map(children)}
          </ul>
        ))}
      {open && footer && <div className="border-t border-[var(--border-subtle)] px-3 py-2 text-center">{footer}</div>}
    </section>
  );
}
