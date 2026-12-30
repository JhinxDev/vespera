import type { AutomationSettings } from "../../types";
import type { Edits } from "./edits";

/** The smallest and largest number each field takes, and what it is when nothing is saved. */
const NUMBER_FIELDS = {
  sessionWatchdogHours: { min: 1, max: 168, fallback: 12 },
  analyticsAutoSyncHours: { min: 1, max: 168, fallback: 24 },
  rssAutoSyncMinutes: { min: 5, max: 1440, fallback: 60 },
  commentsAutoSyncMinutes: { min: 10, max: 1440, fallback: 60 },
  holdAfterOfflineMinutes: { min: 5, max: 10080, fallback: 30 },
} as const;

export type NumberField = keyof typeof NUMBER_FIELDS;
export type SwitchField = "sessionWatchdogEnabled" | "analyticsAutoSyncEnabled" | "rssAutoSyncEnabled" | "commentsAutoSyncEnabled";

/** Numbers stay text while they are typed, so a field can be empty for a moment. */
export type ChecksForm = Record<NumberField, string> & Record<SwitchField, boolean>;

export function checksForm(settings: Partial<AutomationSettings> | undefined): ChecksForm {
  const number = (field: NumberField) => String(settings?.[field] ?? NUMBER_FIELDS[field].fallback);
  return {
    sessionWatchdogEnabled: settings?.sessionWatchdogEnabled ?? true,
    sessionWatchdogHours: number("sessionWatchdogHours"),
    analyticsAutoSyncEnabled: settings?.analyticsAutoSyncEnabled ?? true,
    analyticsAutoSyncHours: number("analyticsAutoSyncHours"),
    rssAutoSyncEnabled: settings?.rssAutoSyncEnabled ?? true,
    rssAutoSyncMinutes: number("rssAutoSyncMinutes"),
    commentsAutoSyncEnabled: settings?.commentsAutoSyncEnabled ?? true,
    commentsAutoSyncMinutes: number("commentsAutoSyncMinutes"),
    holdAfterOfflineMinutes: number("holdAfterOfflineMinutes"),
  };
}

/** Only what was changed goes to the server. `errors` is empty when all of it can be saved. */
export function checksPatch(edits: Edits<ChecksForm>): {
  patch: Partial<AutomationSettings>;
  errors: Partial<Record<NumberField, string>>;
} {
  const patch: Record<string, number | boolean> = {};
  const errors: Partial<Record<NumberField, string>> = {};
  for (const [key, value] of Object.entries(edits)) {
    if (typeof value === "boolean") {
      patch[key] = value;
      continue;
    }
    const { min, max } = NUMBER_FIELDS[key as NumberField];
    const number = Number(value);
    if (value?.trim() && Number.isInteger(number) && number >= min && number <= max) patch[key] = number;
    else errors[key as NumberField] = `Enter a whole number from ${min} to ${max.toLocaleString("en-US")}.`;
  }
  return { patch: patch as Partial<AutomationSettings>, errors };
}
