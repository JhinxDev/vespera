import type { AiProviderKind, AiReplySettings } from "../../types";
import type { Edits } from "./edits";

export type AiForm = Pick<AiReplySettings, "provider" | "model" | "baseUrl" | "customInstructions">;

export const AI_DEFAULTS: Record<AiProviderKind, { model: string; baseUrl: string }> = {
  gemini: { model: "gemini-4-neon", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  openai_compatible: { model: "google/gemini-2.5-flash", baseUrl: "https://openrouter.ai/api/v1" },
};

export function aiForm(settings: AiReplySettings | undefined): AiForm {
  const provider = settings?.provider ?? "gemini";
  return {
    provider,
    model: settings?.model ?? AI_DEFAULTS[provider].model,
    baseUrl: settings?.baseUrl ?? AI_DEFAULTS[provider].baseUrl,
    customInstructions: settings?.customInstructions ?? "",
  };
}

/**
 * Picking another provider also moves a model and address that were still its defaults. Going back to the
 * saved provider takes those changes back.
 */
export function switchProvider(edits: Edits<AiForm>, saved: AiForm, provider: AiProviderKind): Edits<AiForm> {
  const { model, baseUrl, provider: _previous, ...rest } = edits;
  if (provider === saved.provider) return rest;
  const shown = { ...saved, ...edits };
  const other = AI_DEFAULTS[provider === "gemini" ? "openai_compatible" : "gemini"];
  return {
    ...rest,
    provider,
    model: !shown.model || shown.model === other.model ? AI_DEFAULTS[provider].model : shown.model,
    baseUrl: !shown.baseUrl || shown.baseUrl.includes(new URL(other.baseUrl).host) ? AI_DEFAULTS[provider].baseUrl : shown.baseUrl,
  };
}
