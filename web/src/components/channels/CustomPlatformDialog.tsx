import { useState, type FormEvent } from "react";
import { api, normalizeUrlInput } from "../../api";
import { Dialog } from "../Dialog";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { failure } from "./useChannelActions";

interface Props {
  onClose: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

export function CustomPlatformDialog({ onClose, onNotify, onRefresh }: Props) {
  const [form, setForm] = useState({ name: "", loginUrl: "", composeUrl: "", accent: "#3B82F6", webhook: false });
  const [saving, setSaving] = useState(false);
  const set = (change: Partial<typeof form>) => setForm(current => ({ ...current, ...change }));

  async function add(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.post("/api/platforms", {
        id: form.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name: form.name.trim(),
        accentHex: form.accent,
        loginUrl: normalizeUrlInput(form.loginUrl),
        composeUrl: normalizeUrlInput(form.composeUrl) || normalizeUrlInput(form.loginUrl),
        authModes: form.webhook ? ["webhook", "edge_studio"] : ["edge_studio", "custom_web"],
      });
      onNotify("success", `${form.name.trim()} added.`);
      onClose();
      await onRefresh();
    } catch (error) {
      onNotify("error", failure(error));
      setSaving(false);
    }
  }

  const text = (label: string, key: "name" | "loginUrl" | "composeUrl", props: { required?: boolean; hint?: string }) => (
    <Field label={label} hint={props.hint}>
      {control => (
        <input {...control} required={props.required} className="vsp-input vsp-field" value={form[key]} onChange={e => set({ [key]: e.target.value })} />
      )}
    </Field>
  );

  return (
    <Dialog
      title="Add your own platform"
      description="For a site that Vespera does not know yet."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="vsp-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="add-platform" className="vsp-button-primary" disabled={saving}>
            {saving ? "Adding" : "Add platform"}
          </button>
        </>
      }
    >
      <form id="add-platform" onSubmit={add} className="space-y-3">
        {text("Name", "name", { required: true })}
        {text("Sign-in page address", "loginUrl", { required: true })}
        {text("Posting page address", "composeUrl", { hint: "Leave empty to use the sign-in page." })}
        <Field label="Colour">
          {control => (
            <input {...control} type="color" className="vsp-tap h-9 w-20 cursor-pointer rounded bg-transparent" value={form.accent} onChange={e => set({ accent: e.target.value })} />
          )}
        </Field>
        <label className="vsp-check">
          <input type="checkbox" checked={form.webhook} onChange={e => set({ webhook: e.target.checked })} />
          Posts can also be sent to your own web address
        </label>
      </form>
    </Dialog>
  );
}
