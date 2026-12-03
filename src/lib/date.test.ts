import { expect, it } from "vitest";
import { date } from "./api";
import { holidaySeason, reviewYear } from "./experience";

it("diz hoje e ontem pelo calendário, e a data curta nos outros dias", () => {
  const now = new Date(2026, 10, 9, 0, 30).getTime();
  expect(date(new Date(2026, 10, 9, 0, 5).getTime(), now)).toBe("Hoje, 00:05");
  // Yesterday at 23:50 is twenty minutes ago, but still yesterday.
  expect(date(new Date(2026, 10, 8, 23, 50).getTime(), now)).toBe("Ontem, 23:50");
  expect(date(new Date(2026, 10, 7, 9, 0).getTime(), now)).toBe("07/11/2026, 09:00");
  // A clock running ahead never reads as "tomorrow".
  expect(date(new Date(2026, 10, 10, 9, 0).getTime(), now)).toBe("10/11/2026, 09:00");
});

it("decora só de 1 de dezembro a 6 de janeiro", () => {
  expect(holidaySeason(new Date(2026, 10, 30, 23, 59))).toBe(false);
  expect(holidaySeason(new Date(2026, 11, 1, 0, 0))).toBe(true);
  expect(holidaySeason(new Date(2027, 0, 6, 23, 59))).toBe(true);
  expect(holidaySeason(new Date(2027, 0, 7, 0, 0))).toBe(false);
});

it("abre a retrospectiva de dezembro a janeiro, sobre o ano que termina", () => {
  expect(reviewYear(new Date(2026, 10, 30, 23, 59))).toBeNull();
  expect(reviewYear(new Date(2026, 11, 1, 0, 0))).toBe(2026);
  expect(reviewYear(new Date(2027, 0, 31, 23, 59))).toBe(2026);
  expect(reviewYear(new Date(2027, 1, 1, 0, 0))).toBeNull();
});
