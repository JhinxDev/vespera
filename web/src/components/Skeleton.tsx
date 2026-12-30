/**
 * A placeholder block while something loads. Give it the size of what comes, so nothing jumps.
 *
 *     <Skeleton className="h-10 w-full" />
 */
export function Skeleton({ className = "" }: { className?: string }) {
  return <div aria-hidden="true" className={`vsp-skeleton rounded-lg ${className}`} />;
}
