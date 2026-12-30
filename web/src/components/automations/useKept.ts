import { useCallback, useSyncExternalStore } from "react";

const kept = new Map<string, unknown>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * State that is still there after a visit to another tab or page. A reload starts over.
 * An answer that arrives after the page was left still reaches it, also once the page is open again.
 * `initial` has to be the same value on every render.
 */
export function useKept<T>(key: string, initial: T): [T, (change: (previous: T) => T) => void] {
  const read = useCallback(() => (kept.has(key) ? (kept.get(key) as T) : initial), [key, initial]);
  const value = useSyncExternalStore(subscribe, read);
  const change = useCallback(
    (next: (previous: T) => T) => {
      kept.set(key, next(read()));
      for (const listener of listeners) listener();
    },
    [key, read],
  );
  return [value, change];
}
