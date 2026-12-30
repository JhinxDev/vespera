import { useMemo, useState, type FormEvent } from "react";
import { api } from "../../api";
import type { AiProviderKind, AiReplySettings } from "../../types";
import { DeleteButton } from "../DeleteButton";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { AI_DEFAULTS, aiForm, switchProvider, type AiForm } from "./ai";
import { hasEdits, shownValues, withEdit, withoutSent, type Edits } from "./edits";
import { useKept } from "./useKept";

interface Props {
  settings: AiReplySettings | undefined;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const NONE: Edits<AiForm> = {};

export function AiPanel({ settings, onNotify, onRefresh }: Props) {
  const saved = useMemo(() => aiForm(settings), [settings]);
  const [edits, setEdits] = useKept("automations.ai", NONE);
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const values = shownValues(saved, edits);
  const unsaved = hasEdits(edits) || key.trim() !== "";
  const set = <K extends keyof AiForm>(field: K, value: AiForm[K]) =>
    setEdits(current => withEdit(current, saved, field, value));

  async function save(e: FormEvent) {
    e.preventDefault();
    const sent = edits;
    setSaving(true);
    try {
      await api.put("/api/ai/settings", {
        provider: values.provider,
        model: values.model.trim(),
        baseUrl: values.baseUrl.trim(),
        customInstructions: values.customInstructions.trim(),
        ...(key.trim() ? { apiKey: key.trim() } : {}),
      });
      setKey("");
      await onRefresh();
      setEdits(current => withoutSent(current, sent));
      onNotify("success", "Reply suggestion settings saved.");
    } catch (error) {
      onNotify("error", error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  const source =
    settings?.keySource === "settings" ? "saved here" : settings?.keySource === "env" ? "set on the server" : null;

  return (
    <form onSubmit={save} aria-labelledby="ai-title" className="vsp-card space-y-3 p-5">
      <div>
        <h2 id="ai-title" className="text-base font-semibold text-[var(--text-primary)]">
          Reply suggestions
        </h2>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          An AI drafts replies in Comments. Nothing is sent until you send it.
        </p>
        <p className={`mt-1 text-[13px] ${settings?.hasApiKey ? "text-[var(--text-success)]" : "text-[var(--text-warning)]"}`}>
          {settings?.hasApiKey ? `An API key is ${source ?? "set"}.` : "Add an API key to turn suggestions on."}
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Provider">
          {control => (
            <select
              {...control}
              className="vsp-input vsp-field"
              value={values.provider}
              onChange={e => setEdits(current => switchProvider(current, saved, e.target.value as AiProviderKind))}
            >
              <option value="gemini">Google Gemini</option>
              <option value="openai_compatible">OpenRouter, OpenAI or similar</option>
            </select>
          )}
        </Field>
        <Field label="Model">
          {control => (
            <input
              {...control}
              required
              className="vsp-input vsp-field"
              placeholder={AI_DEFAULTS[values.provider].model}
              value={values.model}
              onChange={e => set("model", e.target.value)}
            />
          )}
        </Field>
      </div>
      {values.provider === "openai_compatible" && (
        <Field label="Server address">
          {control => (
            <input
              {...control}
              required
              type="url"
              className="vsp-input vsp-field"
              placeholder={AI_DEFAULTS.openai_compatible.baseUrl}
              value={values.baseUrl}
              onChange={e => set("baseUrl", e.target.value)}
            />
          )}
        </Field>
      )}
      <Field
        label="API key"
        hint={settings?.keyMasked ? `Current key: ${settings.keyMasked}. Leave empty to keep it.` : undefined}
      >
        {control => (
          <input
            {...control}
            type="password"
            autoComplete="off"
            className="vsp-input vsp-field"
            value={key}
            onChange={e => setKey(e.target.value)}
          />
        )}
      </Field>
      <Field label="How replies should sound (optional)">
        {control => (
          <textarea
            {...control}
            rows={3}
            className="vsp-input vsp-field"
            placeholder="Friendly and short. Answer the question first."
            value={values.customInstructions}
            onChange={e => set("customInstructions", e.target.value)}
          />
        )}
      </Field>

      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={unsaved ? "vsp-button-primary" : "vsp-button"} disabled={!unsaved || saving}>
          {saving ? "Saving" : "Save"}
        </button>
        {unsaved && (
          <button
            type="button"
            className="vsp-button"
            disabled={saving}
            onClick={() => {
              setEdits(() => NONE);
              setKey("");
            }}
          >
            Discard
          </button>
        )}
        {settings?.keySource === "settings" && (
          <DeleteButton
            label="Delete saved key"
            title="Delete the saved API key?"
            description="Suggestions stop until you add a key again."
            confirmLabel="Delete key"
            doneMessage="API key deleted."
            className="vsp-button text-[var(--text-danger)]"
            onNotify={onNotify}
            onDelete={async () => {
              await api.put("/api/ai/settings", { provider: saved.provider, clearApiKey: true });
              setKey("");
              await onRefresh();
            }}
          >
            Delete saved key
          </DeleteButton>
        )}
      </div>
    </form>
  );
}
