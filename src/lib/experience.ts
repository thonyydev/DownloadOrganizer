import type { Preferences, Preview, Progress } from "./api";
import { t } from "./i18n";

export interface PreferencesDraft { base: Preferences; value: Preferences }
export interface Action {
  kind: "preview" | "organize" | "undo" | "save" | "refresh" | "monitor";
  phase: Progress["phase"];
  progress?: Progress;
  operationId?: number;
  error?: string;
  showLoading?: boolean;
}

// The holiday decorations show from December 1 to January 6. VITE_HOLIDAY=1 forces them on in development, to test outside the season.
export const holidaySeason = (date = new Date()) => (import.meta.env.DEV && import.meta.env.VITE_HOLIDAY === "1") || date.getMonth() === 11 || (date.getMonth() === 0 && date.getDate() <= 6);

// The year in review is about the year that is ending, from December 1 to January 31. VITE_HOLIDAY=1 also opens it in development.
export function reviewYear(date = new Date()) {
  if (date.getMonth() === 0) return date.getFullYear() - 1;
  return date.getMonth() === 11 || (import.meta.env.DEV && import.meta.env.VITE_HOLIDAY === "1") ? date.getFullYear() : null;
}

export function samePreferences(a: Preferences, b: Preferences) {
  return a.source === b.source && a.destination === b.destination && a.automatic === b.automatic && a.theme === b.theme && a.language === b.language && a.notifications === b.notifications && a.updates === b.updates && a.autostart === b.autostart && a.context_menu === b.context_menu && a.seasonal === b.seasonal && JSON.stringify(a.rules) === JSON.stringify(b.rules) && JSON.stringify(a.extra_sources) === JSON.stringify(b.extra_sources)
    && [...a.enabled_categories].sort().join("\n") === [...b.enabled_categories].sort().join("\n");
}

export function reconcileDraft(current: PreferencesDraft | null, remote: Preferences): PreferencesDraft {
  if (!current || samePreferences(current.base, current.value) || samePreferences(current.value, remote)) {
    return { base: remote, value: remote };
  }
  return current;
}

export function previewIssue(preview: Preview, activeId: number | null, now: number) {
  if (now < preview.created * 1000 || now >= (preview.created + 300) * 1000) return t("This preview expired. Refresh it and review the files again.");
  if (activeId !== preview.id) return t("Another operation invalidated this preview. Refresh it before confirming.");
  return "";
}

export function errorMessage(error: unknown) {
  return String(error).replace(/^(PREVIEW_INVALID|PREFERENCES_CHANGED):\s*/, "");
}

export function isRunning(action: Action | null) {
  return action?.phase === "preparing" || action?.phase === "organizing";
}
