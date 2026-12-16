import { CalendarClock, Film, Image as ImageIcon, Upload, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, buildChannelZonedIso, formatBytesCompact } from "../api";
import type { BootstrapPayload, PostingSet, YouTubeVisibility } from "../types";

interface Props {
  open: boolean;
  defaultDate?: string;
  activeChannelId?: string;
  data: BootstrapPayload;
  onClose: () => void;
  onCreated: () => Promise<void>;
}

const PLATFORM_COPY_LIMITS: Record<string, { label: string; max: number }> = {
  youtube: { label: "Description", max: 5000 },
  x: { label: "Post Text", max: 280 },
  tiktok: { label: "Caption", max: 2200 },
  instagram: { label: "Reel Caption", max: 2200 },
  facebook: { label: "Post Copy", max: 5000 },
  reddit: { label: "Body Text", max: 10000 },
  threads: { label: "Thread Text", max: 500 },
};

function findNextOpenSlot(
  postingSet: PostingSet,
  channelId: string,
  existingJobs: BootstrapPayload["jobs"],
): { targetDate: string; time: string } | null {
  if (!postingSet.slots.length) return null;
  const occupied = new Set(
    existingJobs
      .filter(j => j.channelId === channelId && j.status !== "cancelled")
      .map(j => `${j.targetDate}:${j.publishAt.slice(11, 16)}`),
  );
  const now = new Date();
  for (let offset = 0; offset < 30; offset += 1) {
    const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
    const dow = dt.getUTCDay();
    const isoDate = dt.toISOString().slice(0, 10);
    const matching = postingSet.slots
      .filter(s => s.dayOfWeek === dow)
      .sort((a, b) => a.time.localeCompare(b.time));
    for (const slot of matching) {
      if (offset === 0) {
        const hhmmNow = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
        if (slot.time <= hhmmNow) continue;
      }
      if (!occupied.has(`${isoDate}:${slot.time}`)) {
        return { targetDate: isoDate, time: slot.time };
      }
    }
  }
  return null;
}

export function NewPostModal({ open, defaultDate, activeChannelId, data, onClose, onCreated }: Props) {
  const [channelId, setChannelId] = useState(
    activeChannelId && activeChannelId !== "all" ? activeChannelId : data.channels[0]?.id ?? "",
  );
  const selectedChannel = data.channels.find(c => c.id === channelId) ?? data.channels[0];
  const [selectedPlatforms, setSelectedPlatforms] = useState<string[]>(["youtube", "tiktok", "x"]);
  const [copyTab, setCopyTab] = useState<string>("all");
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [hashtags, setHashtags] = useState("");
  const [platformOverrides, setPlatformOverrides] = useState<Record<string, { title?: string; copy?: string }>>({});
  const [youtubeTags, setYoutubeTags] = useState("");
  const [youtubeCategory, setYoutubeCategory] = useState("");
  const [youtubeLanguage, setYoutubeLanguage] = useState("English");
  const [youtubeVisibility, setYoutubeVisibility] = useState<YouTubeVisibility>("public");
  const [subreddit, setSubreddit] = useState("");
  const [targetDate, setTargetDate] = useState(defaultDate ?? new Date().toISOString().slice(0, 10));
  const [postTime, setPostTime] = useState(selectedChannel?.defaultPostTime ?? "10:00");
  const [selectedPostingSetId, setSelectedPostingSetId] = useState("");
  const [publishNowIfPastSlot, setPublishNowIfPastSlot] = useState(true);
  const [videoPath, setVideoPath] = useState("");
  const [videoSha256, setVideoSha256] = useState<string | undefined>(undefined);
  const [videoBytes, setVideoBytes] = useState<number | undefined>(undefined);
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null);
  const [coverPath, setCoverPath] = useState("");
  const [coverSha256, setCoverSha256] = useState<string | undefined>(undefined);
  const [coverPreviewUrl, setCoverPreviewUrl] = useState<string | null>(null);
  const [captionsPath, setCaptionsPath] = useState("");
  const [uploadingKind, setUploadingKind] = useState<"video" | "cover" | "captions" | null>(null);
  const [uploadPct, setUploadPct] = useState<number>(0);
  const [dragTarget, setDragTarget] = useState<"video" | "cover" | null>(null);
  const [delayMinutes, setDelayMinutes] = useState(0);
  const [followUpComment, setFollowUpComment] = useState("");
  const [repeatDays, setRepeatDays] = useState(0);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (defaultDate) {
      setTargetDate(defaultDate);
    }
    if (activeChannelId && activeChannelId !== "all") {
      setChannelId(activeChannelId);
    }
    setErrMsg(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, defaultDate, activeChannelId, onClose]);

  useEffect(() => {
    if (!selectedChannel) return;
    setPostTime(selectedChannel.defaultPostTime || "10:00");
    const enabledPlats = selectedChannel.connections.filter(c => c.enabled).map(c => c.platform);
    if (enabledPlats.length > 0) {
      setSelectedPlatforms(enabledPlats);
    }
  }, [selectedChannel]);

  useEffect(() => {
    return () => {
      if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
      if (coverPreviewUrl) URL.revokeObjectURL(coverPreviewUrl);
    };
  }, [videoPreviewUrl, coverPreviewUrl]);

  const activeCopyMeta = useMemo(() => {
    if (copyTab === "all") return { label: "Shared Caption / Post Body", max: 2200 };
    return PLATFORM_COPY_LIMITS[copyTab] ?? { label: `${copyTab} Copy`, max: 2200 };
  }, [copyTab]);

  if (!open) return null;

  function togglePlatform(id: string) {
    setSelectedPlatforms(prev => {
      const next = prev.includes(id) ? prev.filter(p => p !== id) : [...prev, id];
      if (!next.includes(copyTab) && copyTab !== "all") {
        setCopyTab("all");
      }
      return next;
    });
  }

  function applyPostingSetSlot(setId: string) {
    setSelectedPostingSetId(setId);
    const set = data.postingSets.find(s => s.id === setId);
    if (!set || !selectedChannel) return;
    const slot = findNextOpenSlot(set, selectedChannel.id, data.jobs);
    if (slot) {
      setTargetDate(slot.targetDate);
      setPostTime(slot.time);
    }
  }

  function handleFileUpload(kind: "video" | "cover" | "captions", file: File | undefined) {
    if (!file) return;
    setUploadingKind(kind);
    setUploadPct(0);
    setErrMsg(null);

    if (kind === "video") {
      if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
      setVideoPreviewUrl(URL.createObjectURL(file));
    } else if (kind === "cover") {
      if (coverPreviewUrl) URL.revokeObjectURL(coverPreviewUrl);
      setCoverPreviewUrl(URL.createObjectURL(file));
    }

    const url = `/api/media/upload?kind=${encodeURIComponent(kind)}&filename=${encodeURIComponent(file.name)}`;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url, true);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = evt => {
      if (evt.lengthComputable && evt.total > 0) {
        setUploadPct(Math.round((evt.loaded / evt.total) * 100));
      }
    };
    xhr.onload = () => {
      try {
        const json = JSON.parse(xhr.responseText || "{}") as {
          ok?: boolean;
          path?: string;
          sha256?: string;
          bytes?: number;
          error?: string;
        };
        if (xhr.status < 200 || xhr.status >= 300 || !json.ok || !json.path) {
          throw new Error(json.error || `Upload failed (${xhr.status})`);
        }
        if (kind === "video") {
          setVideoPath(json.path);
          setVideoSha256(json.sha256);
          setVideoBytes(json.bytes);
        } else if (kind === "captions") {
          setCaptionsPath(json.path);
        } else {
          setCoverPath(json.path);
          setCoverSha256(json.sha256);
        }
      } catch (err) {
        setErrMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setUploadingKind(null);
        setUploadPct(0);
      }
    };
    xhr.onerror = () => {
      setErrMsg("Network error during file upload.");
      setUploadingKind(null);
      setUploadPct(0);
    };
    xhr.send(file);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedChannel || selectedPlatforms.length === 0) {
      setErrMsg("Select a workspace and at least one platform.");
      return;
    }
    setSaving(true);
    setErrMsg(null);
    try {
      const parsedHashtags = hashtags.split(/[\s,]+/).map(t => t.trim()).filter(Boolean);
      const parsedYtTags = youtubeTags.split(",").map(t => t.trim()).filter(Boolean);
      const cleanOverrides: Record<string, { title?: string; copy?: string }> = {};
      for (const plat of selectedPlatforms) {
        const ov = platformOverrides[plat];
        if (ov && (ov.title?.trim() || ov.copy?.trim())) {
          cleanOverrides[plat] = {
            ...(ov.title?.trim() ? { title: ov.title.trim() } : {}),
            ...(ov.copy?.trim() ? { copy: ov.copy.trim() } : {}),
          };
        }
      }

      await api.post("/api/jobs", {
        channelId: selectedChannel.id,
        platforms: selectedPlatforms,
        title: title.trim(),
        caption: caption.trim(),
        description: caption.trim(),
        postText: caption.trim().slice(0, 280),
        hashtags: parsedHashtags,
        tags: parsedYtTags.length > 0 ? parsedYtTags : undefined,
        category: youtubeCategory.trim() || undefined,
        videoLanguage: youtubeLanguage.trim() || undefined,
        visibility: selectedPlatforms.includes("youtube") ? youtubeVisibility : undefined,
        captionsPath: captionsPath.trim() || undefined,
        subreddit: subreddit.trim() || undefined,
        targetDate,
        publishAt: buildChannelZonedIso(targetDate, postTime || "10:00", selectedChannel.timezone),
        publishNowIfPastSlot,
        videoPath: videoPath.trim() || undefined,
        videoSha256,
        videoBytes,
        coverPath: coverPath.trim() || undefined,
        coverSha256,
        delayCommentMinutes: delayMinutes > 0 ? delayMinutes : undefined,
        followUpComment: followUpComment.trim() || undefined,
        repeatIntervalDays: repeatDays > 0 ? repeatDays : undefined,
        ...(Object.keys(cleanOverrides).length > 0 ? { platformOverrides: cleanOverrides } : {}),
      });
      setTitle("");
      setCaption("");
      setYoutubeTags("");
      setYoutubeVisibility("public");
      setPlatformOverrides({});
      setVideoPath("");
      setVideoSha256(undefined);
      setVideoBytes(undefined);
      setVideoPreviewUrl(null);
      setCoverPath("");
      setCoverSha256(undefined);
      setCoverPreviewUrl(null);
      setCaptionsPath("");
      await onCreated();
      onClose();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const availableConns = selectedChannel?.connections.filter(c => c.enabled) ?? [];
  const currentTitleValue = copyTab === "all" ? title : (platformOverrides[copyTab]?.title ?? title);
  const currentCopyValue = copyTab === "all" ? caption : (platformOverrides[copyTab]?.copy ?? caption);
  const titleLen = currentTitleValue.length;
  const copyLen = currentCopyValue.length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <form onSubmit={handleSubmit} onClick={e => e.stopPropagation()} className="vsp-card max-h-[92vh] w-full max-w-2xl space-y-3.5 overflow-y-auto rounded-xl p-5">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
          <div>
            <h3 className="text-sm font-semibold">Schedule Cross-Platform Post</h3>
            <p className="text-[11px] text-[var(--text-muted)]">
              Timezone: {selectedChannel?.timezone ?? "America/Toronto"}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close modal">
            <X className="h-4 w-4" />
          </button>
        </div>

        {errMsg && <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{errMsg}</div>}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">Workspace</label>
            <select value={selectedChannel?.id ?? ""} onChange={e => setChannelId(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs">
              {data.channels.map(ch => <option key={ch.id} value={ch.id}>{ch.name}</option>)}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">Date</label>
            <input type="date" value={targetDate} onChange={e => setTargetDate(e.target.value)} className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs font-mono-num" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">Time ({selectedChannel?.timezone?.split("/")[1] ?? "Local"})</label>
            <input type="time" value={postTime} onChange={e => setPostTime(e.target.value)} className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs font-mono-num" />
          </div>
        </div>

        {data.postingSets.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs">
            <CalendarClock className="h-3.5 w-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="text-[var(--text-secondary)]">Quick Posting Set:</span>
            <select
              aria-label="Apply Posting Set next open slot"
              value={selectedPostingSetId}
              onChange={e => applyPostingSetSlot(e.target.value)}
              className="vsp-input rounded-lg px-2 py-1 text-xs"
            >
              <option value="">Choose next open slot...</option>
              {data.postingSets.filter(s => s.active).map(s => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </div>
        )}

        <div>
          <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">Target Platforms</label>
          <div className="flex flex-wrap gap-1.5">
            {availableConns.map(c => {
              const active = selectedPlatforms.includes(c.platform);
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => togglePlatform(c.platform)}
                  className={`rounded-lg border px-2.5 py-1 text-xs font-medium ${
                    active ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--text-primary)]" : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                  }`}
                >
                  {c.platform}
                </button>
              );
            })}
          </div>
        </div>

        {/* Per-platform Copy Tabs */}
        <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3">
          <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] pb-2">
            <button
              type="button"
              onClick={() => setCopyTab("all")}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                copyTab === "all" ? "bg-[var(--accent-primary)] text-white" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              All Platforms
            </button>
            {selectedPlatforms.map(pid => {
              const hasOverride = Boolean(platformOverrides[pid]?.title || platformOverrides[pid]?.copy);
              return (
                <button
                  key={pid}
                  type="button"
                  onClick={() => setCopyTab(pid)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium capitalize ${
                    copyTab === pid ? "bg-[var(--accent-primary)] text-white" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  {pid}{hasOverride ? " *" : ""}
                </button>
              );
            })}
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <label className="text-[var(--text-secondary)]">
                {copyTab === "all" ? "Title / Hook" : `${copyTab} Custom Title`}
              </label>
              <span className={`font-mono-num text-[10px] ${titleLen > 100 ? "text-amber-400" : "text-[var(--text-muted)]"}`}>
                {titleLen}{selectedPlatforms.includes("youtube") ? " / 100 YT" : ""}
              </span>
            </div>
            <input
              required={copyTab === "all"}
              value={currentTitleValue}
              onChange={e => {
                const val = e.target.value;
                if (copyTab === "all") {
                  setTitle(val);
                } else {
                  setPlatformOverrides(prev => ({ ...prev, [copyTab]: { ...prev[copyTab], title: val } }));
                }
              }}
              placeholder="Short descriptive hook..."
              className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <label className="text-[var(--text-secondary)]">{activeCopyMeta.label}</label>
              <span className={`font-mono-num text-[10px] ${copyLen > activeCopyMeta.max ? "text-rose-400" : "text-[var(--text-muted)]"}`}>
                {copyLen} / {activeCopyMeta.max}
              </span>
            </div>
            <textarea
              rows={3}
              value={currentCopyValue}
              onChange={e => {
                const val = e.target.value;
                if (copyTab === "all") {
                  setCaption(val);
                } else {
                  setPlatformOverrides(prev => ({ ...prev, [copyTab]: { ...prev[copyTab], copy: val } }));
                }
              }}
              placeholder={copyTab === "all" ? "Caption, summary, or chapters..." : `Optional custom copy solely for ${copyTab}...`}
              className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">Hashtags</label>
            <input value={hashtags} onChange={e => setHashtags(e.target.value)} placeholder="#shorts #story" className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">Subreddit (optional)</label>
            <input value={subreddit} onChange={e => setSubreddit(e.target.value)} placeholder="r/videos" className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
          </div>
        </div>

        {/* Drag-and-drop Media Upload Zones */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div
            onDragOver={e => {
              e.preventDefault();
              setDragTarget("video");
            }}
            onDragLeave={() => setDragTarget(null)}
            onDrop={e => {
              e.preventDefault();
              setDragTarget(null);
              const file = e.dataTransfer.files?.[0];
              if (file) handleFileUpload("video", file);
            }}
            className={`rounded-xl border border-dashed p-3 transition ${
              dragTarget === "video" ? "border-[var(--accent-primary)] bg-[var(--accent-soft)]" : "border-[var(--border-strong)] bg-[var(--bg-elevated)]/40"
            }`}
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                <Film className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                Video (drag &amp; drop)
              </span>
              <label className="cursor-pointer inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]">
                <Upload className="h-3 w-3" />
                <span>{uploadingKind === "video" ? `${uploadPct}%` : "Browse"}</span>
                <input
                  type="file"
                  accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v"
                  disabled={uploadingKind !== null}
                  onChange={e => handleFileUpload("video", e.target.files?.[0])}
                  className="hidden"
                />
              </label>
            </div>
            {uploadingKind === "video" && (
              <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-black/40">
                <div className="h-full bg-[var(--accent-primary)] transition-all" style={{ width: `${uploadPct}%` }} />
              </div>
            )}
            {videoPreviewUrl && (
              <video src={videoPreviewUrl} muted controls className="mb-2 max-h-24 w-full rounded-lg bg-black object-contain" />
            )}
            <input
              value={videoPath}
              onChange={e => {
                setVideoPath(e.target.value);
                setVideoSha256(undefined);
                setVideoBytes(undefined);
              }}
              placeholder="/data/media/video.mp4"
              className="vsp-input w-full rounded-lg px-2.5 py-1 text-xs font-mono"
            />
            {videoBytes !== undefined && (
              <div className="mt-1 text-[10px] text-emerald-400">Uploaded ({formatBytesCompact(videoBytes)})</div>
            )}
          </div>

          <div
            onDragOver={e => {
              e.preventDefault();
              setDragTarget("cover");
            }}
            onDragLeave={() => setDragTarget(null)}
            onDrop={e => {
              e.preventDefault();
              setDragTarget(null);
              const file = e.dataTransfer.files?.[0];
              if (file) handleFileUpload("cover", file);
            }}
            className={`rounded-xl border border-dashed p-3 transition ${
              dragTarget === "cover" ? "border-[var(--accent-primary)] bg-[var(--accent-soft)]" : "border-[var(--border-strong)] bg-[var(--bg-elevated)]/40"
            }`}
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                <ImageIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                Cover / Thumbnail
              </span>
              <label className="cursor-pointer inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]">
                <Upload className="h-3 w-3" />
                <span>{uploadingKind === "cover" ? `${uploadPct}%` : "Browse"}</span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                  disabled={uploadingKind !== null}
                  onChange={e => handleFileUpload("cover", e.target.files?.[0])}
                  className="hidden"
                />
              </label>
            </div>
            {uploadingKind === "cover" && (
              <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-black/40">
                <div className="h-full bg-[var(--accent-primary)] transition-all" style={{ width: `${uploadPct}%` }} />
              </div>
            )}
            {coverPreviewUrl && (
              <img src={coverPreviewUrl} alt="Cover preview" className="mb-2 max-h-24 w-full rounded-lg object-cover" />
            )}
            <input
              value={coverPath}
              onChange={e => {
                setCoverPath(e.target.value);
                setCoverSha256(undefined);
              }}
              placeholder="/data/media/thumb.jpg"
              className="vsp-input w-full rounded-lg px-2.5 py-1 text-xs font-mono"
            />
          </div>
        </div>

        {selectedPlatforms.includes("youtube") && (
          <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">YouTube Tags (comma-separated)</label>
                <input
                  value={youtubeTags}
                  onChange={e => setYoutubeTags(e.target.value)}
                  placeholder="ai, coding, shorts"
                  className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="text-[11px] text-[var(--text-secondary)]">Captions (.srt / .vtt)</label>
                  <label className="cursor-pointer inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]">
                    <Upload className="h-3 w-3" />
                    <span>{uploadingKind === "captions" ? `${uploadPct}%` : "Upload SRT"}</span>
                    <input
                      type="file"
                      accept=".srt,.vtt,.sbv"
                      disabled={uploadingKind !== null}
                      onChange={e => handleFileUpload("captions", e.target.files?.[0])}
                      className="hidden"
                    />
                  </label>
                </div>
                <input
                  value={captionsPath}
                  onChange={e => setCaptionsPath(e.target.value)}
                  placeholder="/data/media/captions.srt"
                  className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs font-mono"
                />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">YouTube Category</label>
                <input
                  value={youtubeCategory}
                  onChange={e => setYoutubeCategory(e.target.value)}
                  placeholder="Science & Technology"
                  className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Video Language</label>
                <input
                  value={youtubeLanguage}
                  onChange={e => setYoutubeLanguage(e.target.value)}
                  placeholder="English"
                  className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Visibility</label>
                <select
                  aria-label="YouTube visibility"
                  value={youtubeVisibility}
                  onChange={e => setYoutubeVisibility(e.target.value as YouTubeVisibility)}
                  className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                >
                  <option value="public">Public</option>
                  <option value="unlisted">Unlisted</option>
                  <option value="private">Private</option>
                </select>
              </div>
            </div>
            {youtubeVisibility !== "public" && (
              <p className="text-[11px] text-amber-300/90">
                Saved directly as {youtubeVisibility} on YouTube Studio (YouTube Schedule only supports Public).
              </p>
            )}
          </div>
        )}

        <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={publishNowIfPastSlot}
            onChange={e => setPublishNowIfPastSlot(e.target.checked)}
            className="h-3.5 w-3.5 rounded accent-[var(--accent-primary)]"
          />
          Publish immediately if scheduled time has already passed
        </label>

        <div className="vsp-subcard grid grid-cols-3 gap-2 rounded-lg p-3">
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Delay Comment (min)</label>
            <input type="number" min={0} value={delayMinutes} onChange={e => setDelayMinutes(Number(e.target.value))} className="vsp-input w-full rounded px-2 py-1 text-xs font-mono-num" />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Repeat Every (days)</label>
            <input type="number" min={0} value={repeatDays} onChange={e => setRepeatDays(Number(e.target.value))} className="vsp-input w-full rounded px-2 py-1 text-xs font-mono-num" />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Follow-Up Text</label>
            <input value={followUpComment} onChange={e => setFollowUpComment(e.target.value)} placeholder="Source link..." className="vsp-input w-full rounded px-2 py-1 text-xs" />
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs">Cancel</button>
          <button type="submit" disabled={saving || uploadingKind !== null} className="rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
            {saving ? "Scheduling..." : "Add to Queue"}
          </button>
        </div>
      </form>
    </div>
  );
}
