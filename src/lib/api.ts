import { invoke, isTauri } from "@tauri-apps/api/core";
import { locale, t, type Language } from "./i18n";

export interface Category { id: string; name: string; extensions: string[] }
export interface Rule { pattern: string; folder: string; keep: boolean }
export interface Preferences { source: string; destination: string; automatic: boolean; enabled_categories: string[]; theme: "dark" | "light"; language: "system" | Language; notifications: boolean; updates: boolean; autostart: boolean; context_menu: boolean; rules: Rule[]; extra_sources: string[]; seasonal: boolean }
export interface FileEntry { name: string; path: string; extension: string; category: string; size: number; modified: number; destination: string; status: "ready" | "ignored" | "conflict"; reason: string | null; rename_to?: string | null }
// Totals for the share card: counts and sizes only, never file names or paths.
// The Statistics page's data for a period: counts and sizes, plus the names of the largest files.
export interface OperationStat { created: number; automatic: boolean; files: number; bytes: number }
export interface Statistics { operations: OperationStat[]; categories: [string, number, number][]; extensions: [string, number][]; largest: [string, number, string][]; undone: number; failed: number }
export interface Stats { files: number; bytes: number; automatic: number; operations: number; since: number | null; categories: [string, number][] }
export interface FoundMovement { id: number; operation_id: number; created: number; source: string; destination: string; status: string }
export interface Movement { id: number; source: string; destination: string; status: string; error: string | null; size: number }
export interface Operation { id: number; created: number; kind: string; movements: Movement[] }
export interface OperationSummary { id: number; created: number; kind: string; total: number; moved: number; undone: number; errors: number }
export interface HistoryPage { operations: OperationSummary[]; next_cursor: number | null }
export interface DestinationSummary { folders: [string, number][]; other_folders: number; other_files: number }
export interface Snapshot { preferences: Preferences; categories: Category[]; files: FileEntry[]; history: OperationSummary[]; history_cursor: number | null; monitoring: boolean; watch_error: string | null; scan_error: string | null; preview_id: number | null; language: Language; update_version: string | null }
// folder: one folder organized in place from File Explorer, instead of the saved folders.
export interface Preview { id: number; created: number; files: FileEntry[]; folder: string | null }
export interface FilePreview { data_url: string | null; width: number | null; height: number | null }
export interface MediaPreview { token: string; kind: "audio" | "video"; mime: string }
export interface Progress { completed: number; total: number; name: string; kind: string; operation_id?: number | null; phase: "preparing" | "organizing" | "completed" | "error" }

export const native = isTauri();
export const api = {
  snapshot: () => invoke<Snapshot>("snapshot"),
  history: (before: number | null) => invoke<HistoryPage>("history_page", { before }),
  operation: (operationId: number) => invoke<Operation>("operation_details", { operationId }),
  operationSummary: (operationId: number) => invoke<OperationSummary>("operation_summary", { operationId }),
  destinations: (operationId: number) => invoke<DestinationSummary>("operation_destinations", { operationId }),
  preview: (folder: string | null = null) => invoke<Preview>("preview", { folder }),
  takeRequestedFolder: () => invoke<string | null>("take_requested_folder"),
  filePreview: (file: FileEntry) => invoke<FilePreview>("file_preview", { path: file.path, size: file.size, modified: file.modified }),
  openMediaPreview: (file: FileEntry) => invoke<MediaPreview>("open_media_preview", { path: file.path, size: file.size, modified: file.modified }),
  closeMediaPreview: (token: string) => invoke<void>("close_media_preview", { token }),
  organize: (previewId: number, excluded: string[], renameConflicts: boolean) => invoke<number>("organize", { previewId, excluded, renameConflicts }),
  undo: (operationId: number) => invoke<void>("undo_operation", { operationId }),
  save: (preferences: Preferences, expected: Preferences) => invoke<Preferences>("save_preferences", { preferences, expected }),
  retryMonitoring: () => invoke<void>("retry_monitoring"),
  checkUpdate: () => invoke<string | null>("check_update"),
  installUpdate: () => invoke<void>("install_update"),
  openFolder: (which: "source" | "destination") => invoke<void>("open_folder", { which }),
  revealMovement: (operationId: number, movementId: number) => invoke<void>("reveal_movement", { operationId, movementId }),
  searchHistory: (query: string) => invoke<FoundMovement[]>("search_history", { query }),
  statistics: (since: number | null, until: number | null = null) => invoke<Statistics>("statistics", { since, until }),
  // The share card's all-time totals, from the same data as the Statistics page.
  stats: async (): Promise<Stats> => totals(await invoke<Statistics>("statistics", { since: null, until: null })),
  // Raw bytes: the backend asks where to save, so no path comes from the page.
  saveShareImage: (png: Uint8Array) => invoke<boolean>("save_share_image", png),
  // Each file as listed, so the backend can refuse one that changed since. Returns how many left.
  // A name, never an address: the backend holds the URLs.
  openLink: (which: "site" | "repository" | "feedback" | "bug" | "notices") => invoke<void>("open_link", { which }),
  trash: (files: FileEntry[]) => invoke<number>("trash_files", { files: files.map(file => [file.path, file.size, file.modified]) }),
};

/** The share card's totals from the Statistics page's data. */
export function totals({ operations, categories }: Statistics): Stats {
  const sum = (pick: (operation: OperationStat) => number) => operations.reduce((total, operation) => total + pick(operation), 0);
  return { files: sum(op => op.files), bytes: sum(op => op.bytes), automatic: sum(op => op.automatic ? op.files : 0), operations: operations.length, since: operations.length ? operations.reduce((first, op) => Math.min(first, op.created), Infinity) : null, categories: categories.map(([id, files]) => [id, files]) };
}

export function summarizeOperation(operation: Operation | OperationSummary): OperationSummary {
  if (!("movements" in operation)) return operation;
  let moved = 0, undone = 0, errors = 0;
  for (const movement of operation.movements) {
    if (movement.status === "moved") moved++;
    if (movement.status === "undone") undone++;
    if (movement.error || ["failed", "uncertain", "pending", "undo_pending"].includes(movement.status)) errors++;
  }
  return { id: operation.id, created: operation.created, kind: operation.kind, total: operation.movements.length, moved, undone, errors };
}

export function bytes(value: number) {
  if (!value) return "0 B";
  const unit = Math.min(Math.floor(Math.log(value) / Math.log(1024)), 3);
  return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(value / 1024 ** unit)} ${["B", "KB", "MB", "GB"][unit]}`;
}
export function date(value: number, now = Date.now()) {
  const midnight = (time: number) => new Date(time).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(now) - midnight(value)) / 86_400_000);
  if (days !== 0 && days !== 1) return new Intl.DateTimeFormat(locale(), { dateStyle: "short", timeStyle: "short" }).format(value);
  // "today" and "yesterday" come from the platform in every language.
  const day = new Intl.RelativeTimeFormat(locale(), { numeric: "auto" }).format(-days, "day");
  return `${day[0].toLocaleUpperCase(locale()) + day.slice(1)}, ${new Intl.DateTimeFormat(locale(), { timeStyle: "short" }).format(value)}`;
}
export function basename(path: string) { return path.split(/[\\/]/).pop() || path; }
// Presentation only: keep original paths for identities, persistence and native commands.
export function displayPath(path: string): string {
  if (/^\\\\\?\\[a-z]:\\/i.test(path)) return path.slice(4);
  const unc = /^\\\\\?\\UNC\\([^\\]+)\\([^\\]+)(?:\\|$)/i.exec(path);
  if (unc && ![".", "..", "?"].includes(unc[1]) && ![".", ".."].includes(unc[2])) return "\\\\" + path.slice(8);
  return path;
}
export function statusLabel(status: string) {
  switch (status) {
    case "ready": return t("Ready");
    case "ignored": return t("Ignored");
    case "conflict": return t("Conflict");
    case "moved": return t("Organized");
    case "undone": return t("Undone");
    case "failed": return t("Failed");
    case "uncertain": case "undo_pending": return t("Check");
    case "pending": return t("Interrupted");
    default: return status;
  }
}
