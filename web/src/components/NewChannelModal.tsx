import { useMemo, useState, type FormEvent } from "react";
import { api } from "../api";
import { usePauseAfterChange } from "../doubleClick";
import type { PlatformDefinition } from "../types";
import { closeQuestion, ConfirmQuestion } from "./ConfirmQuestion";
import { Dialog } from "./Dialog";
import { Field } from "./Field";
import { PlatformIcon } from "./PlatformIcon";
import { browserZone, ZoneSelect } from "./ZoneSelect";

interface Props {
  open: boolean;
  platforms: PlatformDefinition[];
  onClose: () => void;
  onCreated: (newChannelId: string) => Promise<void>;
}

const STARTER_PLATFORM_IDS = ["youtube", "tiktok", "instagram", "x", "facebook", "reddit", "threads"];

function toSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function defaultHandleForPlatform(platformId: string, baseSlug: string, customHandle: string, channelName: string): string {
  const cleanCustom = customHandle.trim();
  const bare = cleanCustom ? cleanCustom.replace(/^@+|^u\//i, "") : baseSlug || "channel";
  if (platformId === "reddit") return `u/${bare}`;
  if (platformId === "facebook") return channelName.trim() || bare;
  return cleanCustom.startsWith("@") ? cleanCustom : `@${bare}`;
}

export function NewChannelModal(props: Props) {
  return props.open ? <NewChannelForm {...props} /> : null;
}

function NewChannelForm({ platforms, onClose, onCreated }: Props) {
  const [name, setName] = useState("");
  const [defaultHandle, setDefaultHandle] = useState("");
  const [groupId, setGroupId] = useState("flagship");
  const [timezone, setTimezone] = useState(browserZone);
  const [defaultTime, setDefaultTime] = useState("12:00");
  const [cadenceMode, setCadenceMode] = useState<"scheduled" | "ad_hoc">("scheduled");
  const [selectedPlatforms, setSelectedPlatforms] = useState<string[]>(["youtube", "tiktok", "instagram"]);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  /** What exists already when adding an account failed. The next try goes on from there. */
  const [created, setCreated] = useState<{ id: string; accounts: string[] } | null>(null);
  const [discardAskedAt, setDiscardAskedAt] = useState<number | null>(null);
  usePauseAfterChange(discardAskedAt === null ? "" : String(discardAskedAt));

  const starterDefs = useMemo(() => {
    const byId = new Map(platforms.map(p => [p.id, p]));
    return STARTER_PLATFORM_IDS.map(id => ({ id, def: byId.get(id) }));
  }, [platforms]);

  const slugPreview = toSlug(name) || "new-channel";

  function togglePlatform(id: string) {
    setSelectedPlatforms(prev => (prev.includes(id) ? prev.filter(p => p !== id) : [...prev, id]));
  }

  function requestClose() {
    if (saving) return;
    if (name.trim() || defaultHandle.trim()) setDiscardAskedAt(performance.now());
    else onClose();
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    const trimmedName = name.trim();
    const id = toSlug(trimmedName);
    if (!trimmedName || !id) {
      setErrMsg("Enter a valid channel or workspace name.");
      return;
    }

    setSaving(true);
    setErrMsg(null);
    try {
      const channel = {
        name: trimmedName,
        groupId: groupId.trim() || "flagship",
        timezone,
        defaultPostTime: defaultTime || "12:00",
        cadenceMode,
      };
      if (created?.id === id) await api.patch(`/api/channels/${id}`, channel);
      else await api.post("/api/channels", { id, ...channel });
      const accounts = created?.id === id ? [...created.accounts] : [];
      setCreated({ id, accounts });

      for (const pid of selectedPlatforms) {
        if (accounts.includes(pid)) continue;
        await api.post(`/api/channels/${id}/connections`, {
          platform: pid,
          handle: defaultHandleForPlatform(pid, id, defaultHandle, trimmedName),
          adapter: "edge_studio",
          enabled: true,
        });
        accounts.push(pid);
      }

      await onCreated(id);
      onClose();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const input = "vsp-input vsp-field";

  return (
    <Dialog
      title="Create New Channel Workspace"
      onClose={requestClose}
      width="34rem"
      footer={
        discardAskedAt !== null ? (
          <div className="w-full">
            <ConfirmQuestion
              key={discardAskedAt}
              title="Discard this channel?"
              confirmLabel="Discard"
              keepLabel="Keep editing"
              keepFirst
              isDanger
              busy={false}
              askedAt={discardAskedAt}
              onConfirm={onClose}
              onKeep={() => closeQuestion(() => setDiscardAskedAt(null), "new-channel-cancel", () => {})}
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
            <button type="button" id="new-channel-cancel" onClick={requestClose} className="vsp-button">
              Cancel
            </button>
            <button type="submit" form="new-channel-form" disabled={saving} className="vsp-button-primary">
              {saving ? "Creating..." : "Create Channel & Setup Profile"}
            </button>
          </>
        )
      }
    >
      <form id="new-channel-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Channel / Brand Name" hint={`Workspace ID and Edge profile: ${slugPreview}`}>
            {control => (
              <input {...control} data-autofocus required value={name} onChange={e => setName(e.target.value)} placeholder="Acme Studio" className={input} />
            )}
          </Field>
          <Field label="Default Social Handle" hint="You can change the handle per platform any time.">
            {control => (
              <input {...control} value={defaultHandle} onChange={e => setDefaultHandle(e.target.value)} placeholder={`@${slugPreview}`} className={input} />
            )}
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <Field label="Group">
            {control => <input {...control} value={groupId} onChange={e => setGroupId(e.target.value)} placeholder="flagship" className={input} />}
          </Field>
          <Field label="Cadence">
            {control => (
              <select {...control} value={cadenceMode} onChange={e => setCadenceMode(e.target.value as "scheduled" | "ad_hoc")} className={input}>
                <option value="scheduled">Scheduled queue</option>
                <option value="ad_hoc">Ad-hoc / On-demand</option>
              </select>
            )}
          </Field>
          <Field label="Default Time">
            {control => <input {...control} type="time" value={defaultTime} onChange={e => setDefaultTime(e.target.value)} className={input} />}
          </Field>
          <Field label="Timezone">
            {control => <ZoneSelect control={control} value={timezone} onChange={setTimezone} />}
          </Field>
        </div>

        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-[var(--text-secondary)]">
            Starter Platforms ({selectedPlatforms.length} selected)
          </legend>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {starterDefs.map(({ id, def }) => {
              const checked = selectedPlatforms.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={checked}
                  onClick={() => togglePlatform(id)}
                  className={`vsp-transition vsp-press vsp-tap flex min-h-9 items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs ${
                    checked
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--text-primary)] font-semibold"
                      : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <PlatformIcon platformId={id} platform={def} size="xs" />
                  <span className="truncate">{def?.name ?? id}</span>
                </button>
              );
            })}
          </div>
        </fieldset>
      </form>
    </Dialog>
  );
}
