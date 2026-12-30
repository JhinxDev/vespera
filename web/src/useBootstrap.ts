import { useCallback, useEffect, useRef, useState } from "react";
import { fetchBootstrap, writeCount } from "./api";
import { reportNewVersion } from "./appUpdate";
import type { BootstrapPayload } from "./types";

/** How soon a manual refresh may finish, so the spinner does not just flicker. */
const SHORTEST_SPIN_MS = 280;

/**
 * Everything the app shows, kept up to date. A poll that finds nothing new changes no state, so nothing
 * renders again, except once after midnight.
 */
export function useBootstrap({ polls, onManualError }: { polls: boolean; onManualError: (message: string) => void }) {
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [justSynced, setJustSynced] = useState(false);
  /** When what is on screen last changed. */
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const errorRef = useRef<string | null>(null);
  /** The version of the data on screen, and how many writes had been sent when it was asked for. */
  const etagRef = useRef<{ tag: string; writes: number } | null>(null);
  const requestCountRef = useRef(0);
  const shownRequestRef = useRef(0);
  const versionRef = useRef<string | null>(null);
  const syncedTimerRef = useRef<number | null>(null);
  const dayRef = useRef(new Date().toDateString());
  const errorHandlerRef = useRef(onManualError);
  errorHandlerRef.current = onManualError;

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    const startMs = Date.now();
    const request = ++requestCountRef.current;
    const writes = writeCount();
    // After a write the whole answer is wanted again, whatever the server remembers about versions.
    const etag = etagRef.current?.writes === writes ? etagRef.current.tag : null;
    const showError = (message: string | null) => {
      if (errorRef.current === message) return;
      errorRef.current = message;
      setError(message);
    };
    try {
      const answer = await fetchBootstrap(etag);
      const elapsed = Date.now() - startMs;
      if (manual && elapsed < SHORTEST_SPIN_MS) {
        await new Promise(resolve => setTimeout(resolve, SHORTEST_SPIN_MS - elapsed));
      }
      // A slow older answer must not replace a newer one.
      if (request < shownRequestRef.current) return;
      shownRequestRef.current = request;
      showError(null);
      if (answer.changed) {
        etagRef.current = answer.etag ? { tag: answer.etag, writes } : null;
        setData(answer.data);
        setUpdatedAt(new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }));
        // A server with another version than the one this tab started with.
        if (versionRef.current && answer.data.version !== versionRef.current) reportNewVersion();
        versionRef.current ??= answer.data.version;
      } else if (dayRef.current !== new Date().toDateString()) {
        // The data is the same, but "Today" is another day now.
        setData(current => current && { ...current });
      }
      dayRef.current = new Date().toDateString();
      if (manual) {
        setJustSynced(true);
        if (syncedTimerRef.current) window.clearTimeout(syncedTimerRef.current);
        syncedTimerRef.current = window.setTimeout(() => setJustSynced(false), 1800);
      }
    } catch (err) {
      if (request < shownRequestRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      showError(message);
      if (manual) errorHandlerRef.current(`Refresh failed: ${message}`);
    } finally {
      if (manual) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    return () => {
      if (syncedTimerRef.current) window.clearTimeout(syncedTimerRef.current);
    };
  }, [load]);

  const busy = Boolean(data?.scheduler?.running || data?.jobs.some(j => j.status === "running"));

  useEffect(() => {
    if (!polls) return;
    const id = window.setInterval(
      () => {
        if (document.visibilityState === "visible") void load(false);
      },
      busy ? 5_000 : 30_000,
    );
    return () => window.clearInterval(id);
  }, [polls, busy, load]);

  // Coming back to the tab, or back online, should not wait for the next poll.
  useEffect(() => {
    const refreshNow = () => {
      if (document.visibilityState === "visible") void load(false);
    };
    document.addEventListener("visibilitychange", refreshNow);
    window.addEventListener("online", refreshNow);
    return () => {
      document.removeEventListener("visibilitychange", refreshNow);
      window.removeEventListener("online", refreshNow);
    };
  }, [load]);

  return { data, error, refreshing, justSynced, updatedAt, load };
}
