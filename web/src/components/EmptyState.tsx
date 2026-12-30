import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

interface EmptyStateProps {
  icon?: LucideIcon;
  title: string;
  /** One or two sentences: what would be here, and how to get it. */
  children?: ReactNode;
  /** A button that does that. */
  action?: ReactNode;
  className?: string;
}

/**
 * Says why a list is empty and what to do next.
 *
 *     <EmptyState icon={Layers} title="Nothing queued" action={<button onClick={onNewPost}>New Post</button>}>
 *       Schedule a video and it shows up here.
 *     </EmptyState>
 */
export function EmptyState({ icon: Icon, title, children, action, className = "" }: EmptyStateProps) {
  return (
    <div className={`flex flex-col items-center gap-2 px-4 py-10 text-center ${className}`}>
      {Icon && <Icon className="h-6 w-6 text-[var(--text-muted)]" aria-hidden="true" />}
      <p className="text-sm font-semibold text-[var(--text-primary)]">{title}</p>
      {children && <p className="max-w-[60ch] text-[13px] text-[var(--text-secondary)]">{children}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
