import { Check, CheckCircle2, Copy, ExternalLink, Monitor, RefreshCw, Trash2, Upload, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { LiveBrowserSession } from "../types";

export interface LiveVerifyResult {
  platform: string;
  status: string;
  observedHandle?: string;
  note?: string;
}

interface StagedFileRecord {
  name: string;
  path: string;
  bytes: number;
  updatedAt?: string;
}

interface Props {
  session: LiveBrowserSession | null;
  onClosed: (outcome?: { verified: boolean; results?: LiveVerifyResult[] }) => void | Promise<void>;
  onError: (message: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function LiveBrowserModal({ session, onClosed, onError }: Props) {
  const [stoppingMode, setStoppingMode] = useState<"verify" | "close" | null>(null);
  const [uploading, setUploading] = useState(false);
  const [stagedFile, setStagedFile] = useState<StagedFileRecord | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    api
      .get<{ ok: boolean; files: StagedFileRecord[] }>("/api/live-browser/staged-files")
      .then(res => {
        if (!cancelled && res.files?.[0]) {
          setStagedFile(res.files[0]);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session]);

  if (!session) return null;

  const engineLabel = session.engine === "kasmvnc" ? "KasmVNC" : session.engine === "novnc" ? "noVNC" : "Live";

  async function handleStop(verify: boolean) {
    setStoppingMode(verify ? "verify" : "close");
    try {
      const res = await api.post<{ ok: boolean; results?: LiveVerifyResult[] }>("/api/live-browser/stop", {
        verify,
      });
      await onClosed({ verified: verify, results: res.results });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setStoppingMode(null);
    }
  }

  async function handleStageFile(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    try {
      const res = await fetch(`/api/live-browser/stage-file?filename=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      });
      const json = (await res.json()) as { ok?: boolean; name?: string; path?: string; bytes?: number; error?: string };
      if (!res.ok || !json.ok || !json.name || !json.path) {
        throw new Error(json.error || `Stage upload failed (HTTP ${res.status})`);
      }
      setStagedFile({ name: json.name, path: json.path, bytes: json.bytes ?? file.size });
      setCopiedPath(false);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function handleDeleteStaged() {
    if (!stagedFile) return;
    try {
      await api.del(`/api/live-browser/staged-files/${encodeURIComponent(stagedFile.name)}`);
      setStagedFile(null);
      setCopiedPath(false);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCopyPath() {
    if (!stagedFile) return;
    try {
      await navigator.clipboard.writeText(stagedFile.path);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 2000);
    } catch {
      onError("Could not copy path automatically; select and copy it manually.");
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black/85 p-3 sm:p-5 backdrop-blur-sm">
      <div className="vsp-card flex h-full w-full flex-col overflow-hidden border border-[var(--border-strong)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
              <Monitor className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">Container Live Browser</h3>
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-semibold text-emerald-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  {session.channelId}
                  {session.platform ? ` · ${session.platform}` : ""}
                </span>
                <span className="inline-flex items-center rounded-full border border-violet-500/30 bg-violet-500/10 px-2.5 py-0.5 text-xs font-semibold text-violet-300">
                  {engineLabel}
                </span>
              </div>
              <p className="truncate text-xs text-[var(--text-muted)]">
                Sign in or complete platform verification inside this container browser, then click Done &amp; Verify so
                Vespera saves cookies and trusts this profile.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              onChange={e => void handleStageFile(e.target.files?.[0])}
            />
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
            >
              {uploading ? (
                <>
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  Staging...
                </>
              ) : (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  Stage File
                </>
              )}
            </button>
            <a
              href={session.viewerPath}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Open in New Tab
            </a>
            <button
              type="button"
              disabled={stoppingMode !== null}
              onClick={() => void handleStop(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-60"
            >
              {stoppingMode === "verify" ? (
                <>
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  Saving &amp; Verifying...
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Done &amp; Verify
                </>
              )}
            </button>
            <button
              type="button"
              disabled={stoppingMode !== null}
              onClick={() => void handleStop(false)}
              className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
            >
              <X className="h-3.5 w-3.5" />
              Close
            </button>
          </div>
        </div>

        {stagedFile && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--text-primary)]">Staged in container:</span>
              <span className="truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[var(--text-secondary)] tabular-nums">
                {stagedFile.path}
              </span>
              <span className="text-[var(--text-muted)] tabular-nums">{formatBytes(stagedFile.bytes)}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyPath()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {copiedPath ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedPath ? "Copied" : "Copy Path"}
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteStaged()}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </button>
            </div>
          </div>
        )}

        <iframe
          src={session.viewerPath}
          title="Vespera Live Browser"
          className="h-full w-full flex-1 border-0 bg-black"
          allow="clipboard-read; clipboard-write; fullscreen"
        />
      </div>
    </div>
  );
}
