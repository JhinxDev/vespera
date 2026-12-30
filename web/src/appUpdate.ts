/**
 * After an update, an open tab still runs the old web app. It may talk to a newer server, and the parts it
 * loads later are gone. Then the page offers a reload instead of failing.
 */
import { createElement, useEffect, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";

let updated = false;
const listeners = new Set<() => void>();

export function reportNewVersion(): void {
  if (updated) return;
  updated = true;
  for (const listener of listeners) listener();
}

export function useNewVersion(): boolean {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => updated,
  );
}

export const isLoadError = (error: unknown) =>
  /dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(
    error instanceof Error ? error.message : String(error),
  );

/** A part that could not load means an update only when the server itself still answers. */
function checkServerAfterLoadError() {
  fetch("/", { method: "HEAD", cache: "no-store" })
    .then(res => res.ok && reportNewVersion())
    .catch(() => {});
}

window.addEventListener("vite:preloadError", checkServerAfterLoadError);

/**
 * A component in its own file that is loaded only when needed. `prefetch` loads it ahead, for example on
 * hover, and then it renders at once. Until it is there, `placeholder` stands in its place.
 *
 * This is not React.lazy, because React holds a finished part back for up to 300 ms after it showed a
 * placeholder. A dialog would open late although its code is already there.
 */
export function lazyPart<P extends object>(load: () => Promise<ComponentType<P>>) {
  let ready: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const fetchPart = () =>
    (pending ??= load().then(
      component => (ready = component),
      error => {
        pending = null;
        checkServerAfterLoadError();
        throw error;
      },
    ));

  type Loaded = { component: ComponentType<P> } | { error: unknown };

  function Part({ placeholder = null, ...props }: P & { placeholder?: ReactNode }) {
    const [loaded, setLoaded] = useState<Loaded | null>(() => (ready ? { component: ready } : null));
    useEffect(() => {
      if (loaded) return;
      let mounted = true;
      fetchPart().then(
        component => mounted && setLoaded({ component }),
        error => mounted && setLoaded({ error }),
      );
      return () => {
        mounted = false;
      };
    }, [loaded]);
    if (!loaded) return placeholder;
    // The error boundary around it shows what went wrong and offers a reload.
    if ("error" in loaded) throw loaded.error;
    return createElement(loaded.component, props as unknown as P);
  }

  return Object.assign(Part, { prefetch: () => void fetchPart().catch(() => {}) });
}
