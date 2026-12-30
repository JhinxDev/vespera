import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import type { AttentionAction, AttentionItem } from "./attention";

const TONES = {
  danger: { icon: CircleAlert, color: "text-[var(--text-danger)]", label: "Urgent" },
  warning: { icon: TriangleAlert, color: "text-[var(--text-warning)]", label: "Warning" },
  quiet: { icon: Info, color: "text-[var(--text-muted)]", label: "Note" },
} as const;

interface AttentionStripProps {
  items: AttentionItem[];
  /** The id of the line whose action is running. */
  busyId: string | null;
  onAct: (itemId: string, action: AttentionAction) => void;
}

/** One line per thing that needs a person. Nothing at all when all is well. */
export function AttentionStrip({ items, busyId, onAct }: AttentionStripProps) {
  if (items.length === 0) return null;
  return (
    <section aria-label="Needs you" className="vsp-card @container">
      <ul className="grid grid-cols-1 gap-x-6 py-1 @4xl:grid-cols-2 @[100rem]:grid-cols-3">
        {items.map(item => {
          const tone = TONES[item.tone];
          return (
            // The icon, the first line of text and the middle of the button stand on one line.
            <li key={item.id} className="grid grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-2.5 px-3 py-1">
              <tone.icon
                aria-label={tone.label}
                className={`mt-2.5 h-4 w-4 pointer-coarse:mt-3.5 ${tone.color}`}
              />
              <div className="min-w-0 pt-2 pb-1 pointer-coarse:pt-3">
                <p
                  className={`text-sm break-words ${
                    item.tone === "quiet" ? "text-[var(--text-secondary)]" : "font-medium text-[var(--text-primary)]"
                  }`}
                >
                  {item.text}
                </p>
                {item.detail && <p className="text-xs break-words text-[var(--text-muted)]">{item.detail}</p>}
              </div>
              {item.action && (
                <button
                  type="button"
                  disabled={busyId === item.id}
                  onClick={() => item.action && onAct(item.id, item.action)}
                  className="vsp-button max-sm:!px-2.5"
                >
                  {item.action.label}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
