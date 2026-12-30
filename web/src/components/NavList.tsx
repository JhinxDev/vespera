import { NAV_ITEMS, type NavView } from "../routing";

export type NavBadges = Partial<Record<NavView, number>>;

const SECTIONS = ["MAIN MENU", "CHANNELS", "SYSTEM"] as const;

interface NavListProps {
  view: NavView;
  badges: NavBadges;
  /** Only icons, for the narrow sidebar. */
  collapsed?: boolean;
  onNavigate: (view: NavView) => void;
  /** The pointer or the keyboard is on an entry, so its page can load ahead. */
  onIntent: (view: NavView) => void;
}

/** The pages of the app, in the sidebar and in the phone menu. */
export function NavList({ view, badges, collapsed = false, onNavigate, onIntent }: NavListProps) {
  return (
    <nav aria-label="Pages" className="space-y-3.5">
      {SECTIONS.map(section => (
        <div key={section} className="space-y-1">
          {!collapsed && (
            <p className="px-2.5 pb-0.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">{section}</p>
          )}
          {NAV_ITEMS.filter(item => item.section === section).map(item => {
            const Icon = item.icon;
            const active = view === item.id;
            const count = badges[item.id] ?? 0;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                onPointerEnter={() => onIntent(item.id)}
                onFocus={() => onIntent(item.id)}
                title={collapsed ? item.label : undefined}
                aria-label={collapsed ? `${item.label}${count > 0 ? `, ${count}` : ""}` : undefined}
                aria-current={active ? "page" : undefined}
                className={`vsp-transition vsp-tap relative flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-[13.5px] ${
                  collapsed ? "justify-center px-0" : ""
                } ${
                  active
                    ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent-text)]"
                    : "font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                {active && !collapsed && (
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-r bg-[var(--accent-primary)]" />
                )}
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                {!collapsed && <span className="flex-1 truncate text-left">{item.label}</span>}
                {!collapsed && count > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-xs font-semibold tabular-nums leading-none ${
                      item.id === "comments"
                        ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                        : "bg-rose-500/20 text-[var(--text-danger)]"
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
