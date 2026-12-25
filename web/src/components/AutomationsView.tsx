import { Bell, CirclePause, Plus, RefreshCw, Send, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api, formatRelativeTime } from "../api";
import type { AiProviderKind, AutomationSettings, BootstrapPayload } from "../types";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const WEBHOOK_EVENT_OPTIONS = [
  { id: "*", label: "All Events (*)" },
  { id: "job.failed", label: "Job Failed" },
  { id: "job.needs_login", label: "Needs Login" },
  { id: "job.needs_human_action", label: "Needs Action / 2FA" },
  { id: "job.held", label: "Posts On Hold" },
  { id: "job.retrying", label: "Auto-Retry Scheduled" },
  { id: "session.expired", label: "Session Expired (Watchdog)" },
  { id: "session.challenge", label: "Session Challenge" },
  { id: "job.published", label: "Post Published" },
  { id: "comment.received", label: "New Viewer Comment" },
] as const;

function isDiscordUrl(url: string): boolean {
  return /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\//i.test(url.trim());
}

export function AutomationsView({ data, onNotify, onRefresh }: Props) {
  const [tab, setTab] = useState<"watchdog" | "sets" | "signatures" | "plugs" | "rss" | "webhooks">("watchdog");

  // Watchdog & Sync settings
  const [settingsDraft, setSettingsDraft] = useState<AutomationSettings>(() => ({
    sessionWatchdogEnabled: data.automationSettings?.sessionWatchdogEnabled ?? true,
    sessionWatchdogHours: data.automationSettings?.sessionWatchdogHours ?? 12,
    sessionWatchdogLastAt: data.automationSettings?.sessionWatchdogLastAt,
    sessionWatchdogLastSummary: data.automationSettings?.sessionWatchdogLastSummary,
    analyticsAutoSyncEnabled: data.automationSettings?.analyticsAutoSyncEnabled ?? true,
    analyticsAutoSyncHours: data.automationSettings?.analyticsAutoSyncHours ?? 24,
    analyticsAutoSyncLastAt: data.automationSettings?.analyticsAutoSyncLastAt,
    rssAutoSyncEnabled: data.automationSettings?.rssAutoSyncEnabled ?? true,
    rssAutoSyncMinutes: data.automationSettings?.rssAutoSyncMinutes ?? 60,
    rssAutoSyncLastAt: data.automationSettings?.rssAutoSyncLastAt,
    commentsAutoSyncEnabled: data.automationSettings?.commentsAutoSyncEnabled ?? true,
    commentsAutoSyncMinutes: data.automationSettings?.commentsAutoSyncMinutes ?? 60,
    commentsAutoSyncLastAt: data.automationSettings?.commentsAutoSyncLastAt,
    holdAfterOfflineMinutes: data.automationSettings?.holdAfterOfflineMinutes ?? 30,
  }));
  const [watchdogBusy, setWatchdogBusy] = useState(false);

  // AI Reply Assistant settings
  const [aiProvider, setAiProvider] = useState<AiProviderKind>(
    data.aiSettings?.provider ?? "gemini",
  );
  const [aiModel, setAiModel] = useState(data.aiSettings?.model ?? "gemini-4-neon");
  const [aiBaseUrl, setAiBaseUrl] = useState(
    data.aiSettings?.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta",
  );
  const [aiCustomInstructions, setAiCustomInstructions] = useState(
    data.aiSettings?.customInstructions ?? "",
  );
  const [aiApiKeyDraft, setAiApiKeyDraft] = useState("");
  const [aiBusy, setAiBusy] = useState(false);

  // Forms
  const [setName, setSetName] = useState("");
  const [setTime, setSetTime] = useState("10:00");
  const [sigName, setSigName] = useState("");
  const [sigBody, setSigBody] = useState("");
  const [plugName, setPlugName] = useState("");
  const [plugScope, setPlugScope] = useState<"internal" | "global">("internal");
  const [rssName, setRssName] = useState("");
  const [rssUrl, setRssUrl] = useState("");
  const [rssChannel, setRssChannel] = useState(data.channels[0]?.id ?? "");
  const [hookName, setHookName] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookEvents, setHookEvents] = useState<string[]>(["job.failed", "job.needs_login", "session.expired", "job.needs_human_action", "job.held"]);
  const [testingHookId, setTestingHookId] = useState<string | null>(null);

  useEffect(() => {
    if (!rssChannel && data.channels[0]?.id) {
      setRssChannel(data.channels[0].id);
    }
  }, [data.channels, rssChannel]);

  useEffect(() => {
    if (data.automationSettings) {
      setSettingsDraft(data.automationSettings);
    }
  }, [data.automationSettings]);

  useEffect(() => {
    if (data.aiSettings) {
      setAiProvider(data.aiSettings.provider);
      setAiModel(data.aiSettings.model);
      setAiBaseUrl(data.aiSettings.baseUrl);
      setAiCustomInstructions(data.aiSettings.customInstructions);
    }
  }, [data.aiSettings]);

  function handleSelectAiProvider(next: AiProviderKind) {
    setAiProvider(next);
    if (next === "gemini") {
      if (!aiModel || aiModel === "google/gemini-2.5-flash") setAiModel("gemini-4-neon");
      if (!aiBaseUrl || aiBaseUrl.includes("openrouter.ai")) {
        setAiBaseUrl("https://generativelanguage.googleapis.com/v1beta");
      }
    } else {
      if (!aiModel || aiModel === "gemini-4-neon") setAiModel("google/gemini-2.5-flash");
      if (!aiBaseUrl || aiBaseUrl.includes("generativelanguage.googleapis.com")) {
        setAiBaseUrl("https://openrouter.ai/api/v1");
      }
    }
  }

  async function handleSaveAiSettings(e: React.FormEvent) {
    e.preventDefault();
    setAiBusy(true);
    try {
      await api.put("/api/ai/settings", {
        provider: aiProvider,
        model: aiModel.trim(),
        baseUrl: aiBaseUrl.trim(),
        customInstructions: aiCustomInstructions.trim(),
        ...(aiApiKeyDraft.trim() ? { apiKey: aiApiKeyDraft.trim() } : {}),
      });
      setAiApiKeyDraft("");
      await onRefresh();
      onNotify("success", "Saved AI Reply Assistant settings.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setAiBusy(false);
    }
  }

  async function handleClearAiKey() {
    setAiBusy(true);
    try {
      await api.put("/api/ai/settings", {
        provider: aiProvider,
        clearApiKey: true,
      });
      setAiApiKeyDraft("");
      await onRefresh();
      onNotify("info", "Cleared saved API key from Vespera settings.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setAiBusy(false);
    }
  }

  async function runAction(label: string, fn: () => Promise<void>) {
    try {
      await fn();
      onNotify("success", label);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    setWatchdogBusy(true);
    try {
      await api.patch("/api/automation-settings", {
        sessionWatchdogEnabled: settingsDraft.sessionWatchdogEnabled,
        sessionWatchdogHours: settingsDraft.sessionWatchdogHours,
        analyticsAutoSyncEnabled: settingsDraft.analyticsAutoSyncEnabled,
        analyticsAutoSyncHours: settingsDraft.analyticsAutoSyncHours,
        rssAutoSyncEnabled: settingsDraft.rssAutoSyncEnabled,
        rssAutoSyncMinutes: settingsDraft.rssAutoSyncMinutes,
        commentsAutoSyncEnabled: settingsDraft.commentsAutoSyncEnabled,
        commentsAutoSyncMinutes: settingsDraft.commentsAutoSyncMinutes,
        holdAfterOfflineMinutes: settingsDraft.holdAfterOfflineMinutes,
      });
      await onRefresh();
      onNotify("success", "Saved Watchdog & Sync automation settings.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setWatchdogBusy(false);
    }
  }

  async function handleRunWatchdogNow() {
    setWatchdogBusy(true);
    try {
      const res = await api.post<{ ok: boolean; summary: string; degraded: number }>("/api/watchdog/run", {});
      await onRefresh();
      onNotify(res.degraded === 0 ? "success" : "warning", `Watchdog complete: ${res.summary}.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setWatchdogBusy(false);
    }
  }

  function toggleHookEvent(eventId: string) {
    setHookEvents(prev => {
      if (eventId === "*") {
        return prev.includes("*") ? [] : ["*"];
      }
      const withoutStar = prev.filter(e => e !== "*");
      return withoutStar.includes(eventId)
        ? withoutStar.filter(e => e !== eventId)
        : [...withoutStar, eventId];
    });
  }

  async function handleTestWebhook(id: string) {
    setTestingHookId(id);
    try {
      const res = await api.post<{ ok: boolean; status: number; body?: string }>(`/api/webhooks/${id}/test`, {});
      await onRefresh();
      onNotify(
        res.ok ? "success" : "warning",
        res.ok ? `Test notification delivered (HTTP ${res.status}).` : `Webhook responded HTTP ${res.status}: ${res.body || "failed"}`,
      );
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setTestingHookId(null);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5 border-b border-[var(--border-subtle)] pb-2">
        {[
          { id: "watchdog", label: "Watchdog & Sync" },
          { id: "sets", label: `Posting Sets (${data.postingSets.length})` },
          { id: "signatures", label: `Signatures (${data.signatures.length})` },
          { id: "plugs", label: `Plugs (${data.plugs.length})` },
          { id: "rss", label: `RSS Auto-Post (${data.rssFeeds.length})` },
          { id: "webhooks", label: `Webhooks (${data.webhooks.length})` },
        ].map(t => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id as typeof tab)}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
              tab === t.id ? "bg-[var(--accent-primary)] text-white" : "bg-[var(--bg-surface)] text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "watchdog" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <form onSubmit={handleSaveSettings} className="vsp-card space-y-4 rounded-xl p-5 lg:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-400" />
                <h3 className="text-sm font-semibold">Self-Healing Background Automation</h3>
              </div>
              <button
                type="button"
                disabled={watchdogBusy}
                onClick={() => void handleRunWatchdogNow()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${watchdogBusy ? "animate-spin" : ""}`} />
                Run Watchdog Now
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="vsp-subcard flex flex-wrap items-center justify-between gap-3 p-3.5">
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settingsDraft.sessionWatchdogEnabled}
                    onChange={e => setSettingsDraft(s => ({ ...s, sessionWatchdogEnabled: e.target.checked }))}
                    className="h-4 w-4 rounded accent-[var(--accent-primary)]"
                  />
                  <div>
                    <div className="font-semibold text-[var(--text-primary)]">Proactive Session Health Watchdog</div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Verifies enabled logins in the background and alerts Discord/webhooks before a scheduled post fails.
                    </div>
                  </div>
                </label>
                <div className="flex items-center gap-1.5 font-mono-num">
                  <span className="text-[var(--text-muted)]">Every</span>
                  <input
                    type="number"
                    min={1}
                    max={168}
                    value={settingsDraft.sessionWatchdogHours}
                    onChange={e => setSettingsDraft(s => ({ ...s, sessionWatchdogHours: Number(e.target.value) || 12 }))}
                    className="vsp-input w-16 rounded-lg px-2 py-1 text-center text-xs"
                  />
                  <span className="text-[var(--text-muted)]">hrs</span>
                </div>
              </div>

              <div className="vsp-subcard flex flex-wrap items-center justify-between gap-3 p-3.5">
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settingsDraft.analyticsAutoSyncEnabled}
                    onChange={e => setSettingsDraft(s => ({ ...s, analyticsAutoSyncEnabled: e.target.checked }))}
                    className="h-4 w-4 rounded accent-[var(--accent-primary)]"
                  />
                  <div>
                    <div className="font-semibold text-[var(--text-primary)]">Scheduled Analytics Snapshot Sync</div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Captures views, followers, and per-video engagement automatically during idle scheduler windows.
                    </div>
                  </div>
                </label>
                <div className="flex items-center gap-1.5 font-mono-num">
                  <span className="text-[var(--text-muted)]">Every</span>
                  <input
                    type="number"
                    min={1}
                    max={168}
                    value={settingsDraft.analyticsAutoSyncHours}
                    onChange={e => setSettingsDraft(s => ({ ...s, analyticsAutoSyncHours: Number(e.target.value) || 24 }))}
                    className="vsp-input w-16 rounded-lg px-2 py-1 text-center text-xs"
                  />
                  <span className="text-[var(--text-muted)]">hrs</span>
                </div>
              </div>

              <div className="vsp-subcard flex flex-wrap items-center justify-between gap-3 p-3.5">
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settingsDraft.rssAutoSyncEnabled}
                    onChange={e => setSettingsDraft(s => ({ ...s, rssAutoSyncEnabled: e.target.checked }))}
                    className="h-4 w-4 rounded accent-[var(--accent-primary)]"
                  />
                  <div>
                    <div className="font-semibold text-[var(--text-primary)]">Automatic RSS / Atom Feed Polling</div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Polls enabled RSS feeds automatically without manual clicks.
                    </div>
                  </div>
                </label>
                <div className="flex items-center gap-1.5 font-mono-num">
                  <span className="text-[var(--text-muted)]">Every</span>
                  <input
                    type="number"
                    min={5}
                    max={1440}
                    value={settingsDraft.rssAutoSyncMinutes}
                    onChange={e => setSettingsDraft(s => ({ ...s, rssAutoSyncMinutes: Number(e.target.value) || 60 }))}
                    className="vsp-input w-16 rounded-lg px-2 py-1 text-center text-xs"
                  />
                  <span className="text-[var(--text-muted)]">min</span>
                </div>
              </div>

              <div className="vsp-subcard flex flex-wrap items-center justify-between gap-3 p-3.5">
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settingsDraft.commentsAutoSyncEnabled}
                    onChange={e => setSettingsDraft(s => ({ ...s, commentsAutoSyncEnabled: e.target.checked }))}
                    className="h-4 w-4 rounded accent-[var(--accent-primary)]"
                  />
                  <div>
                    <div className="font-semibold text-[var(--text-primary)]">Comments Auto-Sync</div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Polls YouTube Studio, TikTok Studio, and Reddit for new viewer comments during idle windows.
                    </div>
                  </div>
                </label>
                <div className="flex items-center gap-1.5 font-mono-num">
                  <span className="text-[var(--text-muted)]">Every</span>
                  <input
                    type="number"
                    min={10}
                    max={1440}
                    value={settingsDraft.commentsAutoSyncMinutes}
                    onChange={e => setSettingsDraft(s => ({ ...s, commentsAutoSyncMinutes: Number(e.target.value) || 60 }))}
                    className="vsp-input w-16 rounded-lg px-2 py-1 text-center text-xs"
                  />
                  <span className="text-[var(--text-muted)]">min</span>
                </div>
              </div>

              <div className="vsp-subcard flex flex-wrap items-center justify-between gap-3 p-3.5">
                <div className="flex items-center gap-2.5">
                  <CirclePause className="h-4 w-4 shrink-0 text-[var(--status-violet)]" aria-hidden="true" />
                  <div>
                    <div className="font-semibold text-[var(--text-primary)]">Hold Missed Posts</div>
                    <div className="text-xs text-[var(--text-secondary)]">
                      When Vespera was off for longer than this, posts that came due wait until you release them.
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 tabular-nums">
                  <span className="text-[var(--text-muted)]">After</span>
                  <input
                    type="number"
                    min={5}
                    max={10080}
                    aria-label="Hold missed posts after this many minutes off"
                    value={settingsDraft.holdAfterOfflineMinutes}
                    onChange={e => setSettingsDraft(s => ({ ...s, holdAfterOfflineMinutes: Number(e.target.value) || 30 }))}
                    className="vsp-input w-16 rounded-lg px-2 py-1 text-center text-xs"
                  />
                  <span className="text-[var(--text-muted)]">min</span>
                </div>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={watchdogBusy}
                className="rounded-lg bg-[var(--accent-primary)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                Save Automation Schedule
              </button>
            </div>
          </form>

          <div className="vsp-card space-y-3 rounded-xl p-5 text-xs">
            <h3 className="text-sm font-semibold">Recent Background Telemetry</h3>
            <div className="vsp-subcard p-3 space-y-1">
              <div className="text-[11px] text-[var(--text-muted)]">Last Session Watchdog</div>
              <div className="font-mono-num font-semibold">{formatRelativeTime(data.automationSettings?.sessionWatchdogLastAt)}</div>
              {data.automationSettings?.sessionWatchdogLastSummary && (
                <div className="text-[11px] text-[var(--text-secondary)]">{data.automationSettings.sessionWatchdogLastSummary}</div>
              )}
            </div>
            <div className="vsp-subcard p-3 space-y-1">
              <div className="text-[11px] text-[var(--text-muted)]">Last Analytics Auto-Sync</div>
              <div className="font-mono-num font-semibold">{formatRelativeTime(data.automationSettings?.analyticsAutoSyncLastAt)}</div>
            </div>
            <div className="vsp-subcard p-3 space-y-1">
              <div className="text-[11px] text-[var(--text-muted)]">Last RSS Poll</div>
              <div className="font-mono-num font-semibold">{formatRelativeTime(data.automationSettings?.rssAutoSyncLastAt)}</div>
            </div>
            <div className="vsp-subcard p-3 space-y-1">
              <div className="text-[11px] text-[var(--text-muted)]">Last Comments Sync</div>
              <div className="font-mono-num font-semibold">{formatRelativeTime(data.automationSettings?.commentsAutoSyncLastAt)}</div>
            </div>
            <div className="vsp-subcard p-3 space-y-1 border-indigo-500/25">
              <div className="text-[11px] font-semibold text-indigo-300">Auto-Retry Policy</div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Transient timeouts &amp; Studio errors auto-retry at 5m, 15m, and 30m (up to 3 attempts). Login expirations pause cleanly for 1-click Live Browser sign-in.
              </div>
            </div>
          </div>

          <form onSubmit={handleSaveAiSettings} className="vsp-card space-y-4 rounded-xl p-5 lg:col-span-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />
                <div>
                  <h3 className="text-sm font-semibold">AI Reply Assistant</h3>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Powers 1-click editable reply suggestions inside the Comments inbox.
                  </p>
                </div>
              </div>
              {(() => {
                const hasKey = data.aiSettings?.hasApiKey ?? false;
                const src = data.aiSettings?.keySource ?? "none";
                return (
                  <span
                    className={`rounded-full px-2.5 py-0.5 font-mono-num text-[11px] font-semibold ${
                      hasKey
                        ? "bg-emerald-500/12 text-[var(--status-green)]"
                        : "bg-amber-500/12 text-amber-400"
                    }`}
                  >
                    {hasKey
                      ? `Configured (${src === "settings" ? "Settings" : "Env"})`
                      : "Needs API Key"}
                  </span>
                );
              })()}
            </div>

            <div className="grid grid-cols-1 gap-3 text-xs md:grid-cols-2">
              <label className="space-y-1">
                <span className="block text-[11px] font-medium text-[var(--text-secondary)]">AI Provider</span>
                <select
                  value={aiProvider}
                  onChange={e => handleSelectAiProvider(e.target.value as AiProviderKind)}
                  className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs"
                >
                  <option value="gemini">Google Gemini (generativelanguage.googleapis.com)</option>
                  <option value="openai_compatible">OpenAI-Compatible (OpenRouter / OpenAI / Custom)</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="block text-[11px] font-medium text-[var(--text-secondary)]">Model ID</span>
                <input
                  required
                  value={aiModel}
                  onChange={e => setAiModel(e.target.value)}
                  placeholder={aiProvider === "gemini" ? "gemini-4-neon" : "google/gemini-2.5-flash"}
                  className="vsp-input w-full rounded-lg px-3 py-1.5 font-mono-num text-xs"
                />
              </label>

              {aiProvider === "openai_compatible" && (
                <label className="space-y-1 md:col-span-2">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">Base URL</span>
                  <input
                    required
                    value={aiBaseUrl}
                    onChange={e => setAiBaseUrl(e.target.value)}
                    placeholder="https://openrouter.ai/api/v1"
                    className="vsp-input w-full rounded-lg px-3 py-1.5 font-mono-num text-xs"
                  />
                </label>
              )}

              <div className="space-y-1 md:col-span-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    API Key {data.aiSettings?.keyMasked ? `(Saved: ${data.aiSettings.keyMasked})` : ""}
                  </span>
                  {data.aiSettings?.keySource === "settings" && (
                    <button
                      type="button"
                      disabled={aiBusy}
                      onClick={() => void handleClearAiKey()}
                      className="text-[11px] font-medium text-[var(--status-rose)] hover:underline disabled:opacity-50"
                    >
                      Clear Saved Key
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  autoComplete="off"
                  value={aiApiKeyDraft}
                  onChange={e => setAiApiKeyDraft(e.target.value)}
                  placeholder={
                    data.aiSettings?.hasApiKey
                      ? `Saved (${data.aiSettings.keyMasked ?? "configured"}). Leave blank to keep existing key.`
                      : aiProvider === "gemini"
                        ? "Paste Gemini API key..."
                        : "Paste OpenRouter or OpenAI API key..."
                  }
                  className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs"
                />
              </div>

              <label className="space-y-1 md:col-span-2">
                <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                  Custom Reply Voice Instructions (Optional)
                </span>
                <textarea
                  rows={2}
                  value={aiCustomInstructions}
                  onChange={e => setAiCustomInstructions(e.target.value)}
                  placeholder="e.g. Keep answers grounded in practical VRAM/homelab benchmarks, friendly and concise."
                  className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs"
                />
              </label>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={aiBusy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Save AI Settings
              </button>
            </div>
          </form>
        </div>
      )}

      {tab === "sets" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <form
            onSubmit={async e => {
              e.preventDefault();
              if (!setName.trim()) return;
              await runAction("Posting set added.", async () => {
                await api.post("/api/posting-sets", {
                  name: setName.trim(),
                  timezone: "America/Toronto",
                  slots: [0, 1, 2, 3, 4, 5, 6].map(dayOfWeek => ({ dayOfWeek, time: setTime })),
                  platforms: ["youtube", "tiktok", "instagram", "x"],
                });
                setSetName("");
                await onRefresh();
              });
            }}
            className="vsp-card space-y-3 rounded-xl p-4"
          >
            <h3 className="text-sm font-semibold">New Posting Set</h3>
            <input required placeholder="Daily 10 AM Creator Window" value={setName} onChange={e => setSetName(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <input type="time" value={setTime} onChange={e => setSetTime(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <button type="submit" className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent-primary)] py-2 text-xs font-semibold text-white">
              <Plus className="h-3.5 w-3.5" /> Add Posting Set
            </button>
          </form>
          <div className="space-y-2 lg:col-span-2">
            {data.postingSets.map(ps => (
              <div key={ps.id} className="vsp-card flex items-center justify-between rounded-xl px-4 py-3 text-xs">
                <div>
                  <div className="font-semibold">{ps.name}</div>
                  <div className="text-[11px] text-[var(--text-muted)] font-mono-num">
                    {ps.timezone} · {ps.slots.length} weekly slots · {ps.platforms.join(", ")}
                  </div>
                </div>
                <button type="button" onClick={() => api.del(`/api/posting-sets/${ps.id}`).then(onRefresh)} className="text-rose-400 hover:text-rose-300" aria-label="Delete posting set">
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            {data.postingSets.length === 0 && <div className="vsp-card rounded-xl p-6 text-center text-xs text-[var(--text-muted)]">No posting sets created yet.</div>}
          </div>
        </div>
      )}

      {tab === "signatures" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <form
            onSubmit={async e => {
              e.preventDefault();
              if (!sigName.trim() || !sigBody.trim()) return;
              await runAction("Signature saved.", async () => {
                await api.post("/api/signatures", { name: sigName.trim(), body: sigBody.trim(), autoAppend: true });
                setSigName("");
                setSigBody("");
                await onRefresh();
              });
            }}
            className="vsp-card space-y-3 rounded-xl p-4"
          >
            <h3 className="text-sm font-semibold">New Signature CTA</h3>
            <input required placeholder="Subscribe CTA Footer" value={sigName} onChange={e => setSigName(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <textarea required rows={3} placeholder="Follow for daily archive drops." value={sigBody} onChange={e => setSigBody(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <button type="submit" className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent-primary)] py-2 text-xs font-semibold text-white">
              <Plus className="h-3.5 w-3.5" /> Save Signature
            </button>
          </form>
          <div className="space-y-2 lg:col-span-2">
            {data.signatures.map(sig => (
              <div key={sig.id} className="vsp-card flex items-start justify-between rounded-xl px-4 py-3 text-xs">
                <div>
                  <div className="font-semibold">{sig.name} {sig.autoAppend && <span className="ml-1 text-[10px] text-emerald-400">(auto-append)</span>}</div>
                  <p className="mt-1 whitespace-pre-wrap text-[var(--text-secondary)]">{sig.body}</p>
                </div>
                <button type="button" onClick={() => api.del(`/api/signatures/${sig.id}`).then(onRefresh)} className="text-rose-400" aria-label="Delete signature">
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            {data.signatures.length === 0 && <div className="vsp-card rounded-xl p-6 text-center text-xs text-[var(--text-muted)]">No signatures yet.</div>}
          </div>
        </div>
      )}

      {tab === "plugs" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <form
            onSubmit={async e => {
              e.preventDefault();
              if (!plugName.trim()) return;
              await runAction("Automation plug added.", async () => {
                await api.post("/api/plugs", {
                  name: plugName.trim(),
                  scope: plugScope,
                  triggerType: "on_publish",
                  actionType: "follow_up_comment",
                });
                setPlugName("");
                await onRefresh();
              });
            }}
            className="vsp-card space-y-3 rounded-xl p-4"
          >
            <h3 className="text-sm font-semibold">New Automation Plug</h3>
            <input required placeholder="Delayed First Comment Plug" value={plugName} onChange={e => setPlugName(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <select value={plugScope} onChange={e => setPlugScope(e.target.value as "internal" | "global")} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs">
              <option value="internal">Internal Workspace Plug</option>
              <option value="global">Global All-Channel Plug</option>
            </select>
            <button type="submit" className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent-primary)] py-2 text-xs font-semibold text-white">
              <Plus className="h-3.5 w-3.5" /> Add Plug
            </button>
          </form>
          <div className="space-y-2 lg:col-span-2">
            {data.plugs.map(plug => (
              <div key={plug.id} className="vsp-card flex items-center justify-between rounded-xl px-4 py-3 text-xs">
                <div>
                  <div className="font-semibold">{plug.name} <span className="ml-1.5 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent-primary)]">{plug.scope}</span></div>
                  <div className="text-[11px] text-[var(--text-muted)]">{plug.triggerType} -&gt; {plug.actionType}</div>
                </div>
                <button type="button" onClick={() => api.del(`/api/plugs/${plug.id}`).then(onRefresh)} className="text-rose-400" aria-label="Delete plug">
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            {data.plugs.length === 0 && <div className="vsp-card rounded-xl p-6 text-center text-xs text-[var(--text-muted)]">No automation plugs registered yet.</div>}
          </div>
        </div>
      )}

      {tab === "rss" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <form
            onSubmit={async e => {
              e.preventDefault();
              if (!rssName.trim() || !rssUrl.trim()) return;
              await runAction("RSS feed added.", async () => {
                await api.post("/api/rss", {
                  name: rssName.trim(),
                  feedUrl: rssUrl.trim(),
                  channelId: rssChannel || data.channels[0]?.id,
                  platforms: ["x"],
                  autoPublish: false,
                });
                setRssName("");
                setRssUrl("");
                await onRefresh();
              });
            }}
            className="vsp-card space-y-3 rounded-xl p-4"
          >
            <h3 className="text-sm font-semibold">Add RSS / Atom Feed</h3>
            <input required placeholder="Engineering Blog Feed" value={rssName} onChange={e => setRssName(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <input required placeholder="https://example.com/rss.xml" value={rssUrl} onChange={e => setRssUrl(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <select value={rssChannel} onChange={e => setRssChannel(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs">
              {data.channels.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <button type="submit" className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent-primary)] py-2 text-xs font-semibold text-white">
              <Plus className="h-3.5 w-3.5" /> Add Feed
            </button>
          </form>
          <div className="space-y-2 lg:col-span-2">
            {data.rssFeeds.map(feed => (
              <div key={feed.id} className="vsp-card flex items-center justify-between rounded-xl px-4 py-3 text-xs">
                <div className="min-w-0">
                  <div className="font-semibold">{feed.name}</div>
                  <div className="truncate tabular-nums text-xs text-[var(--text-muted)]">{feed.feedUrl}</div>
                  {feed.lastError && <div className="text-[11px] text-rose-400">{feed.lastError}</div>}
                </div>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => api.post(`/api/rss/${feed.id}/sync`).then(onRefresh)} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]">
                    <RefreshCw className="h-3 w-3" /> Sync
                  </button>
                  <button type="button" onClick={() => api.del(`/api/rss/${feed.id}`).then(onRefresh)} className="text-rose-400" aria-label="Delete feed">
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
            {data.rssFeeds.length === 0 && <div className="vsp-card rounded-xl p-6 text-center text-xs text-[var(--text-muted)]">No RSS feeds configured.</div>}
          </div>
        </div>
      )}

      {tab === "webhooks" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <form
            onSubmit={async e => {
              e.preventDefault();
              if (!hookName.trim() || !hookUrl.trim()) return;
              await runAction("Webhook added.", async () => {
                await api.post("/api/webhooks", {
                  name: hookName.trim(),
                  targetUrl: hookUrl.trim(),
                  events: hookEvents.length > 0 ? hookEvents : ["*"],
                });
                setHookName("");
                setHookUrl("");
                await onRefresh();
              });
            }}
            className="vsp-card space-y-3 rounded-xl p-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                <Bell className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                Add Alert Webhook
              </h3>
              {isDiscordUrl(hookUrl) && (
                <span className="rounded-full border border-indigo-500/40 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-300">
                  Discord Embeds
                </span>
              )}
            </div>
            <input required placeholder="Discord Alerts" value={hookName} onChange={e => setHookName(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <input required placeholder="https://discord.com/api/webhooks/..." value={hookUrl} onChange={e => setHookUrl(e.target.value)} className="vsp-input w-full rounded-lg px-3 py-1.5 text-xs" />
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">Trigger Events</div>
              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                {WEBHOOK_EVENT_OPTIONS.map(ev => (
                  <label key={ev.id} className="flex items-center gap-1.5 cursor-pointer text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={hookEvents.includes(ev.id)}
                      onChange={() => toggleHookEvent(ev.id)}
                      className="h-3 w-3 rounded accent-[var(--accent-primary)]"
                    />
                    <span className="truncate">{ev.label}</span>
                  </label>
                ))}
              </div>
            </div>
            <button type="submit" className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent-primary)] py-2 text-xs font-semibold text-white">
              <Plus className="h-3.5 w-3.5" /> Add Webhook
            </button>
          </form>
          <div className="space-y-2 lg:col-span-2">
            {data.webhooks.map(w => (
              <div key={w.id} className="vsp-card flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{w.name}</span>
                    {isDiscordUrl(w.targetUrl) && (
                      <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-300">
                        Discord
                      </span>
                    )}
                    {typeof w.lastStatus === "number" && (
                      <span className={`rounded px-1.5 py-0.5 font-mono-num text-[10px] font-semibold ${
                        w.lastStatus >= 200 && w.lastStatus < 300
                          ? "bg-emerald-500/15 text-emerald-400"
                          : "bg-rose-500/15 text-rose-400"
                      }`}>
                        HTTP {w.lastStatus}
                      </span>
                    )}
                  </div>
                  <div className="truncate tabular-nums text-xs text-[var(--text-muted)]">{w.targetUrl}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 tabular-nums text-xs text-[var(--text-secondary)]">
                    <span>Events: {w.events.join(", ")}</span>
                    {w.lastDeliveredAt && <span>· Last sent {formatRelativeTime(w.lastDeliveredAt)}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={testingHookId === w.id}
                    onClick={() => void handleTestWebhook(w.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    <Send className="h-3 w-3 text-[var(--accent-primary)]" />
                    {testingHookId === w.id ? "Sending..." : "Send Test"}
                  </button>
                  <button type="button" onClick={() => api.del(`/api/webhooks/${w.id}`).then(onRefresh)} className="text-rose-400" aria-label="Delete webhook">
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
            {data.webhooks.length === 0 && <div className="vsp-card rounded-xl p-6 text-center text-xs text-[var(--text-muted)]">No outbound webhooks registered.</div>}
          </div>
        </div>
      )}
    </div>
  );
}
