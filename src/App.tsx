import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Tooltip } from "radix-ui";
import { ArrowDownToLine, ArrowRight, BarChart3, FolderDown, FolderOpen, History, LayoutDashboard, Loader2, PanelLeftClose, PanelLeftOpen, PencilLine, RefreshCw, Gift, Settings2, Share2, Snowflake } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Overview } from "@/components/overview";
import { HistoryView } from "@/components/history";
import { FilesPage } from "@/components/files-page";
import { FilePreviewDialog } from "@/components/file-preview-dialog";
import { ShareStats } from "@/components/share-stats";
import { YearReview, YearReviewBanner } from "@/components/year-review";
import { StatisticsView } from "@/components/statistics";
import { Settings, type SettingsTab } from "@/components/settings";
import { SettingsActions } from "@/components/settings-actions";
import { OperationDialogs } from "@/components/operation-dialogs";
import { Guide, welcomeFor } from "@/components/guide";
import { OperationFeedback } from "@/components/operation-feedback";
import { ProblemNotice } from "@/components/problem-notice";
import { NavigationIndicator, PageTransition, useContentMotion, usePagePosition } from "@/components/motion/transitions";
import { useMotionAllowed } from "@/components/motion/feedback";
import { AnimatePresence, MotionConfig } from "motion/react";
import { SuccessNotice } from "@/components/success-notice";
import { errorMessage, holidaySeason, reviewYear, isRunning, previewIssue, reconcileDraft, samePreferences, type Action, type PreferencesDraft } from "@/lib/experience";
import { api, basename, date, displayPath, native, summarizeOperation, type FileEntry, type Operation, type OperationSummary, type Preview, type Progress, type Snapshot } from "@/lib/api";
import { useHistoryPages } from "@/lib/use-history";
import { createProgressPresenter } from "@/lib/progress";
import { plural } from "@/lib/utils";
import { setLanguage, t, useLanguage } from "@/lib/i18n";
import { AudioProvider, useAudioFeedback } from "@/components/audio/audio-provider";
import { operationSound } from "@/lib/sounds";
import { version } from "../package.json";
import brandPrimary from "@/assets/branding/symbol-primary.svg";
import brandWhite from "@/assets/branding/symbol-white.svg";
import "./App.css";

const sidebarKey = "download-organizer-sidebar";
const pages = [{ id: "dashboard", name: () => t("Overview"), icon: LayoutDashboard }, { id: "files", name: () => t("Files"), icon: FolderOpen }, { id: "history", name: () => t("History"), icon: History }, { id: "statistics", name: () => t("Statistics"), icon: BarChart3 }, { id: "settings", name: () => t("Settings"), icon: Settings2 }] as const;
const noFiles: FileEntry[] = [];
/** A tooltip to the right, only while the sidebar shows just icons. Always rendered, so toggling keeps the same buttons and their focus. */
function SidebarTip({ show, label, children }: { show: boolean; label: ReactNode; children: ReactElement }) {
  return <Tooltip.Root open={show ? undefined : false}><Tooltip.Trigger asChild>{children}</Tooltip.Trigger><Tooltip.Portal><Tooltip.Content className="path-tooltip sidebar-tip" side="right" sideOffset={8}>{label}</Tooltip.Content></Tooltip.Portal></Tooltip.Root>;
}

export default function App() {
  // Motion 14 reads the OS setting once; this follows it live, like the app's own animations.
  return <MotionConfig reducedMotion={useMotionAllowed() ? "never" : "always"}><AudioProvider><OrganizerApp /></AudioProvider></MotionConfig>;
}
function OrganizerApp() {
  useLanguage();
  const audio = useAudioFeedback();
  const [page, setCurrentPage] = useState<(typeof pages)[number]["id"]>("dashboard");
  const [data, setData] = useState<Snapshot | null>(null);
  // Kept here, so Settings reopens on the tab it was left on, and notices can open the right one.
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("folders");
  const [draft, setDraft] = useState<PreferencesDraft | null>(null);
  const [loading, setLoading] = useState(native);
  const [busy, setBusy] = useState(false);
  // Tells once per holiday season that the decorations can be turned off. The season of January belongs to the year before.
  const season = String(new Date().getFullYear() - (new Date().getMonth() === 0 ? 1 : 0));
  const [holidayNotice, setHolidayNotice] = useState(() => localStorage.getItem("download-organizer-holiday-notice") !== season);
  const [error, setError] = useState("");
  // A flag, not the text: a save can change the language, so the notice is translated when shown.
  const [saved, setSaved] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [viewedFile, setViewedFile] = useState<FileEntry | null>(null);
  const filePreviewFocus = useRef<HTMLButtonElement | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [clock, setClock] = useState(Date.now());
  const [undoTarget, setUndoTarget] = useState<Operation | null>(null);
  const [detailOperation, setDetailOperation] = useState<Operation | OperationSummary>();
  const detailId = useRef<number | null>(null);
  const detailsNeeded = useRef(false);
  const [openingUndo, setOpeningUndo] = useState<number | null>(null);
  const historyPages = useHistoryPages();
  const { sync: syncHistory, upsert: upsertHistory } = historyPages;
  const [action, setAction] = useState<Action | null>(null);
  const [automatic, setAutomatic] = useState<Action | null>(null);
  const [closeRequested, setCloseRequested] = useState(false);
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  // Rules match in order, so the new one goes first to win over broader rules. An exact name never holds * or ?.
  const keepFile = (file: FileEntry) => {
    setDraft(current => current && !current.value.rules.some(rule => rule.keep && rule.pattern === file.name) ? { ...current, value: { ...current.value, rules: [{ pattern: file.name, folder: "", keep: true }, ...current.value.rules] } } : current);
    openSettings("rules");
  };
  const openDestination = () => { api.openFolder("destination").catch(e => setError(errorMessage(e))); };
  const [expanded, setExpanded] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const busyRef = useRef(false);
  const autoBusyRef = useRef(false);
  const dirtyRef = useRef(false);
  const automaticRef = useRef(false);
  const organizeCount = useRef(0);
  const closeBypass = useRef(false);
  const actionKind = useRef<Action["kind"] | null>(null);
  const manualProgress = useMemo(() => createProgressPresenter(progress => {
    if (progress.operation_id != null) detailId.current = progress.operation_id;
    setAction(current => current ? { ...current, progress, operationId: progress.operation_id ?? current.operationId, phase: progress.phase } : current);
  }), []);
  const automaticProgress = useMemo(() => createProgressPresenter(progress => {
    setAutomatic({ kind: "organize", phase: progress.phase, progress, operationId: progress.operation_id ?? undefined });
  }), []);
  const refreshVersion = useRef(0);
  const mainHeading = useRef<HTMLHeadingElement>(null);
  const setPage = usePagePosition(page, mainHeading, setCurrentPage);
  const openSettings = (tab: SettingsTab) => { setSettingsTab(tab); setPage("settings"); };
  // A click on the "files organized" notification lands on the history.
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let stop: UnlistenFn | undefined;
    listen("open-history", () => setPage("history")).then(fn => { if (disposed) fn(); else stop = fn; }).catch(() => {});
    return () => { disposed = true; stop?.(); };
  }, [setPage]);
  // "Organize with Download Organizer" in File Explorer: preview that folder once the app has loaded.
  const takeFolder = useRef(() => {});
  takeFolder.current = () => {
    api.takeRequestedFolder().then(folder => {
      if (!folder) return;
      if (busyRef.current || autoBusyRef.current) { setError(t("Wait for the current action to finish, then try again from File Explorer.")); return; }
      closeDialogs(); void updatePreview(folder);
    }).catch(e => setError(errorMessage(e)));
  };
  const loaded = !!data;
  useEffect(() => {
    if (!native || !loaded) return;
    takeFolder.current();
    let disposed = false;
    let stop: UnlistenFn | undefined;
    listen("organize-folder", () => takeFolder.current()).then(fn => { if (disposed) fn(); else stop = fn; }).catch(() => {});
    return () => { disposed = true; stop?.(); };
  }, [loaded]);
  // Ctrl+S saves the settings draft, as in any editor.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
      // WebView2 would otherwise offer to save the page.
      event.preventDefault();
      if (page === "settings" && !document.querySelector("[role=dialog]")) void saveDraft();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  // Ctrl+1 to Ctrl+4 switch pages, but never behind an open dialog.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const index = Number(event.key) - 1;
      if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || !pages[index] || document.querySelector("[role=dialog]")) return;
      event.preventDefault();
      setPage(pages[index].id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setPage]);
  const themeRef = useContentMotion(data?.preferences.theme ?? "dark", useMotionAllowed(), false, "theme");
  const mainDirty = !!draft && !samePreferences(draft.base, draft.value);
  const dirty = mainDirty || audio.dirty;
  dirtyRef.current = dirty;
  automaticRef.current = !!data?.preferences.automatic;
  const external = draft && data && !samePreferences(draft.base, data.preferences) ? data.preferences : null;

  const refresh = useCallback(async (propagate = false) => {
    if (!native) return;
    const version = ++refreshVersion.current;
    try {
      const next = await api.snapshot();
      if (version === refreshVersion.current) {
        setData(next);
        setDraft(current => reconcileDraft(current, next.preferences));
        syncHistory({ operations: next.history, next_cursor: next.history_cursor });
      }
      const id = detailId.current;
      const detail = id === null ? undefined : await (detailsNeeded.current ? api.operation(id) : api.operationSummary(id));
      if (detail && version === refreshVersion.current && detailId.current === id) {
        setDetailOperation(detail); upsertHistory(summarizeOperation(detail));
      }
      return { ...next, detail };
    } catch (e) {
      if (version === refreshVersion.current) setError(errorMessage(e));
      if (propagate) throw e;
    } finally { if (version === refreshVersion.current) setLoading(false); }
  }, [syncHistory, upsertHistory]);

  useEffect(() => {
    void refresh();
    if (!native) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    manualProgress.reset(); automaticProgress.reset();
    Promise.all([
      listen<Progress>("organizer-progress", event => {
        if (disposed) return;
        const progress = event.payload;
        if (progress.kind === "automatic") {
          if (progress.phase === "preparing" && progress.completed === 0 && progress.operation_id == null) automaticProgress.reset();
          if (automaticProgress.push(progress)) {
            autoBusyRef.current = progress.phase === "preparing" || progress.phase === "organizing";
            if (!autoBusyRef.current) void refresh();
          }
        } else if (busyRef.current && ((actionKind.current === "organize" && progress.kind === "manual") || (actionKind.current === "undo" && progress.kind === "undo"))) {
          manualProgress.push(progress);
        }
      }),
      listen("organizer-changed", () => {
        if (disposed) return;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => { void refresh(); }, 600);
      }),
    ]).then(items => { if (disposed) items.forEach(fn => fn()); else unlisteners.push(...items); }).catch(e => setError(errorMessage(e)));
    return () => { disposed = true; unlisteners.forEach(fn => fn()); if (timer.current) clearTimeout(timer.current); manualProgress.stop(); automaticProgress.stop(); };
  }, [refresh, manualProgress, automaticProgress]);
  useLayoutEffect(() => { document.documentElement.classList.toggle("dark", data?.preferences.theme !== "light"); }, [data?.preferences.theme]);
  useLayoutEffect(() => { if (data) setLanguage(data.language); }, [data]);
  useEffect(() => () => clearTimeout(feedbackTimer.current), []);
  const [welcome, setWelcome] = useState<"onboarding" | "news" | null>(null);
  const [sharing, setSharing] = useState(false);
  const [review, setReview] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(sidebarKey) === "collapsed");
  const toggleSidebar = () => { localStorage.setItem(sidebarKey, collapsed ? "expanded" : "collapsed"); setCollapsed(!collapsed); };
  const year = reviewYear();
  const [trashed, setTrashed] = useState<number | null>(null);
  const welcomed = useRef(false);
  // Decided once, from the first snapshot: its history tells an update from a new install.
  useEffect(() => {
    if (!data || welcomed.current) return;
    welcomed.current = true;
    setWelcome(welcomeFor(data.history.length > 0));
  }, [data]);
  useEffect(() => {
    if (!preview) return;
    setClock(Date.now());
    const interval = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [preview]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current || busyRef.current || autoBusyRef.current) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", beforeUnload);
    let disposed = false;
    let unlisteners: UnlistenFn[] = [];
    if (native) {
      const appWindow = getCurrentWindow();
      Promise.all([
        appWindow.onCloseRequested(event => {
          if (closeBypass.current) return;
          // A running automatic batch keeps going in the tray; it only blocks a real exit.
          if (dirtyRef.current || busyRef.current || (autoBusyRef.current && !automaticRef.current)) {
            event.preventDefault(); setCloseRequested(true);
          } else if (automaticRef.current) {
            event.preventDefault(); setViewedFile(null); appWindow.hide().catch(e => setError(errorMessage(e)));
          }
        }),
        listen("tray-quit", () => {
          if (dirtyRef.current || busyRef.current || autoBusyRef.current) setCloseRequested(true);
          else void closeApplication();
        }),
      ]).then(items => { if (disposed) items.forEach(fn => fn()); else unlisteners = items; }).catch(e => setError(errorMessage(e)));
    }
    return () => { disposed = true; unlisteners.forEach(fn => fn()); window.removeEventListener("beforeunload", beforeUnload); };
  }, []);

  async function run(job: () => Promise<number | void>, kind: Action["kind"] = "refresh") {
    if (busyRef.current || autoBusyRef.current) return false;
    busyRef.current = true; actionKind.current = kind;
    const audible = kind === "organize" || kind === "undo" || kind === "save";
    if (kind === "organize" || kind === "undo") setDetailOperation(undefined);
    detailsNeeded.current = false;
    if (kind === "organize") detailId.current = null;
    const refreshAfter = kind !== "save" || mainDirty;
    if (audible) audio.prepare();
    if (kind === "save" && audio.dirty) audio.prepare(true);
    const expectedCount = kind === "organize" ? organizeCount.current : undefined;
    manualProgress.reset();
    const delayed = kind === "preview";
    const pendingAction: Action = { kind, phase: "preparing", showLoading: !delayed };
    clearTimeout(feedbackTimer.current);
    setBusy(true); setError(""); setSaved(false); setAction(pendingAction);
    if (delayed) feedbackTimer.current = setTimeout(() => {
      setAction(current => current === pendingAction ? { ...current, showLoading: true } : current);
    }, 200);
    let operationId: number | undefined;
    let jobSucceeded = false;
    try {
      const result = await job();
      jobSucceeded = true;
      if (kind === "save") audio.play("saved");
      manualProgress.finish();
      operationId = typeof result === "number" ? result : undefined;
      const fileOperation = kind === "organize" || kind === "undo";
      if (fileOperation && operationId !== undefined) detailId.current = operationId;
      if (fileOperation) setAction({ kind, phase: "completed", operationId });
      const next = kind !== "refresh" && refreshAfter ? await refresh(true) : undefined;
      if (fileOperation) {
        const sound = operationSound(kind, next?.detail && next.detail.id === operationId ? next.detail : next?.history.find(op => op.id === operationId), expectedCount);
        // One terminal decision per accepted command, never per event or render.
        if (sound) audio.play(sound);
      }
      if (!fileOperation) setAction({ kind, phase: "completed", operationId });
      if (kind === "save") setSaved(true);
      return true;
    } catch (e) {
      if (audible && !(kind === "save" && jobSucceeded)) audio.play("warning");
      clearTimeout(feedbackTimer.current);
      manualProgress.finish();
      const problem = errorMessage(e);
      setError(problem); setAction(current => ({ kind, phase: "error", error: problem, operationId: operationId ?? current?.operationId }));
      detailsNeeded.current = kind === "undo";
      if (kind === "organize") { setPreviewError(t("This confirmation can't be reused. Check the history and refresh the preview before trying again.")); setReviewed(false); }
      if (kind === "preview") setPreviewError(t("Could not refresh the preview. Try refreshing again before confirming."));
      if (refreshAfter) await refresh();
      return false;
    } finally { clearTimeout(feedbackTimer.current); feedbackTimer.current = undefined; busyRef.current = false; actionKind.current = null; setBusy(false); }
  }

  async function trashFiles(targets: FileEntry[]) {
    setTrashed(null);
    let count = 0;
    const done = await run(async () => { count = await api.trash(targets); await refresh(true); });
    if (!done) return false;
    if (count < targets.length) setError(count ? `${t("Moved to the Recycle Bin")}: ${plural(count, t("file"), t("files"))}. ${t("The others stayed in the folder; they may be open in another program.")}` : t("Could not move the files to the Recycle Bin."));
    else setTrashed(count);
    return true;
  }
  function dismissHolidayNotice() { localStorage.setItem("download-organizer-holiday-notice", season); setHolidayNotice(false); }
  async function hideDecorations() {
    if (!data) return;
    const base = data.preferences;
    dismissHolidayNotice();
    await run(async () => {
      const saved = await api.save({ ...base, seasonal: false }, base);
      setData(current => current ? { ...current, preferences: saved } : current);
      setDraft({ base: saved, value: saved });
    });
  }
  function discardDraft() {
    audio.discard();
    if (action?.kind === "save") { setError(""); setAction(null); }
    if (data) setDraft({ base: data.preferences, value: data.preferences });
  }
  async function saveDraft() {
    if (!draft || !dirty || external) return false;
    const captured = draft;
    const capturedAudio = audio.draft;
    return run(async () => {
      if (mainDirty) {
        const saved = await api.save(captured.value, captured.base);
        // The snapshot that follows takes a while; until then the old preferences would look like an external change.
        setData(current => current ? { ...current, preferences: saved } : current);
        setDraft({ base: saved, value: saved });
        setPreview(null); setReviewed(false);
      }
      if (audio.dirty) audio.save(capturedAudio);
    }, "save");
  }
  async function updatePreview(folder: string | null = null) {
    setReviewed(false);
    return run(async () => {
      const next = await api.preview(folder);
      setPreview(next); setPreviewError(""); setClock(Date.now());
      setData(current => current ? { ...current, preview_id: next.id } : current);
    }, "preview");
  }
  function closeDialogs() {
    if (busyRef.current) return;
    setPreview(null); setUndoTarget(null); setAction(null); setReviewed(false); setPreviewError(""); setError("");
    detailId.current = null; setDetailOperation(undefined);
  }
  async function openUndo(operation: Operation | OperationSummary) {
    if (busyRef.current || autoBusyRef.current) return;
    busyRef.current = true; setBusy(true); setOpeningUndo(operation.id); setError(""); setAction(null);
    try {
      const details = await api.operation(operation.id);
      detailId.current = operation.id; setDetailOperation(details); setUndoTarget(details);
      upsertHistory(summarizeOperation(details));
    } catch (error) { setError(errorMessage(error)); }
    finally { busyRef.current = false; setBusy(false); setOpeningUndo(null); }
  }
  async function closeApplication() {
    if (busyRef.current || autoBusyRef.current) return;
    closeBypass.current = true;
    try { await getCurrentWindow().close(); }
    catch (e) { closeBypass.current = false; setError(errorMessage(e)); }
  }
  const working = busy || isRunning(automatic);
  const monitorLabel = working ? t("Operation in progress") : data?.monitoring ? t("Monitor on") : t("Monitor paused");
  const issue = preview ? previewError || (preview.folder ? "" : data?.scan_error) || previewIssue(preview, data?.preview_id ?? null, clock) : "";
  const resultOperation = detailOperation?.id === action?.operationId ? detailOperation : undefined;
  const files = data?.files ?? noFiles;
  const categories = data?.categories ?? [];
  const history = historyPages.operations;
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const file of files) counts.set(file.category, (counts.get(file.category) ?? 0) + 1);
    return counts;
  }, [files]);
  const current = pages.find(p => p.id === page)!;
  const decorated = !!data?.preferences.seasonal && holidaySeason();
  const { setFestive } = audio;
  useEffect(() => setFestive(decorated), [setFestive, decorated]);
  function showCategory(id: string) { setSearch(""); setFilter(id); setPage("files"); }
  function showOperation(op: OperationSummary) { upsertHistory(op); setPage("history"); setExpanded(op.id); }

  return <Tooltip.Provider delayDuration={500} skipDelayDuration={300}><div className={"app-shell" + (collapsed ? " sidebar-collapsed" : "")} ref={themeRef}>
    <aside className="sidebar">
      {decorated && <div className="snow" aria-hidden="true" />}
      <button type="button" className="brand" aria-label={`Download Organizer, ${t("About")}`} onClick={() => openSettings("about")}><span className="brand-icon"><img src={data?.preferences.theme === "light" ? brandPrimary : brandWhite} width={32} height={32} alt="" aria-hidden="true" />{decorated && <svg className="brand-hat" viewBox="0 0 32 24" aria-hidden="true"><path d="M5 18C6 9 11 3 17 3c5 0 8 3 9 7l-4 8z" fill="#d6453d" /><g fill="#f4f1ec" stroke="rgba(0,0,0,.22)" strokeWidth=".8"><circle cx="26.5" cy="11" r="3" /><rect x="2" y="16" width="24" height="6.5" rx="3.25" /></g></svg>}</span><span className="brand-name">Download Organizer</span></button>
      <nav aria-label={t("Main navigation")}><NavigationIndicator page={page} />{pages.map((item, index) => <SidebarTip key={item.id} show={collapsed} label={<>{item.name()}<kbd>Ctrl+{index + 1}</kbd></>}><button className={"nav-item " + (page === item.id ? "active" : "")} aria-keyshortcuts={`Control+${index + 1}`} aria-label={item.name()} aria-describedby={item.id === "settings" && dirty ? "pending-preferences" : item.id === "files" && data ? "nav-file-count" : undefined} aria-current={page === item.id ? "page" : undefined} onClick={() => setPage(item.id)}><item.icon size={16} aria-hidden="true" /><span className="nav-label">{item.name()}</span>{item.id === "files" && data && <span className="nav-count" id="nav-file-count">{files.length}<span className="sr-only"> {t("files in the folder")}</span></span>}{item.id === "settings" && dirty && <><span className="draft-dot" aria-hidden="true" /><span id="pending-preferences" className="sr-only">{t("Unsaved changes")}</span></>}<kbd className="nav-shortcut" aria-hidden="true">Ctrl+{index + 1}</kbd></button></SidebarTip>)}</nav>
      <div className="sidebar-bottom"><div className="sidebar-folder">{data?.preferences.source && <button type="button" className="sidebar-route" title={[data.preferences.source, ...data.preferences.extra_sources].map(displayPath).join("\n")} onClick={() => openSettings("folders")}><span className="route-from"><FolderOpen size={14} aria-hidden="true" /><span className="ellipsis">{displayPath(basename(data.preferences.source))}{data.preferences.extra_sources.length > 0 && ` +${data.preferences.extra_sources.length}`}</span></span><span className="route-to"><ArrowRight size={14} aria-hidden="true" /><span className="sr-only">{t("Destination")}: </span><span className="ellipsis">{displayPath(basename(data.preferences.destination))}</span></span></button>}{!!data?.history.length && <button type="button" className="sidebar-route sidebar-last" onClick={() => setPage("history")}><small>{t("Last organized")}</small><time dateTime={new Date(data.history[0].created * 1000).toISOString()}>{date(data.history[0].created * 1000)}</time></button>}<SidebarTip show={collapsed} label={monitorLabel}><button type="button" className={"monitor-status " + (data?.monitoring ? "online" : "")} onClick={() => openSettings("automation")}><span className="small-dot" /><span className="monitor-label">{monitorLabel}</span></button></SidebarTip></div><div className="app-version"><span>{t("Local storage")}</span><button type="button" aria-label={`${t("About")} (v${version})`} onClick={() => openSettings("about")}>v{version}</button></div>
        <SidebarTip show={collapsed} label={t("Expand sidebar")}><button type="button" className="nav-item sidebar-toggle" aria-expanded={!collapsed} aria-label={collapsed ? t("Expand sidebar") : t("Collapse sidebar")} onClick={toggleSidebar}>{collapsed ? <PanelLeftOpen size={16} aria-hidden="true" /> : <PanelLeftClose size={16} aria-hidden="true" />}<span className="nav-label">{t("Collapse sidebar")}</span></button></SidebarTip></div>
    </aside>
    <div className="main-shell">
      <main className="content"><div className="page-heading"><div><h1 ref={mainHeading} tabIndex={-1}>{current.name()}</h1><p>{page === "dashboard" ? t("What arrived, where it goes and what has moved") : page === "files" ? t("Files in the source folder and where each one goes") : page === "history" ? t("Every recorded move, with the option to undo") : page === "statistics" ? t("What you organized, when and how") : t("Folders, rules and organization preferences")}</p></div><div className="heading-actions">{page === "statistics" && year !== null && !!data?.history.length && <Button variant="outline" size="sm" onClick={() => setReview(true)}><Gift aria-hidden="true" />{`${t("Year in review")} ${year}`}</Button>}{page !== "settings" && !!data?.history.length && <Button variant="outline" size="sm" onClick={() => setSharing(true)}><Share2 aria-hidden="true" />{t("Share your stats")}</Button>}<Button variant="outline" size="sm" aria-label={t("Refresh files")} disabled={!native || working || loading} onClick={() => void run(async () => { await refresh(true); })}><RefreshCw aria-hidden="true" className={loading || (busy && action?.kind === "refresh") ? "spin" : ""} />{t("Refresh")}</Button>{page !== "settings" && <Button disabled={!data || working || loading || !files.length || !!data?.scan_error} onClick={() => void updatePreview()}><FolderDown aria-hidden="true" />{busy && action?.kind === "preview" ? t("Preparing preview…") : t("Organize files")}</Button>}</div></div>
        {!native && <div className="banner" role="status"><FolderDown size={16} aria-hidden="true" /><div><strong>{t("Open the desktop app to access your files")}</strong><p>{t("Run")} <code>npm run tauri dev</code>. {t("Real operations only run in the Tauri app.")}</p></div></div>}
        {dirty && page !== "settings" && <div className="banner" role="status"><PencilLine size={16} aria-hidden="true" /><div><strong>{t("You have unsaved settings")}</strong><p>{t("Your draft was kept. Operations use the saved settings.")}</p><div className="notice-actions"><Button variant="outline" size="sm" onClick={() => setPage("settings")}>{t("Review changes")}</Button><Button variant="ghost" size="sm" disabled={working} onClick={discardDraft}>{t("Discard changes")}</Button></div></div></div>}
        {data?.update_version && <div className="banner" role="status"><ArrowDownToLine size={16} aria-hidden="true" /><div><strong>{t("New version ready to install")}: {data.update_version}</strong><p>{dirty ? t("Save or discard your changes before installing.") : t("The app closes, installs the new version and opens again.")}</p><div className="notice-actions"><Button size="sm" disabled={working || dirty} onClick={() => void run(() => api.installUpdate())}>{t("Install now")}</Button></div></div></div>}
        {decorated && holidayNotice && <div className="banner" role="status"><Snowflake size={16} aria-hidden="true" /><div><strong>{t("Holiday decorations are on")}</strong><p>{t("You can turn them off here or later in Settings, under Appearance.")}</p><div className="notice-actions"><Button variant="outline" size="sm" disabled={working || dirty} onClick={() => void hideDecorations()}>{t("Turn off decorations")}</Button><Button variant="ghost" size="sm" onClick={dismissHolidayNotice}>{t("Got it")}</Button></div></div></div>}
        {year !== null && !!data?.history.length && !(decorated && holidayNotice) && <YearReviewBanner year={year} snow={decorated} onOpen={() => setReview(true)} />}
        {error && !preview && !undoTarget && <ProblemNotice title={t("The action didn't finish")} message={error} busy={working} action={t("Check again")} onRecover={() => void run(async () => { await refresh(true); })} onDismiss={() => setError("")} />}
        {data?.scan_error && <ProblemNotice title={t("The folder needs attention")} message={data.scan_error} persistent busy={working} action={t("Review folders")} onRecover={() => openSettings("folders")} />}
        {data?.watch_error && <ProblemNotice title={t("There's a problem with monitoring")} message={data.watch_error} persistent busy={working} action={data.preferences.automatic ? t("Check and restart monitor") : t("Review automation")} onRecover={() => { if (data.preferences.automatic) void run(async () => { await api.retryMonitoring(); }, "monitor"); else openSettings("automation"); }} />}
        {trashed !== null && <SuccessNotice message={`${t("Moved to the Recycle Bin")}: ${plural(trashed, t("file"), t("files"))}`} onDismiss={() => setTrashed(null)} />}
        {saved && <SuccessNotice message={t("Preferences saved. Check the monitoring status separately.")} onDismiss={() => setSaved(false)} />}
        {!preview && !undoTarget && isRunning(action) && <OperationFeedback action={action} />}
        {automatic && <div className="automatic-feedback"><p>{t("Automatic organization")}</p><OperationFeedback action={automatic} operation={data?.history.find(op => op.id === automatic.operationId)} /></div>}
        {loading ? <div className="loading-state" role="status"><Loader2 className="spin" size={16} aria-hidden="true" /><p>{t("Reading your files safely…")}</p></div> : <PageTransition key={page}>
          {page === "dashboard" && <Overview data={data} onFiles={() => setPage("files")} onSettings={() => openSettings("folders")} onCategory={showCategory} onHistory={() => setPage("history")} onOperation={showOperation} onOpenDestination={openDestination} counts={categoryCounts} onConflicts={() => showCategory("status:conflict")} />}
          {page === "files" && <FilesPage files={files} categories={categories} counts={categoryCounts} filter={filter} search={search} onFilter={setFilter} onSearch={setSearch} working={working} onKeep={keepFile} onView={(file, trigger) => { filePreviewFocus.current = trigger; setViewedFile(file); }} onTrash={trashFiles} onRestoreFocus={() => mainHeading.current?.focus()} />}
          {page === "statistics" && <StatisticsView categories={categories} revision={data} />}
          {page === "history" && <HistoryView history={history} expanded={expanded} working={working} openingUndo={openingUndo} onExpand={setExpanded} onUndo={op => void openUndo(op)} hasMore={historyPages.next_cursor !== null} loading={historyPages.loading} pageError={historyPages.error} onLoadMore={() => void historyPages.loadMore()} onRetry={() => void historyPages.retry()} />}
          {page === "settings" && (data && draft ? <Settings tab={settingsTab} onTab={setSettingsTab} draft={draft.value} saved={draft.base} categories={categories} busy={working} dirty={dirty} external={external} onChange={update => setDraft(current => current ? { ...current, value: update(current.value) } : current)} onDiscard={discardDraft} onAcceptExternal={() => setDraft(current => current && data ? { ...current, base: data.preferences } : current)} /> : <div className="empty"><Settings2 size={24} aria-hidden="true" /><h2>{t("Settings are available on desktop")}</h2><p>{t("Open the Tauri app to select your folders.")}</p></div>)}
        </PageTransition>}
        {/* About has no preferences of its own: the bar only shows there with changes from other tabs. */}
        <AnimatePresence>{page === "settings" && data && draft && (settingsTab !== "about" || dirty || !!external) && <SettingsActions key="settings-actions" busy={working} dirty={dirty} external={!!external} error={action?.kind === "save" ? error : undefined} onSave={() => void saveDraft()} onDiscard={discardDraft} />}</AnimatePresence>
      </main>
    </div>
    <FilePreviewDialog file={viewedFile} categories={categories} onClose={() => setViewedFile(null)} onRestoreFocus={() => { const trigger = filePreviewFocus.current; if (trigger?.isConnected) trigger.focus({ preventScroll: true }); else (document.querySelector<HTMLElement>(".files-view .table-scroll") ?? mainHeading.current)?.focus({ preventScroll: true }); }} />
    <OperationDialogs preview={preview} undoTarget={undoTarget} categories={categories} action={action} busy={busy} working={working} issue={issue} reviewed={reviewed} operation={resultOperation}
      onReviewed={setReviewed} onUpdate={() => void updatePreview(preview?.folder ?? null)} onClose={closeDialogs} onRestoreFocus={() => mainHeading.current?.focus()}
      onOrganize={(excluded, renameConflicts, count) => { if (!preview || issue || !reviewed) return; const id = preview.id; organizeCount.current = count; void run(() => api.organize(id, excluded, renameConflicts), "organize"); }}
      onUndo={() => { if (!undoTarget) return; const id = undoTarget.id; void run(async () => { await api.undo(id); return id; }, "undo"); }}
      onOpenDestination={preview?.folder ? undefined : openDestination} onUndoResult={() => { const id = action?.operationId; const operation = resultOperation ?? data?.history.find(op => op.id === id); if (!operation) return; closeDialogs(); void openUndo(operation); }} onViewResult={() => { const id = action?.operationId; const operation = resultOperation ?? data?.history.find(op => op.id === id); if (operation) upsertHistory(summarizeOperation(operation)); closeDialogs(); setPage("history"); if (id !== undefined) setExpanded(id); }} />
    {review && year !== null && <YearReview year={year} categories={categories} snow={decorated} onClose={() => setReview(false)} />}
    <ShareStats open={sharing} categories={categories} onClose={() => setSharing(false)} />
    {welcome && <Guide kind={welcome} onClose={() => setWelcome(null)} onFinish={() => { setWelcome(null); openSettings("folders"); }} onReview={year !== null && !!data?.history.length ? () => { setWelcome(null); setReview(true); } : undefined} />}
    <Dialog open={closeRequested} onOpenChange={setCloseRequested}><DialogContent><DialogHeader><DialogTitle>{working ? t("An operation is in progress") : dirty ? t("You have unsaved changes") : t("Close the app?")}</DialogTitle><DialogDescription>{working ? t("Wait for it to finish before closing the app.") : dirty ? t("You can save or discard the draft before leaving.") : t("The operation finished. See the history to check the results.")}</DialogDescription></DialogHeader>
      {working && <OperationFeedback action={isRunning(action) ? action : automatic} />}
      {external && <p className="inline-error" role="alert">{t("The saved settings changed. Review the versions in Settings before saving.")}</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      <DialogFooter><Button variant="outline" onClick={() => { setCloseRequested(false); if (dirty) setPage("settings"); }}>{t("Stay in the app")}</Button><Button variant="outline" disabled={working} onClick={() => void closeApplication()}>{dirty ? t("Discard and quit") : t("Quit")}</Button><Button disabled={working || !dirty || !!external} onClick={() => { void saveDraft().then(saved => { if (saved) void closeApplication(); }); }}>{t("Save and quit")}</Button></DialogFooter>
    </DialogContent></Dialog>
  </div></Tooltip.Provider>;
}
