import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Operation, Preferences, Preview, Progress, Snapshot } from "./lib/api";
import { version } from "../package.json";
import { summarizeOperation } from "./lib/api";
import App from "./App";
import brandPrimary from "@/assets/branding/symbol-primary.svg";
import brandWhite from "@/assets/branding/symbol-white.svg";
import { holidaySounds, sounds } from "@/lib/sounds";
import { audioStorageKey } from "@/components/audio/audio-provider";
import type { ReactNode } from "react";

const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(), history: vi.fn(), operation: vi.fn(), operationSummary: vi.fn(), destinations: vi.fn(), filePreview: vi.fn(), preview: vi.fn(), organize: vi.fn(), undo: vi.fn(), save: vi.fn(), retryMonitoring: vi.fn(),
  installUpdate: vi.fn().mockResolvedValue(undefined), openFolder: vi.fn().mockResolvedValue(undefined), takeRequestedFolder: vi.fn(), trash: vi.fn(), stats: vi.fn(), statistics: vi.fn().mockResolvedValue({ operations: [], categories: [], extensions: [], largest: [], undone: 0, failed: 0 }), close: vi.fn(), hide: vi.fn().mockResolvedValue(undefined), choose: vi.fn(),
  events: new Map<string, (event: { payload: unknown }) => void>(),
  closeHandler: null as null | ((event: { preventDefault: () => void }) => void),
  sound: vi.fn(), soundStop: vi.fn(),
  audioContext: { state: "running", resume: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) },
  soundFunctions: new Map<unknown, () => { stop: () => void }>(),
}));
vi.mock("@web-kits/audio/react", () => ({
  SoundProvider: ({ children }: { children: ReactNode }) => children,
  useAnalyser: () => ({ node: { context: mocks.audioContext } }),
  useSound: (definition: unknown) => {
    if (!mocks.soundFunctions.has(definition)) mocks.soundFunctions.set(definition, () => { mocks.sound(definition); return { stop: mocks.soundStop }; });
    return mocks.soundFunctions.get(definition);
  },
}));
vi.mock("./lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("./lib/api")>(), native: true,
  api: { snapshot: mocks.snapshot, history: mocks.history, operation: mocks.operation, operationSummary: mocks.operationSummary, destinations: mocks.destinations, filePreview: mocks.filePreview, preview: mocks.preview, organize: mocks.organize, undo: mocks.undo, save: mocks.save, retryMonitoring: mocks.retryMonitoring, installUpdate: mocks.installUpdate, openFolder: mocks.openFolder, takeRequestedFolder: mocks.takeRequestedFolder, trash: mocks.trash, stats: mocks.stats, statistics: mocks.statistics },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (name, callback) => {
  mocks.events.set(name, callback); return () => mocks.events.delete(name);
}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({
  close: mocks.close, hide: mocks.hide, onCloseRequested: async (callback: typeof mocks.closeHandler) => { mocks.closeHandler = callback; return () => { mocks.closeHandler = null; }; },
}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.choose }));

let snapshot: Omit<Snapshot, "history" | "history_cursor"> & { history: Operation[] };
const initial: Preferences = { source: "/isolated/source", destination: "/isolated/destination", language: "system", theme: "dark", automatic: false, enabled_categories: ["documents"], notifications: true, updates: true, autostart: false, context_menu: true, extra_sources: [], rules: [], seasonal: false };
const operation: Operation = { id: 42, created: 1_700_000_000, kind: "manual", movements: [{ id: 1, source: "/isolated/source/a.txt", destination: "/isolated/destination/Documentos/a.txt", status: "moved", error: null, size: 1 }] };
function snapshotPayload(): Snapshot { return { ...snapshot, history: snapshot.history.slice(0, 100).map(summarizeOperation), history_cursor: snapshot.history.length > 100 ? snapshot.history[99].id : null }; }

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
async function start() {
  render(<App />);
  await waitFor(() => expect((screen.getByRole("button", { name: "Organizar arquivos" }) as HTMLButtonElement).disabled).toBe(false));
}
function navigate(name: string) {
  const navigation = screen.getByRole("navigation", { name: "Navegação principal" });
  fireEvent.click(within(navigation).getByRole("button", { name }));
}
// Settings show one tab at a time: find a control on whichever tab holds it.
function setting(role: string, name: string) {
  const found = screen.queryByRole(role, { name });
  if (found) return found;
  for (const tab of screen.getAllByRole("tab")) {
    fireEvent.mouseDown(tab);
    const element = screen.queryByRole(role, { name });
    if (element) return element;
  }
  return screen.getByRole(role, { name });
}
function progress(payload: Progress) { act(() => mocks.events.get("organizer-progress")?.({ payload })); }
async function updateSnapshot() {
  act(() => mocks.events.get("organizer-changed")?.({ payload: null }));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 650)); });
}
async function openPreview() {
  fireEvent.click(screen.getByRole("button", { name: "Organizar arquivos" }));
  const dialog = await screen.findByRole("dialog", { name: "Confira antes de organizar" });
  await waitFor(() => expect((within(dialog).getByRole("button", { name: "Atualizar prévia" }) as HTMLButtonElement).disabled).toBe(false));
  return dialog;
}

beforeEach(() => {
  localStorage.clear(); localStorage.setItem("download-organizer-version", version); vi.stubGlobal("AudioContext", class {});
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("table-scroll") || this.classList.contains("undo-files") ? 400 : this.hasAttribute("data-undo-movement-id") ? 140 : this.tagName === "TR" ? 80 : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
  vi.clearAllMocks(); mocks.events.clear(); mocks.closeHandler = null;
  mocks.audioContext.state = "running";
  snapshot = {
    preferences: structuredClone(initial), categories: [{ id: "documents", name: "Documentos", extensions: ["txt"] }],
    files: [{ name: "a.txt", path: "/isolated/source/a.txt", destination: "/isolated/destination/Documentos/a.txt", extension: "txt", category: "documents", modified: 1_700_000_000_000, size: 1, status: "ready", reason: null }],
    history: [], monitoring: false, scan_error: null, watch_error: null, preview_id: null, language: "pt-BR", update_version: null,
  };
  mocks.snapshot.mockImplementation(async () => structuredClone(snapshotPayload()));
  mocks.history.mockImplementation(async (before: number | null) => {
    const operations = snapshot.history.filter(op => before === null || op.id < before).slice(0, 100);
    const last = operations[operations.length - 1];
    return { operations: operations.map(summarizeOperation), next_cursor: snapshot.history.some(op => op.id < (last?.id ?? 0)) ? last.id : null };
  });
  mocks.operation.mockImplementation(async (id: number) => {
    const operation = snapshot.history.find(op => op.id === id);
    if (!operation) throw new Error("Operação não encontrada");
    return structuredClone(operation);
  });
  mocks.filePreview.mockResolvedValue({ data_url: null, width: null, height: null });
  mocks.destinations.mockResolvedValue({ folders: [], other_folders: 0, other_files: 0 });
  mocks.operationSummary.mockImplementation(async (id: number) => {
    const operation = snapshot.history.find(op => op.id === id);
    if (!operation) throw new Error("Operação não encontrada");
    return summarizeOperation(operation);
  });
  mocks.preview.mockImplementation(async (folder: string | null = null): Promise<Preview> => {
    snapshot.preview_id = (snapshot.preview_id ?? 0) + 1;
    return { id: snapshot.preview_id, created: Math.floor(Date.now() / 1000), files: structuredClone(snapshot.files), folder };
  });
  mocks.takeRequestedFolder.mockResolvedValue(null);
  mocks.save.mockImplementation(async (prefs: Preferences) => { snapshot.preferences = structuredClone(prefs); return structuredClone(prefs); });
  mocks.close.mockResolvedValue(undefined);
  mocks.choose.mockResolvedValue(null);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("histórico paginado", () => {
  function seedHistory(count: number) {
    snapshot.history = Array.from({ length: count }, (_, index) => ({ ...structuredClone(operation), id: count - index }));
  }
  // Two rendered pages, Undo and navigation exceeded 5s on Windows CI; keep the margin local.
  it("carrega e restaura uma operação antiga sem perder páginas, expansão ou identidade", async () => {
    seedHistory(1006); await start(); navigate("Histórico");
    expect(document.querySelectorAll(".history-operation")).toHaveLength(100);
    expect(mocks.operation).not.toHaveBeenCalled();
    // Avoid computing accessible names for every action in the loaded history.
    const loadMore = screen.getByText("Carregar mais", { selector: "button" });
    // Flush the mocked command, then locate its unique accessible label without scanning every region's styles.
    await act(async () => { fireEvent.click(loadMore); });
    const row = screen.getByLabelText("Operação 900", { selector: "section" });
    expect(mocks.history).toHaveBeenCalledExactlyOnceWith(907);
    fireEvent.click(within(row).getByRole("button", { name: /1 arquivo organizado/ }));
    expect(within(row).getByText("Arquivos envolvidos")).toBeTruthy();
    expect(mocks.operation).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(row).getByRole("button", { name: "Desfazer" })); });
    const dialog = screen.getByRole("dialog", { name: "Restaurar os arquivos para a origem?" });
    expect(mocks.operation).toHaveBeenCalledExactlyOnceWith(900);
    mocks.undo.mockImplementationOnce(async (id: number) => { snapshot.history.find(op => op.id === id)!.movements[0].status = "undone"; });
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar restauração" })); });
    expect(within(dialog).getByText(/1 restaurado · 0 ainda no destino/)).toBeTruthy();
    expect(mocks.undo).toHaveBeenCalledExactlyOnceWith(900);
    await act(async () => { fireEvent.click(within(dialog.querySelector<HTMLElement>('[data-slot="dialog-footer"]')!).getByRole("button", { name: /^Fechar$/ })); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelectorAll(".history-operation")).toHaveLength(200);
    const updated = screen.getByLabelText("Operação 900", { selector: "section" });
    expect(updated).toBe(row);
    expect(within(updated).getByRole("button", { name: /1 arquivo restaurado/ }).getAttribute("aria-expanded")).toBe("true");
    expect((within(updated).getByRole("button", { name: "Desfazer" }) as HTMLButtonElement).disabled).toBe(true);
    navigate("Arquivos"); navigate("Histórico");
    expect(document.querySelectorAll(".history-operation")).toHaveLength(200);
    const returned = screen.getByLabelText("Operação 900", { selector: "section" });
    expect(within(returned).getByRole("button", { name: /1 arquivo restaurado/, expanded: true })).toBeTruthy();
    expect((within(returned).getByRole("button", { name: "Desfazer" }) as HTMLButtonElement).disabled).toBe(true);
  }, 10_000);
  it("mantém a página após erro, oferece nova tentativa e insere chegadas no topo sem duplicatas", async () => {
    seedHistory(5);
    mocks.snapshot.mockResolvedValueOnce({ ...snapshotPayload(), history: snapshot.history.slice(0, 2).map(summarizeOperation), history_cursor: 4 });
    await start(); navigate("Histórico");
    mocks.history.mockRejectedValueOnce("Histórico indisponível");
    fireEvent.click(screen.getByRole("button", { name: "Carregar mais" }));
    await screen.findByText("Histórico indisponível");
    expect(document.querySelectorAll(".history-operation")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Tentar carregar novamente" }));
    await screen.findByRole("region", { name: "Operação 1" });
    const row = screen.getByRole("region", { name: "Operação 1" });
    fireEvent.click(within(row).getByRole("button", { name: /1 arquivo organizado/ }));
    snapshot.history.unshift({ ...structuredClone(operation), id: 6 });
    await updateSnapshot();
    // The new operation joins the top on its own; the open one stays open.
    await screen.findByRole("region", { name: "Operação 6" });
    expect(screen.getByRole("region", { name: "Operação 1" })).toBe(row);
    expect(within(row).getByRole("button", { name: /1 arquivo organizado/ }).getAttribute("aria-expanded")).toBe("true");
    const ids = [...document.querySelectorAll(".history-operation")].map(row => row.getAttribute("aria-label"));
    expect(ids).toHaveLength(new Set(ids).size);
  });
});

describe("destinos recusados pelo aplicativo", () => {
  const folderError = "A pasta de destino está indisponível. Escolha outra em Configurações e salve as preferências.";

  it("recusa salvar um destino incompatível e preserva o rascunho até descartar", async () => {
    await start(); navigate("Configurações");
    mocks.choose.mockResolvedValueOnce("/isolated/unavailable");
    fireEvent.click(setting("button", "Selecionar destino da organização"));
    await screen.findByText("/isolated/unavailable");
    mocks.save.mockRejectedValueOnce(folderError);
    const save = screen.getByRole("button", { name: "Salvar preferências" });
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain(folderError));
    expect(screen.getByRole("region", { name: "Ações das configurações" }).textContent).toContain(folderError);
    fireEvent.click(screen.getByRole("button", { name: "Fechar aviso" }));
    expect(screen.getByRole("region", { name: "Ações das configurações" }).textContent).not.toContain(folderError);
    expect(snapshot.preferences).toEqual(initial);
    expect(screen.getByText("/isolated/unavailable")).toBeTruthy();
    expect(screen.getByText("Alterações não salvas. As configurações salvas continuam em uso.")).toBeTruthy();
    expect((save as HTMLButtonElement).disabled).toBe(false);
    navigate("Arquivos"); navigate("Configurações");
    expect(screen.getByText("/isolated/unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Descartar alterações" }));
    expect(screen.queryByText("/isolated/unavailable")).toBeNull();
    expect((screen.getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.organize).not.toHaveBeenCalled();
  });

  it("permite corrigir configurações antigas incompatíveis sem organizar arquivos", async () => {
    snapshot.preferences.destination = "/isolated/unavailable";
    snapshot.files = []; snapshot.scan_error = folderError;
    render(<App />);
    const warning = await screen.findByRole("alert");
    expect(warning.textContent).toContain(folderError);
    expect((screen.getByRole("button", { name: "Organizar arquivos" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(warning).getByRole("button", { name: "Revisar pastas" }));
    expect(screen.getByText("/isolated/unavailable")).toBeTruthy();
    mocks.choose.mockResolvedValueOnce(initial.destination);
    fireEvent.click(setting("button", "Selecionar destino da organização"));
    await screen.findByText(initial.destination);
    mocks.save.mockImplementationOnce(async prefs => {
      snapshot.preferences = prefs; snapshot.scan_error = null; return prefs;
    });
    fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
    await screen.findByText("Todas as alterações estão salvas.");
    await waitFor(() => expect(screen.queryByText(folderError)).toBeNull());
    expect(mocks.save).toHaveBeenCalledWith(initial, { ...initial, destination: "/isolated/unavailable" });
    expect(mocks.organize).not.toHaveBeenCalled();
  });

  it("não autoriza uma prévia recusada nem reutiliza a confirmação se a pasta mudar", async () => {
    await start();
    mocks.preview.mockRejectedValueOnce(folderError);
    fireEvent.click(screen.getByRole("button", { name: "Organizar arquivos" }));
    await screen.findByText(folderError);
    expect(screen.queryByRole("dialog")).toBeNull();
    const dialog = await openPreview();
    mocks.organize.mockRejectedValueOnce(folderError);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    await within(dialog).findByText(folderError);
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Confirmar organização" }) as HTMLButtonElement).disabled).toBe(true));
    expect((within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    expect(mocks.organize).toHaveBeenCalledOnce();
  });

  it("desabilita uma prévia aberta quando a leitura detecta uma pasta indisponível", async () => {
    await start();
    const dialog = await openPreview();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    snapshot.scan_error = folderError; snapshot.files = [];
    await updateSnapshot();
    await within(dialog).findByText(folderError);
    expect((within(dialog).getByRole("button", { name: "Confirmar organização" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.organize).not.toHaveBeenCalled();
  });
});

describe("feedback sonoro de ações reais", () => {
  async function confirmOrganization() {
    const dialog = await openPreview();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    return dialog;
  }
  it("5.000 eventos não tocam áudio; a confirmação real toca uma vez e refresh não repete", async () => {
    const file = snapshot.files[0];
    snapshot.files = Array.from({ length: 5000 }, (_, i) => ({ ...file, name: `file-${i}.txt`, path: `/isolated/source/file-${i}.txt`, destination: `/isolated/destination/file-${i}.txt` }));
    const pending = deferred<number>(); mocks.organize.mockReturnValueOnce(pending.promise);
    await start(); expect(mocks.sound).not.toHaveBeenCalled();
    const dialog = await confirmOrganization();
    act(() => {
      for (let i = 0; i < 5000; i++) mocks.events.get("organizer-progress")?.({ payload: { kind: "manual", phase: "organizing", completed: i + 1, total: 5000, name: `file-${i}.txt`, operation_id: 42 } });
      mocks.events.get("organizer-progress")?.({ payload: { kind: "manual", phase: "completed", completed: 5000, total: 5000, name: "", operation_id: 42 } });
    });
    expect(mocks.sound).not.toHaveBeenCalled();
    snapshot.history = [{ ...operation, movements: snapshot.files.map((entry, i) => ({ id: i, source: entry.path, destination: entry.destination, status: "moved", error: null, size: 1 })) }];
    await act(async () => pending.resolve(42));
    expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.organize);
    fireEvent.click(within(dialog).getByRole("button", { name: "Ver resultado no histórico" }));
    fireEvent.click(screen.getByRole("button", { name: "Atualizar arquivos" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Atualizar arquivos" }) as HTMLButtonElement).disabled).toBe(false));
    progress({ kind: "manual", phase: "completed", completed: 5000, total: 5000, name: "", operation_id: 42 });
    expect(mocks.sound).toHaveBeenCalledOnce();
  });
  it.each(["failed", "uncertain", "pending", "undo_pending", "moved-with-error"])("organização com %s produz somente aviso", async status => {
    mocks.organize.mockImplementationOnce(async () => {
      snapshot.history = [structuredClone(operation)];
      snapshot.history[0].movements[0].status = status === "moved-with-error" ? "moved" : status;
      snapshot.history[0].movements[0].error = status === "moved-with-error" ? "Verificar arquivo" : null;
      return 42;
    });
    await start(); await confirmOrganization();
    await waitFor(() => expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.warning));
  });
  it("desfaz direto pela janela de resultado", async () => {
    mocks.organize.mockImplementationOnce(async () => { snapshot.history = [structuredClone(operation)]; return 42; });
    await start();
    const dialog = await confirmOrganization();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Desfazer" }));
    expect(await screen.findByRole("dialog", { name: "Restaurar os arquivos para a origem?" })).toBeTruthy();
    expect(mocks.operation).toHaveBeenCalledWith(42);
  });
  it.each([true, false])("restauração completa=%s utiliza apenas o feedback adequado", async complete => {
    snapshot.history = [structuredClone(operation)];
    mocks.undo.mockImplementationOnce(async () => {
      snapshot.history[0].movements[0].status = complete ? "undone" : "moved";
      snapshot.history[0].movements[0].error = complete ? null : "Origem ocupada";
    });
    await start(); navigate("Histórico");
    expect(mocks.sound).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Desfazer" }));
    const dialog = await screen.findByRole("dialog", { name: "Restaurar os arquivos para a origem?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar restauração" }));
    await waitFor(() => expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(complete ? sounds.restore : sounds.warning));
  });
  it.each([true, false])("salvar preferências combinadas com sucesso=%s preserva áudio pendente até confirmar", async success => {
    await start(); navigate("Configurações");
    fireEvent.change(setting("slider", "Volume"), { target: { value: "30" } });
    expect((screen.getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement).disabled).toBe(false);
    expect(localStorage.getItem(audioStorageKey)).toBeNull();
    fireEvent.click(setting("switch", "Organizar novos arquivos"));
    if (!success) mocks.save.mockRejectedValueOnce("Não foi possível salvar");
    fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
    await waitFor(() => expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(success ? sounds.saved : sounds.warning));
    if (success) expect(localStorage.getItem(audioStorageKey)).toContain('"volume":0.3');
    else {
      expect(localStorage.getItem(audioStorageKey)).toBeNull();
      expect((setting("slider", "Volume") as HTMLInputElement).value).toBe("30");
      expect((screen.getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement).disabled).toBe(false);
    }
  });
  it("não reproduz eventos históricos ou automáticos, refresh, prévia e edição/descarte", async () => {
    snapshot.history = [structuredClone(operation)]; await start();
    for (const phase of ["preparing", "organizing", "completed"] as const) progress({ kind: "automatic", phase, total: 1, completed: phase === "completed" ? 1 : 0, name: "", operation_id: phase === "preparing" ? null : 42 });
    await waitFor(() => expect((screen.getByRole("button", { name: "Atualizar arquivos" }) as HTMLButtonElement).disabled).toBe(false));
    navigate("Histórico"); navigate("Configurações");
    fireEvent.click(setting("switch", "Organizar novos arquivos"));
    fireEvent.click(screen.getByRole("button", { name: "Descartar alterações" }));
    navigate("Visão geral"); await openPreview();
    expect(mocks.sound).not.toHaveBeenCalled();
  });
  it("erro do comando toca aviso; falha do áudio não impede organização", async () => {
    mocks.sound.mockImplementationOnce(() => { throw new Error("Áudio indisponível"); });
    mocks.organize.mockRejectedValueOnce("Arquivo ocupado");
    await start(); const dialog = await confirmOrganization();
    expect(await within(dialog).findByText("Arquivo ocupado")).toBeTruthy();
    expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.warning);
  });
  it("resultado ausente não inventa sucesso", async () => {
    mocks.organize.mockResolvedValueOnce(42); await start(); await confirmOrganization();
    await screen.findByText(/Operação não encontrada/);
    expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.warning);
    expect(mocks.sound).not.toHaveBeenCalledWith(sounds.organize);
  });
  it("falha sonora não transforma uma organização confirmada em falha", async () => {
    mocks.organize.mockImplementationOnce(async () => { snapshot.history = [structuredClone(operation)]; return 42; });
    mocks.sound.mockImplementationOnce(() => { throw new Error("Dispositivo ausente"); });
    await start(); const dialog = await confirmOrganization();
    await within(dialog).findByText(/1 organizado · 0 problema/);
    expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.organize);
    expect(screen.queryByText("Dispositivo ausente")).toBeNull();
  });
  it("salvamento confirmado não toca aviso extra se a atualização posterior falhar", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("switch", "Organizar novos arquivos"));
    mocks.snapshot.mockRejectedValueOnce("Falha ao consultar estado");
    fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
    await screen.findAllByText("Falha ao consultar estado");
    expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.saved);
  });
  it("operações manuais distintas podem tocar novamente sem cooldown global", async () => {
    await start();
    for (const id of [42, 43]) {
      mocks.organize.mockImplementationOnce(async () => { snapshot.history = [{ ...structuredClone(operation), id }]; return id; });
      const dialog = await confirmOrganization();
      await waitFor(() => expect(mocks.sound).toHaveBeenCalledTimes(id === 42 ? 1 : 2));
      fireEvent.click(within(dialog).getByRole("button", { name: "Ver resultado no histórico" }));
    }
    expect(mocks.sound.mock.calls.every(([sound]) => sound === sounds.organize)).toBe(true);
  });
  it("com a decoração de fim de ano, salvar toca a versão natalina do som", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 11, 10, 12)); snapshot.preferences.seasonal = true;
    try {
      await start(); navigate("Configurações");
      fireEvent.click(setting("switch", "Organizar novos arquivos"));
      fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
      await waitFor(() => expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(holidaySounds.saved));
    } finally { vi.useRealTimers(); }
  });
  it("mute não interrompe o salvamento principal", async () => {
    localStorage.setItem(audioStorageKey, JSON.stringify({ enabled: false, volume: 0.25 }));
    await start(); navigate("Configurações");
    fireEvent.click(setting("switch", "Organizar novos arquivos"));
    fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
    await screen.findByText("Preferências salvas. Confira também o estado do monitoramento.");
    expect(mocks.save).toHaveBeenCalledOnce(); expect(mocks.sound).not.toHaveBeenCalled();
  });
});

describe("rascunho de áudio no fluxo global", () => {
  const saveButton = () => screen.getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement;
  const discardButton = () => screen.getByRole("button", { name: "Descartar alterações" }) as HTMLButtonElement;
  function volume(value: number) { fireEvent.change(setting("slider", "Volume"), { target: { value: String(value) } }); }
  it.each(["volume", "switch"])("apenas %s habilita ações globais e salva sem comandos Rust", async control => {
    await start(); navigate("Configurações");
    if (control === "volume") volume(60); else fireEvent.click(setting("switch", "Efeitos sonoros"));
    expect(saveButton().disabled).toBe(false); expect(discardButton().disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Configurações" }).getAttribute("aria-describedby")).toBe("pending-preferences");
    expect(localStorage.getItem(audioStorageKey)).toBeNull();
    const snapshots = mocks.snapshot.mock.calls.length;
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton().disabled).toBe(true));
    expect(discardButton().disabled).toBe(true); expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.snapshot).toHaveBeenCalledTimes(snapshots);
    expect(JSON.parse(localStorage.getItem(audioStorageKey)!)).toEqual({ enabled: control !== "switch", volume: control === "volume" ? 0.6 : 0.25 });
    expect(screen.getByText("Todas as alterações estão salvas.")).toBeTruthy();
    if (control === "volume") expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.saved);
    else expect(mocks.sound).not.toHaveBeenCalled();
  });
  it("restaurar manualmente o valor original remove dirty sem persistência", async () => {
    await start(); navigate("Configurações");
    volume(80); volume(25); expect(saveButton().disabled).toBe(true);
    fireEvent.click(setting("switch", "Efeitos sonoros")); expect(saveButton().disabled).toBe(false);
    fireEvent.click(setting("switch", "Efeitos sonoros")); expect(saveButton().disabled).toBe(true);
    expect(localStorage.getItem(audioStorageKey)).toBeNull(); expect(mocks.sound).not.toHaveBeenCalled();
  });
  it("descartar restaura todos os rascunhos, inclusive áudio salvo anteriormente", async () => {
    const stored = JSON.stringify({ enabled: false, volume: 0.4 }); localStorage.setItem(audioStorageKey, stored);
    await start(); navigate("Configurações");
    volume(70); fireEvent.click(setting("switch", "Efeitos sonoros"));
    fireEvent.click(setting("button", "Claro")); fireEvent.click(discardButton());
    expect((setting("slider", "Volume") as HTMLInputElement).value).toBe("40");
    expect(setting("switch", "Efeitos sonoros").getAttribute("aria-checked")).toBe("false");
    expect(setting("button", "Escuro").getAttribute("aria-pressed")).toBe("true");
    expect(saveButton().disabled).toBe(true); expect(localStorage.getItem(audioStorageKey)).toBe(stored); expect(mocks.sound).not.toHaveBeenCalled();
  });
  it("navegação e refresh preservam áudio pendente e a proteção de beforeunload", async () => {
    await start(); navigate("Configurações"); volume(75); navigate("Arquivos");
    expect(screen.getByText("Você tem configurações não salvas")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Atualizar arquivos" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Atualizar arquivos" }) as HTMLButtonElement).disabled).toBe(false));
    navigate("Histórico"); navigate("Configurações");
    expect((setting("slider", "Volume") as HTMLInputElement).value).toBe("75");
    const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); expect(event.defaultPrevented).toBe(true);
    expect(saveButton().disabled).toBe(false); expect(localStorage.getItem(audioStorageKey)).toBeNull(); expect(mocks.sound).not.toHaveBeenCalled();
  });
  it("envia só os arquivos escolhidos e exige ao menos um", async () => {
    await start(); const dialog = await openPreview();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    const confirm = within(dialog).getByRole("button", { name: "Confirmar organização" }) as HTMLButtonElement;
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Organizar a.txt" }));
    within(dialog).getByText("0 de 1 selecionados");
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Selecionar todos os arquivos prontos" }));
    within(dialog).getByText("1 de 1 selecionados");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Organizar a.txt" }));
    expect(confirm.disabled).toBe(true);
  });
  it("mostra o novo nome antes de renomear um conflito e o envia ao confirmar", async () => {
    snapshot.files = [{ ...snapshot.files[0], status: "conflict", reason: "Já existe", rename_to: "/isolated/destination/Documentos/a (2).txt" }];
    await start(); const dialog = await openPreview();
    expect(within(dialog).queryByText(/a \(2\)\.txt/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Renomear arquivos em conflito" }));
    within(dialog).getAllByText(/a \(2\)\.txt/);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    mocks.organize.mockResolvedValueOnce(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    await waitFor(() => expect(mocks.organize).toHaveBeenCalledOnce());
    expect(mocks.organize.mock.calls[0].slice(1)).toEqual([[], true]);
  });
  it("avisa uma vez por temporada que a decoração pode ser desligada, e desliga ali mesmo", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 11, 10, 12)); snapshot.preferences.seasonal = true;
    localStorage.removeItem("download-organizer-holiday-notice");
    try {
      await start();
      fireEvent.click(screen.getByRole("button", { name: "Desligar decoração" }));
      await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...initial, seasonal: false }, { ...initial, seasonal: true }));
      expect(screen.queryByText("A decoração de fim de ano está ativa")).toBeNull();
      expect(localStorage.getItem("download-organizer-holiday-notice")).toBe("2026");
    } finally { vi.useRealTimers(); }
  });
  it("o banner da retrospectiva espera o aviso da decoração sair", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 11, 10, 12)); snapshot.preferences.seasonal = true;
    snapshot.history = [{ id: 1, created: new Date(2026, 10, 20).getTime() / 1000, kind: "manual", movements: [] }];
    mocks.statistics.mockResolvedValueOnce({ operations: [{ created: new Date(2026, 10, 20).getTime() / 1000, automatic: false, files: 20, bytes: 20 }], categories: [["documents", 20, 20]], extensions: [["txt", 20]], largest: [["a.txt", 1, "documents"]], undone: 0, failed: 0 });
    localStorage.removeItem("download-organizer-holiday-notice"); localStorage.removeItem("download-organizer-review-banner");
    try {
      await start();
      expect(screen.getByText("A decoração de fim de ano está ativa")).toBeTruthy();
      expect(screen.queryByText("O seu ano em arquivos está pronto")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Entendi" }));
      expect(await screen.findByText("O seu ano em arquivos está pronto")).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });
  it("recolhe a barra lateral para só os ícones, lembra a escolha e mostra a última organização", async () => {
    snapshot.history = [{ id: 1, created: new Date(2026, 10, 20, 9, 30).getTime() / 1000, kind: "manual", movements: [] }];
    localStorage.removeItem("download-organizer-sidebar");
    try {
      await start();
      fireEvent.click(screen.getByRole("button", { name: /^Última organização/ }));
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Histórico");
      const toggle = screen.getByRole("button", { name: "Recolher menu" });
      toggle.focus(); fireEvent.click(toggle);
      expect(document.activeElement).toBe(toggle);
      expect(toggle.getAttribute("aria-label")).toBe("Expandir menu");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(localStorage.getItem("download-organizer-sidebar")).toBe("collapsed");
      // The names leave the screen but stay for screen readers.
      expect(screen.getByRole("button", { name: "Arquivos" })).toBeTruthy();
    } finally { localStorage.removeItem("download-organizer-sidebar"); }
  });
  it("salva as opções de notificações, atualizações, iniciar com o Windows e menu do Explorador", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("switch", "Mostrar notificações"));
    fireEvent.click(setting("switch", "Iniciar com o Windows"));
    fireEvent.click(setting("switch", "Atualizar automaticamente"));
    fireEvent.click(setting("switch", "Mostrar no menu do Explorador de Arquivos"));
    fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
    expect(mocks.save.mock.calls[0][0]).toMatchObject({ notifications: false, updates: false, autostart: true, context_menu: false });
  });
  it("oferece instalar uma nova versão e espera o rascunho ser resolvido", async () => {
    await start();
    expect(screen.queryByRole("button", { name: "Instalar agora" })).toBeNull();
    snapshot.update_version = "9.9.9"; await updateSnapshot();
    screen.getByText(/9\.9\.9/);
    navigate("Configurações"); fireEvent.click(setting("switch", "Mostrar notificações"));
    const install = screen.getByRole("button", { name: "Instalar agora" }) as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    fireEvent.click(setting("switch", "Mostrar notificações"));
    expect(install.disabled).toBe(false);
    fireEvent.click(install);
    await waitFor(() => expect(mocks.installUpdate).toHaveBeenCalledOnce());
  });
  it("fechar com a automação ligada esconde a janela na bandeja, sem encerrar", async () => {
    snapshot.preferences.automatic = true; await start();
    const preventDefault = vi.fn(); act(() => mocks.closeHandler?.({ preventDefault }));
    expect(preventDefault).toHaveBeenCalledOnce(); expect(mocks.hide).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Continuar no aplicativo" })).toBeNull();
  });
  it("esconder na bandeja fecha a visualização, para a mídia não continuar tocando", async () => {
    snapshot.preferences.automatic = true; await start(); navigate("Arquivos");
    fireEvent.click(screen.getByRole("button", { name: "Visualizar a.txt" }));
    await screen.findByRole("dialog", { name: "Visualizar arquivo" });
    act(() => mocks.closeHandler?.({ preventDefault: vi.fn() }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Visualizar arquivo" })).toBeNull());
    expect(mocks.hide).toHaveBeenCalledOnce();
  });
  it("fechar com a automação desligada encerra normalmente", async () => {
    await start();
    const preventDefault = vi.fn(); act(() => mocks.closeHandler?.({ preventDefault }));
    expect(preventDefault).not.toHaveBeenCalled(); expect(mocks.hide).not.toHaveBeenCalled();
  });
  it("rascunho não salvo impede esconder na bandeja e sair pela bandeja", async () => {
    snapshot.preferences.automatic = true; await start(); navigate("Configurações"); volume(65);
    act(() => mocks.closeHandler?.({ preventDefault: vi.fn() }));
    expect(mocks.hide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continuar no aplicativo" }));
    act(() => mocks.events.get("tray-quit")?.({ payload: null }));
    screen.getByRole("button", { name: "Continuar no aplicativo" }); expect(mocks.close).not.toHaveBeenCalled();
  });
  it("sair pela bandeja encerra quando não há nada pendente", async () => {
    snapshot.preferences.automatic = true; await start();
    await act(async () => { mocks.events.get("tray-quit")?.({ payload: null }); });
    expect(mocks.close).toHaveBeenCalledOnce(); expect(mocks.hide).not.toHaveBeenCalled();
  });
  it.each(["Salvar e sair", "Descartar e sair"])("%s reconhece alterações apenas de áudio", async name => {
    await start(); navigate("Configurações"); volume(65);
    const preventDefault = vi.fn(); act(() => mocks.closeHandler?.({ preventDefault }));
    expect(preventDefault).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name })); await waitFor(() => expect(mocks.close).toHaveBeenCalledOnce());
    expect(mocks.save).not.toHaveBeenCalled();
    if (name === "Salvar e sair") {
      expect(JSON.parse(localStorage.getItem(audioStorageKey)!)).toEqual({ enabled: true, volume: 0.65 });
      expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.saved);
    } else { expect(localStorage.getItem(audioStorageKey)).toBeNull(); expect(mocks.sound).not.toHaveBeenCalled(); }
  });
  it("falha local após salvar principais mantém somente áudio pendente, permitindo repetir sem salvar Rust", async () => {
    await start(); navigate("Configurações"); volume(70); fireEvent.click(setting("button", "Claro"));
    const original = Storage.prototype.setItem;
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("Quota"); });
    fireEvent.click(saveButton()); await screen.findAllByText(/Não foi possível salvar o áudio neste dispositivo/);
    expect(snapshot.preferences.theme).toBe("light"); expect(mocks.save).toHaveBeenCalledOnce();
    expect(localStorage.getItem(audioStorageKey)).toBeNull(); expect((setting("slider", "Volume") as HTMLInputElement).value).toBe("70");
    expect(saveButton().disabled).toBe(false); expect(screen.queryByText("Todas as alterações estão salvas.")).toBeNull();
    expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.warning);
    write.mockImplementation(original); fireEvent.click(saveButton()); await waitFor(() => expect(saveButton().disabled).toBe(true));
    expect(mocks.save).toHaveBeenCalledOnce(); expect(JSON.parse(localStorage.getItem(audioStorageKey)!).volume).toBe(0.7);
    expect(mocks.sound.mock.calls.map(([sound]) => sound)).toEqual([sounds.warning, sounds.saved]);
  });
  it("falha ao salvar áudio impede Salvar e sair e preserva o rascunho", async () => {
    await start(); navigate("Configurações"); volume(50);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
    act(() => mocks.closeHandler?.({ preventDefault: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: "Salvar e sair" }));
    await screen.findAllByText(/Não foi possível salvar o áudio neste dispositivo/);
    expect(mocks.close).not.toHaveBeenCalled(); expect(localStorage.getItem(audioStorageKey)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continuar no aplicativo" }));
    expect((setting("slider", "Volume") as HTMLInputElement).value).toBe("50");
  });
  it("ativar áudio salvo como desabilitado prepara a confirmação somente no gesto de salvar", async () => {
    localStorage.setItem(audioStorageKey, JSON.stringify({ enabled: false, volume: 0.25 }));
    await start(); navigate("Configurações"); fireEvent.click(setting("switch", "Efeitos sonoros"));
    expect(mocks.sound).not.toHaveBeenCalled(); fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton().disabled).toBe(true));
    expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.saved); expect(mocks.save).not.toHaveBeenCalled();
  });
  it("rascunho mudo não silencia operações normais nem persiste ao testar", async () => {
    await start(); navigate("Configurações"); volume(80);
    fireEvent.click(screen.getByRole("button", { name: "Testar som de organização" }));
    expect(localStorage.getItem(audioStorageKey)).toBeNull(); mocks.sound.mockClear();
    fireEvent.click(setting("switch", "Efeitos sonoros")); navigate("Visão geral");
    mocks.organize.mockImplementationOnce(async () => { snapshot.history = [structuredClone(operation)]; return 42; });
    const dialog = await openPreview(); fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    await waitFor(() => expect(mocks.sound).toHaveBeenCalledExactlyOnceWith(sounds.organize));
    expect(localStorage.getItem(audioStorageKey)).toBeNull();
  });
});

describe("feedback de operações breves", () => {
  it.each(["preview", "refresh"] as const)("%s bloqueia duplicatas e respeita a apresentação específica em ações rápidas e lentas", async kind => {
    await start(); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const target = kind === "preview" ? mocks.preview : mocks.snapshot;
    const name = kind === "preview" ? "Organizar arquivos" : "Atualizar arquivos";
    const heading = kind === "preview" ? "Preparando e verificando arquivos…" : "Verificando o estado atual…";
    const result = kind === "preview" ? { id: 9, created: Math.floor(Date.now() / 1000), files: snapshot.files, folder: null } : snapshotPayload();
    const quick = deferred<Preview | Snapshot>(); target.mockReturnValueOnce(quick.promise);
    const button = screen.getByRole("button", { name }); const calls = target.mock.calls.length;
    fireEvent.click(button); fireEvent.click(button);
    expect((button as HTMLButtonElement).disabled).toBe(true); expect(target).toHaveBeenCalledTimes(calls + 1);
    if (kind === "refresh") expect(button.querySelector("svg")?.classList.contains("spin")).toBe(true);
    act(() => vi.advanceTimersByTime(70)); expect(screen.queryByText(heading)).toBeNull();
    await act(async () => quick.resolve(result)); expect(screen.queryByText(heading)).toBeNull();
    const slow = deferred<Preview | Snapshot>(); target.mockReturnValueOnce(slow.promise);
    const nextName = kind === "preview" ? "Atualizar prévia" : name;
    fireEvent.click(screen.getByRole("button", { name: nextName }));
    act(() => vi.advanceTimersByTime(130)); expect(screen.queryByText(heading)).toBeNull();
    act(() => vi.advanceTimersByTime(69)); expect(screen.queryByText(heading)).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    if (kind === "preview") expect(screen.getByText(heading)).toBeTruthy();
    else {
      act(() => vi.advanceTimersByTime(5000)); expect(screen.queryByText(heading)).toBeNull();
      expect(document.querySelector(".progress-panel")).toBeNull();
      expect(button.querySelector("svg")?.classList.contains("spin")).toBe(true);
      act(() => mocks.closeHandler?.({ preventDefault: vi.fn() }));
      const close = screen.getByRole("dialog", { name: "Uma operação está em andamento" });
      expect(close.querySelector(".progress-panel")).toBeNull();
      fireEvent.click(within(close).getByRole("button", { name: "Continuar no aplicativo" }));
    }
    await act(async () => slow.resolve(result)); expect(screen.queryByText(heading)).toBeNull();
    act(() => vi.advanceTimersByTime(500)); expect(screen.queryByText(heading)).toBeNull();
    expect((screen.getByRole("button", { name: nextName }) as HTMLButtonElement).disabled).toBe(false);
    if (kind === "refresh") expect(button.querySelector("svg")?.classList.contains("spin")).toBe(false);
  });

  it.each(["preview", "refresh"] as const)("%s apresenta erros imediatamente e cancela a apresentação pendente", async kind => {
    await start(); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = deferred<Preview | Snapshot>();
    (kind === "preview" ? mocks.preview : mocks.snapshot).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole("button", { name: kind === "preview" ? "Organizar arquivos" : "Atualizar arquivos" }));
    await act(async () => pending.reject("Falha de teste"));
    expect(screen.getByText("Falha de teste")).toBeTruthy();
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByText("Preparando e verificando arquivos…")).toBeNull();
    expect(screen.queryByText("Verificando o estado atual…")).toBeNull();
    expect(screen.getByText("Falha de teste")).toBeTruthy();
  });

  it("cancela o agendamento de apresentação ao desmontar", async () => {
    await start(); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = deferred<Preview>(); mocks.preview.mockReturnValueOnce(pending.promise);
    const clear = vi.spyOn(globalThis, "clearTimeout");
    fireEvent.click(screen.getByRole("button", { name: "Organizar arquivos" }));
    const timers = vi.getTimerCount(); cleanup();
    expect(clear).toHaveBeenCalled(); expect(vi.getTimerCount()).toBeLessThan(timers);
    act(() => vi.advanceTimersByTime(300)); expect(screen.queryByText("Preparando e verificando arquivos…")).toBeNull();
  });
});

describe("composição desktop", () => {
  it("visualiza o arquivo da tabela sem preparar organização e restaura o foco ao fechar", async () => {
    await start(); navigate("Arquivos");
    const trigger = screen.getByRole("button", { name: "Visualizar a.txt" });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Visualizar arquivo" });
    await within(dialog).findByText("Visualização não disponível para este formato.");
    expect(mocks.filePreview).toHaveBeenCalledExactlyOnceWith(snapshot.files[0]);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.organize).not.toHaveBeenCalled();
    expect(mocks.undo).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
  it("usa o idioma do sistema informado pelo aplicativo nativo", async () => {
    snapshot.language = "en";
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");
  });

  it.each(["dark", "light"] as const)("usa o símbolo oficial com contraste no tema %s, preservando os demais ícones", async theme => {
    snapshot.preferences.theme = theme;
    await start();
    const brand = document.querySelector<HTMLImageElement>(".brand-icon img")!;
    expect(brand.getAttribute("src")).toBe(theme === "light" ? brandPrimary : brandWhite);
    expect(brand.getAttribute("width")).toBe("32"); expect(brand.getAttribute("height")).toBe("32");
    expect(brand.getAttribute("alt")).toBe(""); expect(brand.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector(".brand-icon svg")).toBeNull();
    expect(screen.getByRole("button", { name: "Organizar arquivos" }).querySelector("svg.lucide-folder-down")).toBeTruthy();
  });
  it("busca e filtra 10.000 registros sem renormalizar nomes em alterações não relacionadas", async () => {
    snapshot.categories.push({ id: "images", name: "Imagens", extensions: ["png"] });
    snapshot.files = Array.from({ length: 10000 }, (_, index) => ({ ...snapshot.files[0], name: "Arquivo-" + String(index).padStart(5, "0") + ".txt", path: "/isolated/" + index + ".txt", category: index % 2 ? "images" : "documents" }));
    const normalize = vi.spyOn(String.prototype, "toLocaleLowerCase");
    await start(); navigate("Arquivos");
    const normalizedFiles = () => normalize.mock.contexts.filter(value => String(value).startsWith("Arquivo-")).length;
    expect(normalizedFiles()).toBe(10000);
    const searchInput = screen.getByRole("textbox", { name: "Buscar arquivos" });
    act(() => document.querySelector<HTMLButtonElement>(".file-disclosure")!.focus());
    act(() => searchInput.focus());
    fireEvent.change(screen.getByRole("textbox", { name: "Buscar arquivos" }), { target: { value: "ARQUIVO-09999" } });
    expect(document.activeElement).toBe(searchInput);
    expect(screen.getByText("1 arquivo")).toBeTruthy(); expect(screen.getByText("Arquivo-09999.txt")).toBeTruthy();
    expect(normalizedFiles()).toBe(10000);
    fireEvent.change(screen.getByRole("textbox", { name: "Buscar arquivos" }), { target: { value: "" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Filtrar por categoria" }), { target: { value: "images" } });
    expect(screen.getByText("5000 arquivos")).toBeTruthy();
    navigate("Configurações"); fireEvent.click(setting("button", "Claro")); navigate("Arquivos");
    expect(normalizedFiles()).toBe(10000);
    expect(screen.getByText("5000 arquivos")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Buscar arquivos" }), { target: { value: "inexistente" } });
    fireEvent.click(screen.getByRole("button", { name: "Limpar filtros" }));
    expect(screen.getByText("10000 arquivos")).toBeTruthy();
    expect(document.querySelectorAll("tr[data-file-path]").length).toBeLessThan(25);
  });
  it("leva aos conflitos, salva com Ctrl+S e visualiza com duplo clique", async () => {
    snapshot.files = [snapshot.files[0], { ...snapshot.files[0], name: "b.txt", path: "/isolated/source/b.txt", status: "conflict", reason: "Já existe" }];
    await start();
    fireEvent.click(screen.getByRole("button", { name: "Ver conflitos" }));
    expect((screen.getByRole("combobox", { name: "Filtrar por categoria" }) as HTMLSelectElement).value).toBe("status:conflict");
    expect(screen.getByRole("option", { name: "Conflitos (1)" })).toBeTruthy();
    expect([...document.querySelectorAll("tr[data-file-path] strong")].map(cell => cell.textContent)).toEqual(["b.txt"]);
    // A double click on the row opens the preview; on the details button it doesn't.
    fireEvent.doubleClick(document.querySelector(".file-disclosure")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.doubleClick(document.querySelector("tr[data-file-path]")!);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
  });
  it("cria pela linha uma regra que mantém o arquivo na origem, antes das outras e só uma vez", async () => {
    snapshot.preferences.rules = [{ pattern: "*.txt", folder: "Textos", keep: false }];
    await start(); navigate("Arquivos");
    fireEvent.click(document.querySelector(".file-disclosure")!);
    fireEvent.click(screen.getByRole("button", { name: "Nunca organizar este arquivo" }));
    expect(screen.getByRole("tab", { name: "Regras personalizadas" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("textbox", { name: "Padrão do nome do arquivo" }).map(input => (input as HTMLInputElement).value)).toEqual(["a.txt", "*.txt"]);
    expect((screen.getAllByRole("checkbox", { name: "Deixar no lugar" })[0] as HTMLInputElement).checked).toBe(true);
    navigate("Arquivos");
    fireEvent.click(document.querySelector(".file-disclosure")!);
    fireEvent.click(screen.getByRole("button", { name: "Nunca organizar este arquivo" }));
    expect(screen.getAllByRole("textbox", { name: "Padrão do nome do arquivo" })).toHaveLength(2);
  });
  it("abre a pasta de destino pelo Explorer e explica quando ela ainda não existe", async () => {
    await start();
    fireEvent.click(screen.getByRole("button", { name: "Abrir pasta de destino" }));
    expect(mocks.openFolder).toHaveBeenCalledWith("destination");
    mocks.openFolder.mockRejectedValueOnce("Esta pasta ainda não existe. Ela é criada quando os arquivos são organizados.");
    fireEvent.click(screen.getByRole("button", { name: "Abrir pasta de destino" }));
    expect(await screen.findByText("Esta pasta ainda não existe. Ela é criada quando os arquivos são organizados.")).toBeTruthy();
  });
  it("lembra a ordem dos arquivos depois de reiniciar", async () => {
    await start(); navigate("Arquivos");
    fireEvent.change(screen.getByRole("combobox", { name: "Ordenar arquivos" }), { target: { value: "largest" } });
    cleanup();
    await start(); navigate("Arquivos");
    expect((screen.getByRole("combobox", { name: "Ordenar arquivos" }) as HTMLSelectElement).value).toBe("largest");
  });
  it("ordena a lista, limpa a busca e conta os arquivos de cada categoria", async () => {
    snapshot.files = [["a.txt", 1, 300], ["b.txt", 3, 100], ["c.txt", 2, 200]].map(([name, modified, size]) => ({ ...snapshot.files[0], name: name as string, path: "/isolated/source/" + name, modified: modified as number, size: size as number }));
    await start(); navigate("Arquivos");
    const names = () => [...document.querySelectorAll("tr[data-file-path] strong")].map(cell => cell.textContent);
    expect(names()).toEqual(["a.txt", "b.txt", "c.txt"]);
    const sort = screen.getByRole("combobox", { name: "Ordenar arquivos" });
    fireEvent.change(sort, { target: { value: "newest" } });
    expect(names()).toEqual(["b.txt", "c.txt", "a.txt"]);
    fireEvent.change(sort, { target: { value: "largest" } });
    expect(names()).toEqual(["a.txt", "c.txt", "b.txt"]);
    expect(screen.getByRole("option", { name: "Documentos (3)" })).toBeTruthy();
    const search = screen.getByRole("textbox", { name: "Buscar arquivos" });
    fireEvent.change(search, { target: { value: "b" } });
    expect(names()).toEqual(["b.txt"]);
    fireEvent.keyDown(search, { key: "Escape" });
    expect((search as HTMLInputElement).value).toBe("");
    fireEvent.change(search, { target: { value: "c" } });
    fireEvent.click(screen.getByRole("button", { name: "Limpar busca" }));
    expect((search as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(search);
    expect(screen.queryByRole("button", { name: "Limpar busca" })).toBeNull();
  });
  it("leva da categoria real à tabela filtrada e mantém os nomes de navegação estáveis", async () => {
    await start();
    expect(screen.getByRole("heading", { name: "source" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Documentos.*Ativada/ }));
    expect(screen.getByRole("button", { name: "Arquivos" }).getAttribute("aria-current")).toBe("page");
    expect((screen.getByRole("combobox", { name: "Filtrar por categoria" }) as HTMLSelectElement).value).toBe("documents");
    expect(screen.getByRole("table", { name: "Arquivos da pasta de origem" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader").every(header => header.getAttribute("scope") === "col")).toBe(true);
    navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    const settings = screen.getByRole("button", { name: "Configurações" });
    expect(settings.getAttribute("aria-describedby")).toBe("pending-preferences");
    expect(document.getElementById("pending-preferences")?.textContent).toBe("Alterações não salvas");
  });
  it("mostra identidade e ocorrências da operação sem ocultar detalhes ou desfazer", async () => {
    snapshot.history = [structuredClone(operation)];
    snapshot.history[0].movements.push({ ...operation.movements[0], id: 2, source: "/isolated/source/locked.txt", status: "failed", error: "Arquivo ocupado" });
    await start(); navigate("Histórico");
    const row = screen.getByRole("region", { name: "Operação 42" });
    expect(within(row).getByText("#42")).toBeTruthy();
    expect(within(row).getByText("1 problema")).toBeTruthy();
    expect((within(row).getByRole("button", { name: "Desfazer" }) as HTMLButtonElement).disabled).toBe(false);
    const expand = within(row).getByRole("button", { name: /1 arquivo organizado/ });
    fireEvent.click(expand);
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    expect(within(row).getByText("Falhas ou itens a verificar")).toBeTruthy();
    expect(within(row).queryByText("/isolated/source/locked.txt")).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Explorar arquivos" }));
    const explorer = screen.getByRole("dialog", { name: "Arquivos da operação #42" });
    expect(await within(explorer).findByText("Arquivo ocupado")).toBeTruthy();
    expect(within(explorer).getByText("/isolated/source/locked.txt")).toBeTruthy();
  });
});

describe("rascunho de configurações", () => {
  it("mantém uma única dock nas configurações e preserva sua identidade ao editar, salvar e descartar", async () => {
    await start();
    expect(screen.queryByRole("region", { name: "Ações das configurações" })).toBeNull();
    navigate("Configurações");
    const dock = screen.getByRole("region", { name: "Ações das configurações" });
    const save = within(dock).getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement;
    const discard = within(dock).getByRole("button", { name: "Descartar alterações" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); expect(discard.disabled).toBe(true);
    expect(dock.closest(".page-content")).toBeNull();
    fireEvent.click(setting("button", "Claro"));
    expect(save.disabled).toBe(false); expect(discard.disabled).toBe(false);
    fireEvent.click(discard);
    expect(save.disabled).toBe(true);
    fireEvent.click(setting("switch", "Documentos"));
    fireEvent.click(save);
    await screen.findByText("Todas as alterações estão salvas.");
    expect(save.disabled).toBe(true); expect(discard.disabled).toBe(true);
    expect(screen.getByRole("region", { name: "Ações das configurações" })).toBe(dock);
    expect(within(dock).getAllByRole("button")).toEqual([discard, save]);
    for (const page of ["Arquivos", "Histórico", "Visão geral"]) {
      navigate(page);
      expect(screen.queryByRole("region", { name: "Ações das configurações" })).toBeNull();
    }
    navigate("Configurações");
    expect((screen.getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("bloqueia ações durante o salvamento e mantém o rascunho após uma falha", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    const pending = deferred<Preferences>(); mocks.save.mockReturnValueOnce(pending.promise);
    const dock = screen.getByRole("region", { name: "Ações das configurações" });
    fireEvent.click(within(dock).getByRole("button", { name: "Salvar preferências" }));
    const save = within(dock).getByRole("button", { name: "Salvando…" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect((within(dock).getByRole("button", { name: "Descartar alterações" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(save); expect(mocks.save).toHaveBeenCalledOnce();
    await act(async () => pending.reject("Falha isolada ao salvar"));
    await screen.findAllByText("Falha isolada ao salvar");
    expect(setting("button", "Claro").getAttribute("aria-pressed")).toBe("true");
    expect(save.disabled).toBe(false);
    expect(screen.getByRole("region", { name: "Ações das configurações" })).toBe(dock);
  });
  it("preserva alterações ao navegar e só descarta explicitamente", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    navigate("Histórico");
    expect(screen.getByText("Você tem configurações não salvas")).toBeTruthy();
    navigate("Configurações");
    expect(setting("button", "Claro").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Descartar alterações" }));
    expect(setting("button", "Escuro").getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("preserva o rascunho externo e exige revisão antes de sobrescrever", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    snapshot.preferences = { ...initial, automatic: true };
    await updateSnapshot();
    expect(screen.getByText("As configurações salvas foram atualizadas")).toBeTruthy();
    expect(setting("button", "Claro").getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Manter meu rascunho no lugar desta versão" }));
    fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ ...initial, theme: "light" }, { ...initial, automatic: true }));
    await screen.findByText("Todas as alterações estão salvas.");
  });
  it("não anuncia um rascunho salvo enquanto a versão externa ainda precisa de revisão", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    snapshot.preferences = { ...initial, automatic: true };
    await updateSnapshot();
    fireEvent.click(setting("button", "Escuro"));
    expect(screen.getByText("As configurações salvas mudaram. Revise seu rascunho antes de salvar.")).toBeTruthy();
    expect(screen.queryByText("Todas as alterações estão salvas.")).toBeNull();
    expect((screen.getByRole("button", { name: "Salvar preferências" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("mantém alterações pendentes e não fecha o app se salvar falhar", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    const preventDefault = vi.fn();
    act(() => mocks.closeHandler?.({ preventDefault }));
    expect(preventDefault).toHaveBeenCalledOnce();
    mocks.save.mockRejectedValueOnce("Falha ao gravar preferências");
    fireEvent.click(screen.getByRole("button", { name: "Salvar e sair" }));
    await screen.findAllByText("Falha ao gravar preferências");
    expect(mocks.close).not.toHaveBeenCalled();
    expect(screen.getByText("Alterações não salvas. As configurações salvas continuam em uso.")).toBeTruthy();
  });
  it("salva antes de permitir fechar e intercepta beforeunload", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event); expect(event.defaultPrevented).toBe(true);
    act(() => mocks.closeHandler?.({ preventDefault: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: "Salvar e sair" }));
    await waitFor(() => expect(mocks.close).toHaveBeenCalledOnce());
    expect(snapshot.preferences.theme).toBe("light");
  });
  it("informa preferências salvas sem esconder falha de monitoramento", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    mocks.save.mockImplementationOnce(async prefs => {
      snapshot.preferences = prefs; snapshot.watch_error = "Monitoramento indisponível"; return prefs;
    });
    fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
    await screen.findByText("Preferências salvas. Confira também o estado do monitoramento.");
    expect(screen.getByText("Monitoramento indisponível")).toBeTruthy();
    expect(screen.getByText("Todas as alterações estão salvas.")).toBeTruthy();
  });
});

describe("prévia e operações", () => {
  it("estabiliza os textos e conclui um lote manual curto sem esperar o intervalo visual", async () => {
    await start(); const dialog = await openPreview();
    const pending = deferred<number>(); mocks.organize.mockReturnValueOnce(pending.promise);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    vi.useFakeTimers();
    progress({ kind: "manual", phase: "organizing", operation_id: 42, completed: 0, total: 5000, name: "first.txt" });
    for (let i = 1; i < 5000; i++) progress({ kind: "manual", phase: i % 2 ? "preparing" : "organizing", operation_id: 42, completed: i, total: 5000, name: "rapid-" + i + ".txt" });
    expect(within(dialog).getByText("Organizando arquivos…")).toBeTruthy();
    expect(within(dialog).getByRole("progressbar").getAttribute("value")).toBe("0");
    expect(within(dialog).queryByText("first.txt")).toBeNull();
    expect(within(dialog).getByRole("progressbar").closest("[aria-live]")).toBeNull();
    progress({ kind: "manual", phase: "completed", operation_id: 42, completed: 5000, total: 5000, name: "" });
    expect(within(dialog).getByText("Concluído")).toBeTruthy();
    snapshot.history = [structuredClone(operation)]; snapshot.preview_id = null;
    await act(async () => pending.resolve(42));
    expect(within(dialog).getByText("Concluído")).toBeTruthy();
    expect(within(dialog).getByText(/1 organizado/)).toBeTruthy();
    act(() => vi.advanceTimersByTime(300));
    expect(within(dialog).queryByRole("progressbar")).toBeNull();
    expect(within(dialog).getByText("Concluído")).toBeTruthy();
  });

  it("conclui lotes automáticos imediatamente e reinicia o progresso somente para um novo lote", async () => {
    await start(); vi.useFakeTimers();
    const send = (phase: Progress["phase"], completed: number, id: number | null) => progress({ kind: "automatic", phase, completed, total: 5000, operation_id: id, name: "changing.txt" });
    send("preparing", 0, null); send("organizing", 0, 42); send("preparing", 4999, 42);
    snapshot.history = [{ ...structuredClone(operation), kind: "automatic" }];
    await act(async () => send("completed", 5000, 42));
    expect(screen.getByText("Concluído")).toBeTruthy();
    expect(screen.getByText(/1 organizado/)).toBeTruthy();
    act(() => vi.advanceTimersByTime(150)); expect(screen.queryByRole("progressbar")).toBeNull();
    send("preparing", 0, null); send("organizing", 0, 43); send("organizing", 100, 43);
    act(() => vi.advanceTimersByTime(150));
    expect(screen.getByRole("progressbar").getAttribute("value")).toBe("100");
    await act(async () => send("error", 100, 43));
    expect(screen.getByText("A operação encontrou um erro")).toBeTruthy();
    act(() => vi.advanceTimersByTime(150)); expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("mantém a confirmação segura por identificador com uma prévia de 5.000 arquivos", async () => {
    snapshot.files = Array.from({ length: 5000 }, (_, index) => ({ ...snapshot.files[0], name: "Arquivo-" + index + ".txt", path: "/isolated/preview/" + index + ".txt" }));
    await start(); const dialog = await openPreview();
    expect(within(dialog).getByText("5000 prontos")).toBeTruthy();
    expect(within(dialog).getByRole("table").getAttribute("aria-rowcount")).toBe("5001");
    expect(dialog.querySelectorAll("tr[data-file-path]").length).toBeLessThan(25);
    const pending = deferred<number>(); mocks.organize.mockReturnValueOnce(pending.promise);
    const id = snapshot.preview_id;
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    expect(mocks.organize).toHaveBeenCalledExactlyOnceWith(id, [], false);
    expect(snapshot.files).toHaveLength(5000);
    snapshot.history = [structuredClone(operation)]; snapshot.preview_id = null;
    await act(async () => pending.resolve(42));
  });
  it("mostra o registro parcial do lote se a execução for interrompida", async () => {
    await start(); const dialog = await openPreview();
    const pending = deferred<number>(); mocks.organize.mockReturnValueOnce(pending.promise);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    progress({ kind: "manual", phase: "organizing", operation_id: 42, completed: 1, total: 2, name: "a.txt" });
    snapshot.history = [structuredClone(operation)]; snapshot.preview_id = null;
    await act(async () => pending.reject("Falha ao registrar o próximo arquivo"));
    await within(dialog).findByText("Falha ao registrar o próximo arquivo");
    expect(within(dialog).getByText(/1 organizado/)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Confirmar organização" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Ver resultado no histórico" }));
    expect(screen.getByRole("button", { name: /1 arquivo organizado/ }).getAttribute("aria-expanded")).toBe("true");
  });
  it("bloqueia a prévia anterior quando a atualização falha", async () => {
    await start(); const dialog = await openPreview();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    mocks.preview.mockRejectedValueOnce("Origem indisponível");
    fireEvent.click(within(dialog).getByRole("button", { name: "Atualizar prévia" }));
    await within(dialog).findByText("Origem indisponível");
    expect((within(dialog).getByRole("button", { name: "Confirmar organização" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }) as HTMLInputElement).disabled).toBe(true);
    expect(mocks.organize).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Atualizar prévia" }));
    await waitFor(() => expect((within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }) as HTMLInputElement).disabled).toBe(false));
    expect((within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 })));
  });
  it("não apresenta os resultados de outro lote automático enquanto atualiza o histórico", async () => {
    snapshot.history = [{ ...structuredClone(operation), kind: "automatic" }];
    await start();
    progress({ kind: "automatic", phase: "completed", operation_id: 43, completed: 1, total: 1, name: "" });
    const feedback = screen.getByText("Concluído").closest("[role=status]")! as HTMLElement;
    expect(within(feedback).queryByText(/1 organizado/)).toBeNull();
    snapshot.history.unshift({ ...structuredClone(operation), id: 43, kind: "automatic" });
    await updateSnapshot();
    expect(within(feedback).getByText(/1 organizado/)).toBeTruthy();
  });
  it("bloqueia prévia expirada e exige conferir uma nova versão", async () => {
    await start();
    mocks.preview.mockImplementationOnce(async () => {
      snapshot.preview_id = 7;
      return { id: 7, created: Math.floor(Date.now() / 1000) - 301, files: snapshot.files, folder: null };
    });
    const dialog = await openPreview();
    expect(within(dialog).getByText(/Esta prévia expirou/)).toBeTruthy();
    const confirm = within(dialog).getByRole("button", { name: "Confirmar organização" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Atualizar prévia" }));
    await waitFor(() => expect(within(dialog).queryByText(/Esta prévia expirou/)).toBeNull());
    expect((within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }) as HTMLInputElement).checked).toBe(false);
    expect(confirm.disabled).toBe(true);
    expect(mocks.organize).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    expect(confirm.disabled).toBe(false);
  });
  it("detecta invalidação pelo backend e não reutiliza confirmação", async () => {
    await start(); const dialog = await openPreview();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    snapshot.preview_id = null; await updateSnapshot();
    expect(within(dialog).getByText(/invalidada por outra operação/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    expect(mocks.organize).not.toHaveBeenCalled();
  });
  it("mostra progresso no modal, impede confirmação dupla e aguarda antes de fechar", async () => {
    await start(); const dialog = await openPreview();
    const pending = deferred<number>(); mocks.organize.mockReturnValueOnce(pending.promise);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    const confirm = within(dialog).getByRole("button", { name: "Confirmar organização" });
    fireEvent.click(confirm); fireEvent.click(confirm);
    expect(mocks.organize).toHaveBeenCalledOnce();
    expect(within(dialog).getByText("Preparando e verificando arquivos…")).toBeTruthy();
    progress({ kind: "manual", phase: "organizing", completed: 0, total: 1, name: "a.txt" });
    expect(within(dialog).getByText("Organizando arquivos…")).toBeTruthy();
    expect(within(dialog).getByRole("progressbar")).toBeTruthy();
    act(() => mocks.closeHandler?.({ preventDefault: vi.fn() }));
    expect((screen.getByRole("button", { name: "Sair" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Continuar no aplicativo" }));
    snapshot.history = [structuredClone(operation)]; snapshot.files = []; snapshot.preview_id = null;
    await act(async () => pending.resolve(42));
    await screen.findByRole("dialog", { name: "Resultado da organização" });
    expect(within(dialog).getByText(/1 organizado/)).toBeTruthy();
    expect(mocks.close).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Ver resultado no histórico" }));
    const history = screen.getByRole("button", { name: /1 arquivo organizado/ });
    expect(history.getAttribute("aria-expanded")).toBe("true");
  });
  it("permite atualizar após erro de confirmação sem repetir o identificador antigo", async () => {
    await start(); const dialog = await openPreview();
    mocks.organize.mockRejectedValueOnce("PREVIEW_INVALID: A prévia foi invalidada");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar organização" }));
    await within(dialog).findByText("A prévia foi invalidada");
    expect((within(dialog).getByRole("button", { name: "Confirmar organização" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Atualizar prévia" }));
    await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Atualizar prévia" }) as HTMLButtonElement).disabled).toBe(false));
    expect((within(dialog).getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }) as HTMLInputElement).checked).toBe(false);
    expect(mocks.organize).toHaveBeenCalledOnce();
  });
  it("confirma 10.000 arquivos uma única vez usando o ID original e mantém bloqueios durante a restauração", async () => {
    snapshot.history = [{ ...operation, movements: Array.from({ length: 10000 }, (_, index) => ({ ...operation.movements[0], id: index + 1, source: `/isolated/source/File-${index}.txt`, destination: `/isolated/destination/File-${index}.txt` })) }];
    await start(); navigate("Histórico");
    fireEvent.click(screen.getByRole("button", { name: "Desfazer" }));
    const dialog = await screen.findByRole("dialog", { name: "Restaurar os arquivos para a origem?" });
    expect(within(dialog).getByText("Operação #42 · 10000 de 10000 arquivos para restaurar")).toBeTruthy();
    const rows = dialog.querySelectorAll("[data-undo-movement-id]");
    expect(rows.length).toBeGreaterThan(0); expect(rows.length).toBeLessThan(25);
    const pending = deferred<void>(); mocks.undo.mockReturnValueOnce(pending.promise);
    const confirm = within(dialog).getByRole("button", { name: "Confirmar restauração" });
    fireEvent.click(confirm); fireEvent.click(confirm);
    expect(mocks.undo).toHaveBeenCalledExactlyOnceWith(operation.id);
    expect((within(dialog).getByRole("button", { name: "Cancelar" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" }); expect(screen.getByRole("dialog")).toBe(dialog);
    snapshot.history[0].movements = snapshot.history[0].movements.map(movement => ({ ...movement, status: "undone" }));
    await act(async () => pending.resolve());
    await screen.findByRole("dialog", { name: "Resultado da restauração" });
    expect(within(dialog).getByText(/10000 restaurados · 0 ainda no destino/)).toBeTruthy();
    expect(dialog.querySelectorAll("[data-undo-movement-id]")).toHaveLength(0);
  });
  it("mostra restauração em andamento e resultados reais de desfazer", async () => {
    snapshot.history = [structuredClone(operation)]; await start(); navigate("Histórico");
    fireEvent.click(screen.getByRole("button", { name: "Desfazer" }));
    const dialog = await screen.findByRole("dialog", { name: "Restaurar os arquivos para a origem?" });
    const pending = deferred<void>(); mocks.undo.mockReturnValueOnce(pending.promise);
    const confirm = within(dialog).getByRole("button", { name: "Confirmar restauração" });
    fireEvent.click(confirm); fireEvent.click(confirm); expect(mocks.undo).toHaveBeenCalledOnce();
    progress({ kind: "undo", phase: "organizing", completed: 0, total: 1, name: "a.txt" });
    expect(within(dialog).getByText("Restaurando arquivos…")).toBeTruthy();
    vi.useFakeTimers();
    progress({ kind: "undo", phase: "preparing", completed: 1, total: 1, name: "another.txt" });
    expect(within(dialog).getByText("Restaurando arquivos…")).toBeTruthy();
    snapshot.history[0].movements[0].status = "undone";
    await act(async () => pending.resolve());
    act(() => vi.advanceTimersByTime(150));
    vi.useRealTimers();
    await screen.findByRole("dialog", { name: "Resultado da restauração" });
    expect(within(dialog).getByText(/1 restaurado · 0 ainda no destino/)).toBeTruthy();
  });
  it("atualiza os itens reversíveis após uma restauração interrompida", async () => {
    snapshot.history = [structuredClone(operation)]; await start(); navigate("Histórico");
    fireEvent.click(screen.getByRole("button", { name: "Desfazer" }));
    const dialog = await screen.findByRole("dialog", { name: "Restaurar os arquivos para a origem?" });
    const pending = deferred<void>(); mocks.undo.mockReturnValueOnce(pending.promise);
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar restauração" }));
    progress({ kind: "undo", phase: "organizing", operation_id: 42, completed: 1, total: 1, name: "a.txt" });
    snapshot.history[0].movements[0].status = "undone";
    await act(async () => pending.reject("Lote interrompido após restaurar"));
    await within(dialog).findByText("Lote interrompido após restaurar");
    expect(within(dialog).getByText(/1 restaurado · 0 ainda no destino/)).toBeTruthy();
    expect(within(dialog).queryByText("Restaurar para: /isolated/source/a.txt")).toBeNull();
    expect((within(dialog).getByRole("button", { name: "Confirmar restauração" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Ver resultado no histórico" })).toBeTruthy();
  });
});

describe("avisos e clareza", () => {
  it("aguarda 500 ms na primeira dica, reabre sem atraso e encerra a sequência após inatividade", async () => {
    await start(); vi.useFakeTimers();
    const trigger = screen.getByText(initial.source);
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    act(() => { vi.advanceTimersByTime(499); });
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole("tooltip").textContent).toBe(initial.source);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerLeave(trigger);
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("tooltip").textContent).toBe(initial.source);
    fireEvent.keyDown(trigger, { key: "Escape" });
    fireEvent.pointerLeave(trigger);
    act(() => { vi.advanceTimersByTime(301); });
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });
  it("não mostra dicas ao atravessar o caminho e abre imediatamente pelo foco de teclado", async () => {
    await start(); vi.useFakeTimers();
    const trigger = screen.getByText(initial.source);
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.pointerLeave(trigger);
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => { trigger.focus(); });
    expect(screen.getByRole("tooltip").textContent).toBe(initial.source);
    expect(trigger.getAttribute("aria-describedby")).toBe(screen.getByRole("tooltip").id);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
  it("mantém o aviso durante recuperação falha e só o remove após confirmação do backend", async () => {
    snapshot.preferences.automatic = true; snapshot.watch_error = "Monitoramento indisponível";
    await start();
    mocks.retryMonitoring.mockRejectedValueOnce("Pasta ainda indisponível");
    fireEvent.click(screen.getByRole("button", { name: "Verificar e reativar o monitoramento" }));
    await screen.findByText("Pasta ainda indisponível");
    await waitFor(() => expect((screen.getByRole("button", { name: "Verificar e reativar o monitoramento" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText("Monitoramento indisponível")).toBeTruthy();
    mocks.retryMonitoring.mockImplementationOnce(async () => { snapshot.watch_error = null; snapshot.monitoring = true; });
    fireEvent.click(screen.getByRole("button", { name: "Verificar e reativar o monitoramento" }));
    await waitFor(() => expect(screen.queryByText("Monitoramento indisponível")).toBeNull());
    expect(screen.getAllByText("Monitoramento ativo").length).toBeGreaterThan(0);
  });
  it("ignora respostas de leitura antigas sem substituir a versão atual ou o rascunho", async () => {
    await start(); navigate("Configurações");
    fireEvent.click(setting("button", "Claro"));
    const oldSnapshot = structuredClone(snapshotPayload());
    const delayed = deferred<Snapshot>(); mocks.snapshot.mockReturnValueOnce(delayed.promise);
    fireEvent.click(screen.getByRole("button", { name: "Atualizar arquivos" }));
    snapshot.preferences = { ...initial, automatic: true };
    await updateSnapshot();
    expect(screen.getByText("As configurações salvas foram atualizadas")).toBeTruthy();
    await act(async () => delayed.resolve(oldSnapshot));
    expect(screen.getByText("As configurações salvas foram atualizadas")).toBeTruthy();
    expect(setting("button", "Claro").getAttribute("aria-pressed")).toBe("true");
  });
  it("mantém todos os problemas visíveis e recolhe sem anunciar resolução", async () => {
    snapshot.scan_error = "Pasta removida"; snapshot.watch_error = "Watcher parou";
    render(<App />); await screen.findByText("Pasta removida");
    expect(screen.getByText("Watcher parou")).toBeTruthy();
    const toggle = screen.getAllByRole("button", { name: "Ocultar detalhes do problema" })[0];
    act(() => { toggle.focus(); });
    fireEvent.click(toggle);
    expect((screen.getByText("Pasta removida") as HTMLElement).hidden).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    expect(screen.getByText("A pasta precisa de atenção · pendente")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mostrar detalhes" }));
    expect(screen.getByText("Pasta removida")).toBeTruthy();
    expect((screen.getByText("Pasta removida") as HTMLElement).hidden).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });
  it("mantém foco no diálogo animado e restaura ao título após Escape", async () => {
    await start();
    const dialog = await openPreview();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Visão geral", level: 1 }));
    expect(mocks.organize).not.toHaveBeenCalled();
    await openPreview();
    expect((screen.getByRole("checkbox", { name: "Conferi os arquivos e destinos desta prévia" }) as HTMLInputElement).checked).toBe(false);
  });
  it("diferencia filtro sem resultados e expõe motivos sem depender de hover", async () => {
    snapshot.files[0].status = "ignored"; snapshot.files[0].reason = "Categoria desativada";
    await start(); fireEvent.click(screen.getByRole("button", { name: /^Arquivos/ }));
    expect(screen.getByText("Categoria desativada")).toBeTruthy();
    const details = screen.getByText("Ver caminho e destino"); fireEvent.click(details);
    expect(screen.getByText(/Destino previsto: \/isolated/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Buscar arquivos" }), { target: { value: "nada" } });
    expect(screen.getByText("Nenhum resultado para estes filtros")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Limpar filtros" }));
    expect(screen.getByText("a.txt")).toBeTruthy();
  });
});

it("mostra o guia na primeira abertura e não repete na seguinte", async () => {
  localStorage.removeItem("download-organizer-version");
  const first = render(<App />);
  expect(await screen.findByRole("dialog", { name: "Boas-vindas ao Download Organizer" })).toBeTruthy();
  first.unmount();
  await start();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("não mostra as configurações como alteradas por fora enquanto a tela recarrega depois de salvar", async () => {
  await start(); navigate("Configurações");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Aparência" }));
  fireEvent.click(screen.getByRole("button", { name: "Español" }));
  const slow = deferred<Snapshot>(); mocks.snapshot.mockReturnValueOnce(slow.promise);
  fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
  await act(async () => {});
  expect(screen.queryByText("As configurações salvas foram atualizadas")).toBeNull();
  await act(async () => slow.resolve(snapshotPayload()));
  expect(screen.queryByText("As configurações salvas foram atualizadas")).toBeNull();
});

it("mostra o aviso de preferências salvas já no idioma novo", async () => {
  mocks.save.mockImplementationOnce(async (prefs: Preferences) => { snapshot.preferences = structuredClone(prefs); snapshot.language = "es"; return structuredClone(prefs); });
  await start(); navigate("Configurações");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Aparência" }));
  fireEvent.click(screen.getByRole("button", { name: "Español" }));
  fireEvent.click(screen.getByRole("button", { name: "Salvar preferências" }));
  expect(await screen.findByText("Preferencias guardadas. Comprueba también el estado de la supervisión.")).toBeTruthy();
});

it("mostra Compartilhar estatísticas no cabeçalho da visão geral, dos arquivos e do histórico quando há histórico", async () => {
  mocks.stats.mockResolvedValue({ files: 3, bytes: 3, automatic: 0, operations: 1, since: 1700000000, categories: [["documents", 3]] });
  await start();
  expect(screen.queryByRole("button", { name: "Compartilhar estatísticas" })).toBeNull();
  snapshot.history = [structuredClone(operation)];
  await act(async () => mocks.events.get("organizer-changed")!({ payload: null }));
  await screen.findByRole("button", { name: "Compartilhar estatísticas" });
  navigate("Histórico");
  expect(screen.getByRole("button", { name: "Compartilhar estatísticas" })).toBeTruthy();
  navigate("Arquivos");
  expect(screen.getByRole("button", { name: "Compartilhar estatísticas" })).toBeTruthy();
  navigate("Configurações");
  expect(screen.queryByRole("button", { name: "Compartilhar estatísticas" })).toBeNull();
  navigate("Visão geral");
  fireEvent.click(screen.getByRole("button", { name: "Compartilhar estatísticas" }));
  expect(await screen.findByRole("dialog", { name: "Compartilhar estatísticas" })).toBeTruthy();
  expect(mocks.stats).toHaveBeenCalledOnce();
});

it("abre o histórico quando a notificação de arquivos organizados é clicada", async () => {
  await start();
  await waitFor(() => expect(mocks.events.has("open-history")).toBe(true));
  act(() => mocks.events.get("open-history")!({ payload: null }));
  expect(screen.getByRole("heading", { name: "Histórico", level: 1 })).toBeTruthy();
});

it("abre a prévia da pasta pedida pelo menu do Explorador de Arquivos", async () => {
  await start();
  await waitFor(() => expect(mocks.events.has("organize-folder")).toBe(true));
  expect(mocks.preview).not.toHaveBeenCalled();
  mocks.takeRequestedFolder.mockResolvedValueOnce("/isolated/qualquer pasta");
  await act(async () => mocks.events.get("organize-folder")!({ payload: null }));
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledWith("/isolated/qualquer pasta"));
  const dialog = await screen.findByRole("dialog", { name: "Confira antes de organizar" });
  expect(within(dialog).getByText("Pasta a organizar: /isolated/qualquer pasta")).toBeTruthy();
});

it("troca de página pelo teclado e abre a aba certa pelo rodapé da barra lateral", async () => {
  await start();
  fireEvent.keyDown(window, { key: "2", ctrlKey: true });
  expect(screen.getByRole("heading", { name: "Arquivos", level: 1 })).toBeTruthy();
  fireEvent.keyDown(window, { key: "4", ctrlKey: true });
  expect(screen.getByRole("heading", { name: "Estatísticas", level: 1 })).toBeTruthy();
  fireEvent.keyDown(window, { key: "5", ctrlKey: true });
  expect(screen.getByRole("heading", { name: "Configurações", level: 1 })).toBeTruthy();
  // Without Ctrl, a digit is just typing.
  fireEvent.keyDown(window, { key: "1" });
  expect(screen.getByRole("heading", { name: "Configurações", level: 1 })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: `Sobre (v${version})` }));
  expect(screen.getByRole("tab", { name: "Sobre" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Monitoramento pausado" }));
  expect(screen.getByRole("tab", { name: "Organização automática" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: /^source.*destination$/ }));
  expect(screen.getByRole("tab", { name: "Pastas" }).getAttribute("aria-selected")).toBe("true");
  // "Configure" is about the folders, whatever tab was open last.
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Aparência" }));
  fireEvent.keyDown(window, { key: "1", ctrlKey: true });
  fireEvent.click(screen.getByRole("button", { name: "Configurar" }));
  expect(screen.getByRole("tab", { name: "Pastas" }).getAttribute("aria-selected")).toBe("true");
  // Never behind a dialog.
  fireEvent.keyDown(window, { key: "1", ctrlKey: true });
  await openPreview();
  fireEvent.keyDown(window, { key: "4", ctrlKey: true });
  expect(screen.getByRole("heading", { name: "Visão geral", level: 1, hidden: true })).toBeTruthy();
});

it("manda para a lixeira só os arquivos marcados que estão à vista, depois de confirmar", async () => {
  const b = { ...snapshot.files[0], name: "b.txt", path: "/isolated/source/b.txt", size: 2048 };
  snapshot.files.push(b);
  mocks.trash.mockImplementation(async (files: { path: string }[]) => { snapshot.files = snapshot.files.filter(file => !files.some(gone => gone.path === file.path)); return files.length; });
  await start(); navigate("Arquivos");
  fireEvent.click(screen.getByRole("checkbox", { name: "Selecionar todos os arquivos exibidos" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Buscar arquivos" }), { target: { value: "b." } });
  fireEvent.click(screen.getByRole("button", { name: "Mover para a Lixeira (1)" }));
  const dialog = screen.getByRole("dialog", { name: "Mover para a Lixeira?" });
  expect(within(dialog).getByText("b.txt")).toBeTruthy();
  expect(within(dialog).queryByText("a.txt")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Mover para a Lixeira" }));
  expect(await screen.findByText("Movidos para a Lixeira: 1 arquivo")).toBeTruthy();
  expect(mocks.trash).toHaveBeenCalledExactlyOnceWith([b]);
  // The button that opened the dialog is gone, so focus goes to the page heading, as after other operations.
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Arquivos", level: 1 }));
  // The picks are cleared after each send; a file left behind is reported, not counted as done.
  mocks.trash.mockResolvedValueOnce(0);
  fireEvent.change(screen.getByRole("textbox", { name: "Buscar arquivos" }), { target: { value: "" } });
  expect(screen.queryByRole("button", { name: /Mover para a Lixeira/ })).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Selecionar a.txt" }));
  fireEvent.click(screen.getByRole("button", { name: "Mover para a Lixeira (1)" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Mover para a Lixeira" }));
  expect(await screen.findByText("Não foi possível mover os arquivos para a Lixeira.")).toBeTruthy();
});

it("mostra a barra de salvar na aba Sobre só com alterações pendentes", async () => {
  await start(); navigate("Configurações");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Sobre" }));
  expect(screen.queryByRole("region", { name: "Ações das configurações" })).toBeNull();
  fireEvent.click(setting("button", "Claro"));
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Sobre" }));
  expect(screen.getByRole("region", { name: "Ações das configurações" })).toBeTruthy();
});

it("abre a aba Sobre pelo nome do app na barra lateral", async () => {
  await start();
  fireEvent.click(screen.getByRole("button", { name: "Download Organizer, Sobre" }));
  expect(screen.getByRole("heading", { name: "Configurações", level: 1 })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Sobre" }).getAttribute("aria-selected")).toBe("true");
});
