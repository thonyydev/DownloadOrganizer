import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Category, OperationStat, Statistics } from "@/lib/api";

const mocks = vi.hoisted(() => ({ statistics: vi.fn() }));
vi.mock("@/lib/api", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/api")>(), api: { statistics: mocks.statistics } }));
import { YearReview, YearReviewBanner, highlights, periods, yearRange } from "./year-review";

const at = (month: number, day: number, hour: number) => new Date(2026, month, day, hour).getTime() / 1000;
const op = (created: number, files: number, automatic = false): OperationStat => ({ created, automatic, files, bytes: files * 1024 });
const categories: Category[] = [{ id: "documents", name: "Documentos", extensions: [] }, { id: "images", name: "Imagens", extensions: [] }];
// Wednesday 18 November at 14:00 has the most files; Monday the 16th is the earlier tie for the hour count.
const year: Statistics = {
  operations: [op(at(10, 3, 9), 4, true), op(at(10, 16, 14), 6), op(at(10, 18, 14), 10, true)],
  categories: [["documents", 15, 15 * 1024], ["images", 5, 5 * 1024]], extensions: [["pdf", 12], ["png", 5]],
  largest: [["contrato.pdf", 3 * 1024 ** 2, "documents"]], undone: 2, failed: 0,
};
beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it("cobre o ano civil inteiro, sem o ano seguinte", () => {
  expect(yearRange(2026)).toEqual([new Date(2026, 0, 1).getTime() / 1000, new Date(2027, 0, 1).getTime() / 1000]);
});

it("resume o ano só a partir de 20 arquivos", () => {
  expect(highlights({ ...year, operations: [op(at(10, 3, 9), 19)] })).toBeNull();
  const found = highlights(year, new Date(2027, 0, 10).getTime())!;
  expect(found).toMatchObject({
    files: 20, bytes: 20 * 1024, automatic: 14, since: at(10, 3, 9) * 1000,
    extensions: [["pdf", 12], ["png", 5]], weekly: true, best: 2,
    weekday: 2, hour: 14, day: new Date(2026, 10, 18).getTime(), dayFiles: 10,
    largest: ["contrato.pdf", 3 * 1024 ** 2, "documents"],
  });
  // November 3 was a Tuesday: weeks start on Monday the 2nd, up to the year's end.
  expect(found.periods[0].start).toBe(new Date(2026, 10, 2).getTime());
  expect(found.periods.map(period => period.files).slice(0, 4)).toEqual([4, 0, 16, 0]);
  expect(found.periods[found.periods.length - 1].end).toBeGreaterThanOrEqual(new Date(2027, 0, 1).getTime());
  expect(found.grid[2][14]).toBe(10);
});

it("com o ano começado antes de setembro, o gráfico tem os 12 meses", () => {
  const months = periods([op(at(2, 5, 9), 3), op(at(11, 30, 23), 7)], new Date(2027, 0, 10).getTime());
  expect(months.weekly).toBe(false);
  expect(months.periods).toHaveLength(12);
  expect(months.periods[2].files).toBe(3);
  expect(months.periods[11]).toMatchObject({ start: new Date(2026, 11, 1).getTime(), end: new Date(2027, 0, 1).getTime(), files: 7 });
});

it("conta o ano em capítulos, pelos botões e pelas setas, e termina com a imagem", async () => {
  mocks.statistics.mockResolvedValue(year);
  const onClose = vi.fn();
  render(<YearReview year={2026} categories={categories} snow={false} onClose={onClose} />);
  expect(mocks.statistics).toHaveBeenCalledWith(...yearRange(2026));
  expect(await screen.findByText("Seu ano em arquivos")).toBeTruthy();
  expect(screen.getByRole("dialog", { name: "Retrospectiva 2026" })).toBeTruthy();
  const next = () => fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
  next(); expect(screen.getByText("20 KB movidos")).toBeTruthy(); expect(screen.getByText("Semana mais movimentada", { exact: false }).textContent).toMatch(/^Semana mais movimentada: 16–22 de nov\.? · 16 arquivos$/);
  next(); expect(screen.getByText("Categoria mais usada")).toBeTruthy(); expect(screen.getByText(".pdf")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
  expect(screen.getByText("Quarta-feira")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowLeft" });
  expect(screen.getByText("Categoria mais usada")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
  next(); expect(screen.getByText("14 de 20 arquivos")).toBeTruthy();
  next(); expect(screen.getByText("contrato.pdf")).toBeTruthy();
  next(); expect(screen.getByText("Esse foi o seu 2026")).toBeTruthy();
  expect(screen.getByRole("img", { name: /^2026\. 20 arquivos organizados/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Salvar imagem" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Concluir" }));
  expect(onClose).toHaveBeenCalled();
});

it("com poucos arquivos, explica o que falta em vez de mostrar capítulos", async () => {
  mocks.statistics.mockResolvedValue({ ...year, operations: [op(at(10, 3, 9), 5)] });
  const onClose = vi.fn();
  render(<YearReview year={2026} categories={categories} snow={false} onClose={onClose} />);
  expect(await screen.findByText("Organize pelo menos 20 arquivos neste ano para ver a sua retrospectiva.")).toBeTruthy();
  const close = screen.getAllByRole("button", { name: "Fechar" });
  fireEvent.click(close[close.length - 1]);
  expect(onClose).toHaveBeenCalled();
});

it("o banner anuncia o ano com o total, abre a retrospectiva e não volta depois de dispensado", async () => {
  mocks.statistics.mockResolvedValue(year);
  const onOpen = vi.fn();
  const { unmount } = render(<YearReviewBanner year={2026} snow={false} onOpen={onOpen} />);
  expect(await screen.findByText(/^20 arquivos organizados em 2026\./)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Ver minha retrospectiva" }));
  expect(onOpen).toHaveBeenCalledOnce();
  expect(screen.queryByRole("region", { name: "Retrospectiva 2026" })).toBeNull();
  unmount();
  render(<YearReviewBanner year={2026} snow={false} onOpen={onOpen} />);
  expect(screen.queryByRole("region", { name: "Retrospectiva 2026" })).toBeNull();
  expect(mocks.statistics).toHaveBeenCalledOnce();
});

it("o banner não aparece abaixo do mínimo, e Agora não o esconde", async () => {
  mocks.statistics.mockResolvedValue({ ...year, operations: [op(at(10, 3, 9), 5)] });
  render(<YearReviewBanner year={2026} snow={false} onOpen={() => {}} />);
  await vi.waitFor(() => expect(mocks.statistics).toHaveBeenCalled());
  expect(screen.queryByRole("region")).toBeNull();
  cleanup();
  mocks.statistics.mockResolvedValue(year);
  render(<YearReviewBanner year={2026} snow={false} onOpen={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Agora não" }));
  expect(screen.queryByRole("region")).toBeNull();
  expect(localStorage.getItem("download-organizer-review-banner")).toBe("2026");
});
