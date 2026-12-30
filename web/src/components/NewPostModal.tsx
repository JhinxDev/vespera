import { CalendarClock, Film, Image as ImageIcon, Upload } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import { api, buildChannelZonedIso, uploadMedia, type UploadedMedia } from "../api";
import { usePauseAfterChange } from "../doubleClick";
import { instagramPostsComment } from "../followUp";
import { formatBytes, formatRelativeDateLabel, formatTime12h } from "../format";
import { isPausedJob, listActiveAccounts } from "../jobGroups";
import type { BootstrapPayload, ChannelConfig, ChannelConnection, PostingSet, PublishJob, YouTubeVisibility } from "../types";
import { instantOf, isWallTime, wallTimeAt, wallTimeOf, type WallTime } from "../zonedTime";
import { closeQuestion, ConfirmQuestion } from "./ConfirmQuestion";
import { Dialog } from "./Dialog";
import { Field } from "./Field";
import { PlatformIcon } from "./PlatformIcon";
import { cutForX, XCutNote } from "./XLimitNote";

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

/** These take no post without a video. */
const VIDEO_PLATFORMS = new Set(["youtube", "tiktok", "instagram"]);

type MediaKind = "video" | "cover" | "captions";

/** Why an account should not get a post without someone deciding so. Empty when it is ready. */
function accountNote(connection: ChannelConnection): string {
  if (!connection.enabled) return "off";
  // A webhook has no account to sign in to.
  if (connection.adapter !== "webhook" && connection.sessionStatus !== "signed_in") return "not signed in";
  return "";
}

const readyPlatforms = (channel?: ChannelConfig) =>
  channel?.connections.filter(c => !accountNote(c)).map(c => c.platform) ?? [];

const postTimeOf = (channel?: ChannelConfig) => channel?.defaultPostTime || "10:00";

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Today in the channel's zone, or tomorrow once today's posting time has passed. */
function firstDate(channel?: ChannelConfig): string {
  const now = wallTimeAt(Date.now(), channel?.timezone);
  return now.time < postTimeOf(channel) ? now.date : addDays(now.date, 1);
}

/** The next time of a posting set that no post of this channel takes, as the channel's clock shows it. */
function findNextOpenSlot(set: PostingSet, channel: ChannelConfig, data: BootstrapPayload): WallTime | null {
  const active = listActiveAccounts(data.channels);
  const minute = (instant: number) => Math.floor(instant / 60_000);
  const occupied = new Set(
    data.jobs
      // A post on a switched-off account does not go out, so it takes no slot.
      .filter((j: PublishJob) => j.channelId === channel.id && j.status !== "cancelled" && !isPausedJob(j, active))
      .map(j => minute(instantOf(wallTimeOf(j.publishAt, channel.timezone), channel.timezone))),
  );
  const now = Date.now();
  const today = wallTimeAt(now, set.timezone).date;
  for (let offset = 0; offset < 60; offset += 1) {
    const date = addDays(today, offset);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    for (const slot of set.slots.filter(s => s.dayOfWeek === weekday).sort((a, b) => a.time.localeCompare(b.time))) {
      const instant = instantOf({ date, time: slot.time }, set.timezone);
      if (instant > now && !occupied.has(minute(instant))) return wallTimeAt(instant, channel.timezone);
    }
  }
  return null;
}

export function NewPostModal(props: Props) {
  // Mounted only while open, so every opening starts clean and a refresh never touches what is typed.
  return props.open ? <NewPostForm {...props} /> : null;
}

function NewPostForm({ defaultDate, activeChannelId, data, onClose, onCreated }: Props) {
  const [channelId, setChannelId] = useState(() =>
    activeChannelId && activeChannelId !== "all" ? activeChannelId : data.channels[0]?.id ?? "",
  );
  const channel = data.channels.find(c => c.id === channelId) ?? data.channels[0];
  const [platforms, setPlatforms] = useState<string[]>(() => readyPlatforms(channel));
  const [copyTab, setCopyTab] = useState("all");
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [hashtags, setHashtags] = useState("");
  const [overrides, setOverrides] = useState<Record<string, { title?: string; copy?: string }>>({});
  const [youtubeTags, setYoutubeTags] = useState("");
  const [youtubeCategory, setYoutubeCategory] = useState("");
  const [youtubeLanguage, setYoutubeLanguage] = useState("English");
  const [youtubeVisibility, setYoutubeVisibility] = useState<YouTubeVisibility>("public");
  const [subreddit, setSubreddit] = useState("");
  const [date, setDate] = useState(() => defaultDate ?? firstDate(channel));
  const [time, setTime] = useState(() => postTimeOf(channel));
  const [postingSetId, setPostingSetId] = useState("");
  const [slotNote, setSlotNote] = useState("");
  const [publishIfMissed, setPublishIfMissed] = useState(true);
  const [publishNow, setPublishNow] = useState(false);
  const [textOnly, setTextOnly] = useState(false);
  const [media, setMedia] = useState<Partial<Record<MediaKind, UploadedMedia>>>({});
  const [uploads, setUploads] = useState<Partial<Record<MediaKind, number>>>({});
  const [previews, setPreviews] = useState<Partial<Record<MediaKind, string>>>({});
  const [followUpComment, setFollowUpComment] = useState("");
  const [repeatDays, setRepeatDays] = useState(0);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [discardAskedAt, setDiscardAskedAt] = useState<number | null>(null);
  const controllers = useRef<Partial<Record<MediaKind, AbortController>>>({});
  const previewUrls = useRef<Partial<Record<MediaKind, string>>>({});
  usePauseAfterChange(discardAskedAt === null ? "" : String(discardAskedAt));

  const videoPath = media.video?.path ?? "";
  const uploading = Object.keys(uploads).length > 0;
  const needsVideo = platforms.filter(p => VIDEO_PLATFORMS.has(p));
  const platformName = (id: string) => data.platforms.find(p => p.id === id)?.name ?? id;
  const isPast = isWallTime({ date, time }) && instantOf({ date, time }, channel?.timezone) <= Date.now();
  const dirty =
    uploading ||
    [title, caption, hashtags, youtubeTags, youtubeCategory, subreddit, followUpComment, videoPath, media.cover?.path, media.captions?.path]
      .some(Boolean) ||
    Object.values(overrides).some(o => o.title || o.copy);

  useEffect(
    () => () => {
      for (const controller of Object.values(controllers.current)) controller.abort();
      for (const url of Object.values(previewUrls.current)) URL.revokeObjectURL(url);
    },
    [],
  );

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function selectChannel(id: string) {
    const next = data.channels.find(c => c.id === id);
    setChannelId(id);
    setPlatforms(readyPlatforms(next));
    setTime(postTimeOf(next));
    setCopyTab("all");
    setPostingSetId("");
    setSlotNote("");
  }

  function togglePlatform(id: string) {
    setPlatforms(prev => (prev.includes(id) ? prev.filter(p => p !== id) : [...prev, id]));
    if (copyTab === id) setCopyTab("all");
  }

  function applyPostingSet(setId: string) {
    setPostingSetId(setId);
    setSlotNote("");
    const set = data.postingSets.find(s => s.id === setId);
    if (!set || !channel) return;
    const slot = findNextOpenSlot(set, channel, data);
    if (slot) {
      setDate(slot.date);
      setTime(slot.time);
      setSlotNote(`Next free slot: ${formatRelativeDateLabel(slot.date)} at ${formatTime12h(slot.time)}.`);
    } else {
      setSlotNote("This set has no free slot in the next 60 days.");
    }
  }

  function setPreview(kind: MediaKind, file: File | null) {
    const old = previewUrls.current[kind];
    if (old) URL.revokeObjectURL(old);
    const url = file && kind !== "captions" ? URL.createObjectURL(file) : undefined;
    if (url) previewUrls.current[kind] = url;
    else delete previewUrls.current[kind];
    setPreviews(prev => ({ ...prev, [kind]: url }));
  }

  async function upload(kind: MediaKind, file: File | undefined) {
    if (!file) return;
    controllers.current[kind]?.abort();
    const controller = new AbortController();
    controllers.current[kind] = controller;
    const current = () => controllers.current[kind] === controller;
    setErrMsg(null);
    // The file that was there must not be sent in place of the one that was just chosen.
    setMedia(prev => ({ ...prev, [kind]: undefined }));
    setUploads(prev => ({ ...prev, [kind]: 0 }));
    setPreview(kind, file);
    try {
      const result = await uploadMedia(kind, file, {
        signal: controller.signal,
        onProgress: percent => current() && setUploads(prev => ({ ...prev, [kind]: percent })),
      });
      if (current()) setMedia(prev => ({ ...prev, [kind]: result }));
    } catch (err) {
      if (controller.signal.aborted) return;
      setErrMsg(err instanceof Error ? err.message : String(err));
      setPreview(kind, null);
    } finally {
      if (current()) {
        setUploads(prev => {
          const { [kind]: _done, ...rest } = prev;
          return rest;
        });
      }
    }
  }

  function typePath(kind: MediaKind, path: string) {
    controllers.current[kind]?.abort();
    delete controllers.current[kind];
    setUploads(prev => {
      const { [kind]: _done, ...rest } = prev;
      return rest;
    });
    setPreview(kind, null);
    setMedia(prev => ({ ...prev, [kind]: path ? { path } : undefined }));
  }

  /** What still stops this post, in words for the person. */
  function problem(): string | null {
    if (!channel || platforms.length === 0) return "Select a workspace and at least one platform.";
    if (!title.trim()) return "Add a title.";
    if (!videoPath && needsVideo.length > 0) {
      return `${needsVideo.map(platformName).join(" and ")} ${needsVideo.length === 1 ? "needs" : "need"} a video. Add one or untick ${needsVideo.length === 1 ? "it" : "them"}.`;
    }
    if (!videoPath && !textOnly) return "Add a video, or tick Text only.";
    if (!isWallTime({ date, time })) return "Choose a full date and time.";
    if (instantOf({ date, time }, channel.timezone) <= Date.now() && !publishNow) {
      return "This time has passed. Choose a later one, or tick Publish now.";
    }
    return null;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving || uploading) return;
    const blocked = problem();
    if (blocked || !channel) {
      setErrMsg(blocked);
      return;
    }
    setSaving(true);
    setErrMsg(null);
    try {
      const parsedHashtags = hashtags.split(/[\s,]+/).map(t => t.trim()).filter(Boolean);
      const parsedYtTags = youtubeTags.split(",").map(t => t.trim()).filter(Boolean);
      const cleanOverrides: Record<string, { title?: string; copy?: string }> = {};
      for (const plat of platforms) {
        const ov = overrides[plat];
        if (ov && (ov.title?.trim() || ov.copy?.trim())) {
          cleanOverrides[plat] = {
            ...(ov.title?.trim() ? { title: ov.title.trim() } : {}),
            ...(ov.copy?.trim() ? { copy: ov.copy.trim() } : {}),
          };
        }
      }

      await api.post("/api/jobs", {
        channelId: channel.id,
        platforms,
        title: title.trim(),
        caption: caption.trim(),
        description: caption.trim(),
        postText: cutForX(caption.trim()).kept,
        hashtags: parsedHashtags,
        tags: parsedYtTags.length > 0 ? parsedYtTags : undefined,
        category: youtubeCategory.trim() || undefined,
        videoLanguage: youtubeLanguage.trim() || undefined,
        visibility: platforms.includes("youtube") ? youtubeVisibility : undefined,
        captionsPath: media.captions?.path.trim() || undefined,
        subreddit: subreddit.trim() || undefined,
        targetDate: date,
        publishAt: buildChannelZonedIso(date, time, channel.timezone),
        publishNowIfPastSlot: isPast ? true : publishIfMissed,
        videoPath: videoPath.trim() || undefined,
        videoSha256: media.video?.sha256,
        videoBytes: media.video?.bytes,
        coverPath: media.cover?.path.trim() || undefined,
        coverSha256: media.cover?.sha256,
        followUpComment: followUpComment.trim() || undefined,
        repeatIntervalDays: repeatDays > 0 ? repeatDays : undefined,
        ...(Object.keys(cleanOverrides).length > 0 ? { platformOverrides: cleanOverrides } : {}),
      });
      await onCreated();
      onClose();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  function requestClose() {
    if (saving) return;
    if (dirty) setDiscardAskedAt(performance.now());
    else onClose();
  }

  const current = copyTab === "all" ? null : overrides[copyTab];
  const titleValue = current?.title ?? title;
  const copyValue = current?.copy ?? caption;
  const copyMeta = copyTab === "all"
    ? { label: "Shared Caption / Post Body", max: 2200 }
    : PLATFORM_COPY_LIMITS[copyTab] ?? { label: `${platformName(copyTab)} Copy`, max: 2200 };
  const xText = platforms.includes("x") ? overrides.x?.copy?.trim() || caption.trim() : "";
  const commentPostedByInstagram =
    platforms.includes("instagram") &&
    instagramPostsComment(data, channel?.id ?? "", channel?.connections.find(c => c.platform === "instagram"));
  const input = "vsp-input vsp-field";

  const fileButton = (kind: MediaKind, label: string, accept: string) => (
    <label className="vsp-button cursor-pointer has-focus-visible:outline-2 has-focus-visible:outline-[var(--accent-text)]">
      <Upload className="h-3.5 w-3.5 text-[var(--accent-text)]" aria-hidden="true" />
      <span>{uploads[kind] !== undefined ? `Uploading ${uploads[kind]}%` : label}</span>
      <input
        type="file"
        accept={accept}
        onChange={e => {
          void upload(kind, e.target.files?.[0]);
          e.target.value = "";
        }}
        className="sr-only"
      />
    </label>
  );

  const dropZone = (kind: "video" | "cover", heading: ReactNode, button: ReactNode, placeholder: string, extra?: ReactNode) => (
    <div
      onDrop={(e: DragEvent) => {
        e.preventDefault();
        void upload(kind, e.dataTransfer.files?.[0]);
      }}
      className="rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-elevated)]/40 p-3"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">{heading}</span>
        {button}
      </div>
      {uploads[kind] !== undefined && (
        <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]" role="progressbar" aria-label={`${kind} upload`} aria-valuenow={uploads[kind]} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full origin-left bg-[var(--accent-primary)]" style={{ transform: `scaleX(${(uploads[kind] ?? 0) / 100})` }} />
        </div>
      )}
      {previews[kind] && kind === "video" && (
        <video src={previews[kind]} muted controls className="mb-2 h-24 w-full rounded-lg bg-black object-contain" />
      )}
      {previews[kind] && kind === "cover" && (
        <img src={previews[kind]} alt="Cover preview" className="mb-2 h-24 w-full rounded-lg object-cover" />
      )}
      <Field label={kind === "video" ? "Video file on the server" : "Cover file on the server"}>
        {control => (
          <input
            {...control}
            value={media[kind]?.path ?? ""}
            onChange={e => typePath(kind, e.target.value)}
            placeholder={placeholder}
            className={input}
          />
        )}
      </Field>
      {extra}
    </div>
  );

  return (
    <Dialog
      title="Schedule Cross-Platform Post"
      description={channel ? `Times are in ${channel.timezone.replace(/_/g, " ")}.` : undefined}
      onClose={requestClose}
      width="44rem"
      footer={
        discardAskedAt !== null ? (
          <div className="w-full">
            <ConfirmQuestion
              key={discardAskedAt}
              title="Discard this post?"
              confirmLabel="Discard post"
              keepLabel="Keep editing"
              keepFirst
              isDanger
              busy={false}
              askedAt={discardAskedAt}
              onConfirm={onClose}
              onKeep={() => closeQuestion(() => setDiscardAskedAt(null), "new-post-cancel", () => {})}
            >
              What you entered is not saved.
            </ConfirmQuestion>
          </div>
        ) : (
          <>
            {errMsg && (
              <p role="alert" className="mr-auto min-w-0 flex-1 text-xs text-[var(--text-danger)]">
                {errMsg}
              </p>
            )}
            <button type="button" id="new-post-cancel" onClick={requestClose} className="vsp-button">
              Cancel
            </button>
            <button type="submit" form="new-post-form" disabled={saving || uploading} className="vsp-button-primary">
              {saving ? "Scheduling..." : uploading ? "Waiting for upload..." : "Add to Queue"}
            </button>
          </>
        )
      }
    >
      {/* A file dropped beside a drop zone must not open in place of the app. */}
      <form
        id="new-post-form"
        noValidate
        onSubmit={handleSubmit}
        onDragOver={e => e.preventDefault()}
        onDrop={e => e.preventDefault()}
        className="space-y-3.5"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Workspace">
            {control => (
              <select {...control} data-autofocus value={channel?.id ?? ""} onChange={e => selectChannel(e.target.value)} className={input}>
                {data.channels.map(ch => <option key={ch.id} value={ch.id}>{ch.name}</option>)}
              </select>
            )}
          </Field>
          <Field label="Date">
            {control => <input {...control} type="date" value={date} onChange={e => { setDate(e.target.value); setPublishNow(false); }} className={input} />}
          </Field>
          <Field label="Time">
            {control => <input {...control} type="time" value={time} onChange={e => { setTime(e.target.value); setPublishNow(false); }} className={input} />}
          </Field>
        </div>

        {isPast ? (
          <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs">
            <p className="font-semibold text-[var(--text-warning)]">This time has passed.</p>
            <label className="vsp-check">
              <input type="checkbox" checked={publishNow} onChange={e => setPublishNow(e.target.checked)} />
              Publish now, as soon as Auto-Post or Run due posts picks it up
            </label>
          </div>
        ) : (
          <label className="vsp-check">
            <input type="checkbox" checked={publishIfMissed} onChange={e => setPublishIfMissed(e.target.checked)} />
            If this time is missed, publish right away
          </label>
        )}

        {data.postingSets.some(s => s.active) && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs">
            <CalendarClock className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
            <label htmlFor="new-post-set" className="text-[var(--text-secondary)]">Posting set</label>
            <select id="new-post-set" value={postingSetId} onChange={e => applyPostingSet(e.target.value)} className="vsp-input vsp-field max-w-60">
              <option value="">Choose the next free slot...</option>
              {data.postingSets.filter(s => s.active).map(s => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
            <span role="status" className="text-[var(--text-muted)]">{slotNote}</span>
          </div>
        )}

        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-[var(--text-secondary)]">Target platforms</legend>
          <div className="flex flex-wrap gap-1.5">
            {channel?.connections.map(c => {
              const active = platforms.includes(c.platform);
              const note = accountNote(c);
              return (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => togglePlatform(c.platform)}
                  className={`vsp-transition vsp-press vsp-tap inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${
                    active
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--text-primary)]"
                      : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                  }`}
                >
                  <PlatformIcon platformId={c.platform} platform={data.platforms.find(p => p.id === c.platform)} size="xs" />
                  {platformName(c.platform)}
                  {note && <span className="text-[var(--text-warning)]">({note})</span>}
                </button>
              );
            })}
          </div>
          {channel && channel.connections.length === 0 && (
            <p className="text-xs text-[var(--text-muted)]">This workspace has no accounts yet. Add one under Channels.</p>
          )}
          {channel?.connections.some(c => !c.enabled && platforms.includes(c.platform)) && (
            <p className="mt-1 text-xs text-[var(--text-muted)]">Posts for an account that is off wait until it is turned on.</p>
          )}
        </fieldset>

        <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3">
          <div role="group" aria-label="Text per platform" className="flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] pb-2">
            {["all", ...platforms].map(id => (
              <button
                key={id}
                type="button"
                aria-pressed={copyTab === id}
                onClick={() => setCopyTab(id)}
                className={`vsp-tap min-h-7 rounded-md px-2.5 py-1 text-xs font-medium ${
                  copyTab === id ? "bg-[var(--accent-primary)] text-white" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                {id === "all" ? "All Platforms" : platformName(id)}
                {id !== "all" && (overrides[id]?.title || overrides[id]?.copy) ? " *" : ""}
              </button>
            ))}
          </div>

          <Field
            label={copyTab === "all" ? "Title / Hook" : `Own title for ${platformName(copyTab)}`}
            aside={`${titleValue.length}${platforms.includes("youtube") ? " / 100 YT" : ""}`}
          >
            {control => (
              <input
                {...control}
                required={copyTab === "all"}
                value={titleValue}
                onChange={e => {
                  const val = e.target.value;
                  if (copyTab === "all") setTitle(val);
                  else setOverrides(prev => ({ ...prev, [copyTab]: { ...prev[copyTab], title: val } }));
                }}
                placeholder="Short descriptive hook..."
                className={input}
              />
            )}
          </Field>

          <Field label={copyMeta.label} aside={`${copyValue.length} / ${copyMeta.max}`}>
            {control => (
              <textarea
                {...control}
                rows={3}
                value={copyValue}
                onChange={e => {
                  const val = e.target.value;
                  if (copyTab === "all") setCaption(val);
                  else setOverrides(prev => ({ ...prev, [copyTab]: { ...prev[copyTab], copy: val } }));
                }}
                placeholder={copyTab === "all" ? "Caption, summary, or chapters..." : `Only for ${platformName(copyTab)}, optional...`}
                className={input}
              />
            )}
          </Field>
          {(copyTab === "all" || copyTab === "x") && <XCutNote text={xText} />}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Hashtags">
            {control => <input {...control} value={hashtags} onChange={e => setHashtags(e.target.value)} placeholder="#shorts #story" className={input} />}
          </Field>
          {platforms.includes("reddit") && (
            <Field label="Subreddit">
              {control => <input {...control} value={subreddit} onChange={e => setSubreddit(e.target.value)} placeholder="r/videos" className={input} />}
            </Field>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {dropZone(
            "video",
            <>
              <Film className="h-3.5 w-3.5 text-[var(--accent-text)]" aria-hidden="true" />
              Video (drag &amp; drop)
            </>,
            fileButton("video", "Choose video", "video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v"),
            "/data/media/video.mp4",
            <>
              {media.video?.bytes !== undefined && (
                <p className="mt-1 text-xs text-[var(--text-success)]">Uploaded ({formatBytes(media.video.bytes)})</p>
              )}
              {!videoPath && uploads.video === undefined && needsVideo.length === 0 && platforms.length > 0 && (
                <label className="vsp-check mt-1">
                  <input type="checkbox" checked={textOnly} onChange={e => setTextOnly(e.target.checked)} />
                  Text only, without a video
                </label>
              )}
            </>,
          )}
          {dropZone(
            "cover",
            <>
              <ImageIcon className="h-3.5 w-3.5 text-[var(--accent-text)]" aria-hidden="true" />
              Cover / Thumbnail
            </>,
            fileButton("cover", "Choose image", "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"),
            "/data/media/thumb.jpg",
          )}
        </div>

        {platforms.includes("youtube") && (
          <fieldset className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
            <legend className="sr-only">YouTube details</legend>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Field label="YouTube Tags (comma-separated)">
                {control => <input {...control} value={youtubeTags} onChange={e => setYoutubeTags(e.target.value)} placeholder="ai, coding, shorts" className={input} />}
              </Field>
              <div>
                <Field label="Captions file on the server (.srt / .vtt)">
                  {control => (
                    <input
                      {...control}
                      value={media.captions?.path ?? ""}
                      onChange={e => typePath("captions", e.target.value)}
                      placeholder="/data/media/captions.srt"
                      className={input}
                    />
                  )}
                </Field>
                <div className="mt-1.5">{fileButton("captions", "Upload captions", ".srt,.vtt,.sbv")}</div>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <Field label="YouTube Category">
                {control => <input {...control} value={youtubeCategory} onChange={e => setYoutubeCategory(e.target.value)} placeholder="Science & Technology" className={input} />}
              </Field>
              <Field label="Video Language">
                {control => <input {...control} value={youtubeLanguage} onChange={e => setYoutubeLanguage(e.target.value)} placeholder="English" className={input} />}
              </Field>
              <Field label="Visibility">
                {control => (
                  <select
                    {...control}
                    aria-label="YouTube visibility"
                    value={youtubeVisibility}
                    onChange={e => setYoutubeVisibility(e.target.value as YouTubeVisibility)}
                    className={input}
                  >
                    <option value="public">Public</option>
                    <option value="unlisted">Unlisted</option>
                    <option value="private">Private</option>
                  </select>
                )}
              </Field>
            </div>
            {youtubeVisibility !== "public" && (
              <p className="text-xs text-[var(--text-warning)]">
                Saved directly as {youtubeVisibility} on YouTube Studio (YouTube Schedule only supports Public).
              </p>
            )}
          </fieldset>
        )}

        <div className="vsp-subcard grid grid-cols-1 items-start gap-2 rounded-lg p-3 sm:grid-cols-3">
          <Field label="Repeat every (days)">
            {control => <input {...control} type="number" min={0} value={repeatDays} onChange={e => setRepeatDays(Number(e.target.value))} className={input} />}
          </Field>
          <Field
            label="Follow-up comment"
            className="sm:col-span-2"
            hint={
              commentPostedByInstagram
                ? "Instagram posts it as the first comment. On other platforms you post it yourself: copy it from the post later."
                : "Vespera does not post this. Copy it from the post later and post it yourself."
            }
          >
            {control => <input {...control} value={followUpComment} onChange={e => setFollowUpComment(e.target.value)} placeholder="Source link..." className={input} />}
          </Field>
        </div>
      </form>
    </Dialog>
  );
}
