import { useState, type FormEvent } from "react";
import type { NotifyFn } from "../ToastStack";

/** Sends the form that adds one, says how it went and reads the lists again. */
export function useAdd(onNotify: NotifyFn, onRefresh: () => Promise<void>) {
  const [saving, setSaving] = useState(false);

  const submit = (done: string, send: () => Promise<unknown>) => async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      await send();
      onNotify("success", done);
      await onRefresh();
    } catch (error) {
      onNotify("error", error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return { saving, submit };
}
