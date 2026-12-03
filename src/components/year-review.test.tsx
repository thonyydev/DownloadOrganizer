import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Category, OperationStat, Statistics } from "@/lib/api";

const mocks = vi.hoisted(() => ({ statistics: vi.fn() }));
vi.mock("@/lib/api", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/api")>(), api: { statistics: mocks.statistics } }));
import { YearReview, highlights, yearRange } from "./year-review";

const at = (month: number, day: number, hour: number) => new Date(2026, month, day, hour).getTime() / 1000;
const op = (created: number, files: number, automatic = false): OperationStat => ({ created, automatic, files, bytes: files * 1024 });
const categories: Category[] = [{ id: "documents", name: "Documentos", extensions: [] }];
// Wednesday 18 November at 14:00 has the most files; Monday the 16th is the earlier tie for the hour count.
const year: Statistics = {
  operations: [op(at(10, 3, 9), 4, true), op(at(10, 16, 14), 6), op(at(10, 18, 14), 10, true)],
  categories: [["documents", 15, 15 * 1024], ["images", 5, 5 * 1024]], extensions: [["pdf", 12], ["png", 5]],
  largest: [["contrato.pdf", 3 * 1024 ** 2, "documents"]], undone: 2, failed: 0,
};
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("cobre o ano civil inteiro, sem o ano seguinte", () => {
  expect(yearRange(2026)).toEqual([new Date(2026, 0, 1).getTime() / 1000, new Date(2027, 0, 1).getTime() / 1000]);
});

it("resume o ano só a partir de 20 arquivos", () => {
  expect(highlights({ ...year, operations: [op(at(10, 3, 9), 19)] })).toBeNull();
  expect(highlights(year)).toEqual({
    files: 20, bytes: 20 * 1024, automatic: 14, since: at(10, 3, 9) * 1000,
    category: ["documents", 15, 15 * 1024], extension: "pdf",
    weekday: 2, hour: 14, day: new Date(2026, 10, 18).getTime(), dayFiles: 10,
    largest: ["contrato.pdf", 3 * 1024 ** 2, "documents"],
  });
});

it("conta o ano em slides e termina oferecendo a imagem", async () => {
  mocks.statistics.mockResolvedValue(year);
  const onShare = vi.fn();
  render(<YearReview year={2026} categories={categories} snow={false} onClose={() => {}} onShare={onShare} />);
  expect(mocks.statistics).toHaveBeenCalledWith(...yearRange(2026));
  expect(await screen.findByText("Seu ano em arquivos")).toBeTruthy();
  expect(screen.getByText("Retrospectiva 2026")).toBeTruthy();
  const next = () => fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
  next(); expect(screen.getByText("20")).toBeTruthy(); expect(screen.getByText("20 KB movidos")).toBeTruthy();
  next(); expect(screen.getByText("Documentos")).toBeTruthy(); expect(screen.getByText("Extensão mais comum: .pdf")).toBeTruthy();
  next(); expect(screen.getByText("Quarta-feira")).toBeTruthy(); expect(screen.getByText(/^Dia mais movimentado: 18 de novembro de 2026 · 10 arquivos$/)).toBeTruthy();
  next(); expect(screen.getByText("70%")).toBeTruthy(); expect(screen.getByText("14 de 20 arquivos")).toBeTruthy();
  next(); expect(screen.getByText("contrato.pdf")).toBeTruthy();
  next(); fireEvent.click(screen.getByRole("button", { name: "Criar a imagem" }));
  expect(onShare).toHaveBeenCalledOnce();
});

it("com poucos arquivos, explica o que falta em vez de mostrar slides", async () => {
  mocks.statistics.mockResolvedValue({ ...year, operations: [op(at(10, 3, 9), 5)] });
  const onClose = vi.fn();
  render(<YearReview year={2026} categories={categories} snow={false} onClose={onClose} onShare={() => {}} />);
  expect(await screen.findByText("Organize pelo menos 20 arquivos neste ano para ver a sua retrospectiva.")).toBeTruthy();
  // The dialog's corner X is also "Fechar": the footer button comes last.
  const close = screen.getAllByRole("button", { name: "Fechar" });
  fireEvent.click(close[close.length - 1]);
  expect(onClose).toHaveBeenCalled();
});
