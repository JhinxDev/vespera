import type { NavView } from "../routing";
import { Skeleton } from "./Skeleton";

/** Stands where a page will be, roughly in its shape, while its data or code is on the way. */
export function ViewSkeleton({ view }: { view: NavView }) {
  return (
    <div role="status" className="space-y-3">
      <span className="sr-only">Loading...</span>
      {view === "overview" ? (
        <>
          <Skeleton className="h-40" />
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
            <Skeleton className="h-96 xl:col-span-8" />
            <Skeleton className="h-96 xl:col-span-4" />
          </div>
        </>
      ) : (
        <>
          <Skeleton className="h-14" />
          <Skeleton className="h-[32rem]" />
        </>
      )}
    </div>
  );
}
