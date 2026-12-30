import type { LucideIcon } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { EmptyState } from "../EmptyState";

interface Props {
  title: string;
  about: ReactNode;
  onSubmit: (e: FormEvent) => void;
  saving: boolean;
  submitLabel: string;
  /** The fields of the form that adds one. */
  fields: ReactNode;
  icon: LucideIcon;
  emptyTitle: string;
  count: number;
  /** One `li` for each. */
  children: ReactNode;
}

/** A short form to add one, next to the list of what there is. */
export function ListPage({ title, about, onSubmit, saving, submitLabel, fields, icon, emptyTitle, count, children }: Props) {
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(18rem,26rem)_minmax(0,1fr)]">
      <form onSubmit={onSubmit} className="vsp-card space-y-3 p-5">
        <div>
          <h2 className="text-base font-semibold text-[var(--text-primary)]">{title}</h2>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">{about}</p>
        </div>
        {fields}
        <button type="submit" className="vsp-button-primary" disabled={saving}>
          {saving ? "Saving" : submitLabel}
        </button>
      </form>
      {count === 0 ? (
        <EmptyState icon={icon} title={emptyTitle} className="vsp-card" />
      ) : (
        <ul className="vsp-card divide-y divide-[var(--border-subtle)] px-5">{children}</ul>
      )}
    </div>
  );
}
