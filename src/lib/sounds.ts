import type { Layer, SoundDefinition } from "@web-kits/audio";
import { summarizeOperation, type Operation, type OperationSummary } from "./api";

// Original create-sound recipes: short, warm sine gestures; no samples or reverb tails.
export const sounds = {
  organize: { layers: [
    { source: { type: "sine", frequency: 660, fm: { ratio: 2, depth: 18 } }, envelope: { attack: 0.008, decay: 0.13, release: 0.025 }, gain: 0.12 },
    { source: { type: "sine", frequency: 825 }, envelope: { attack: 0.008, decay: 0.13, release: 0.025 }, gain: 0.10, delay: 0.035 },
    { source: { type: "sine", frequency: 990 }, envelope: { attack: 0.008, decay: 0.13, release: 0.025 }, gain: 0.09, delay: 0.07 },
  ] },
  restore: { layers: [
    { source: { type: "sine", frequency: 990, fm: { ratio: 2, depth: 18 } }, envelope: { attack: 0.008, decay: 0.11, release: 0.025 }, gain: 0.11 },
    { source: { type: "sine", frequency: 660 }, envelope: { attack: 0.008, decay: 0.11, release: 0.025 }, gain: 0.10, delay: 0.04 },
  ] },
  warning: { layers: [
    { source: { type: "triangle", frequency: { start: 520, end: 450 } }, filter: { type: "lowpass", frequency: 1400, resonance: 0.7 }, envelope: { attack: 0.012, decay: 0.10, release: 0.025 }, gain: 0.10 },
    { source: { type: "sine", frequency: 360 }, envelope: { attack: 0.012, decay: 0.10, release: 0.025 }, gain: 0.06, delay: 0.025 },
  ] },
  saved: { source: { type: "sine", frequency: { start: 780, end: 880 } }, envelope: { attack: 0.005, decay: 0.09, release: 0.015 }, gain: 0.10 },
} satisfies Record<string, SoundDefinition>;

export type SoundName = keyof typeof sounds;

// Holiday versions, played while the holiday decorations are on: bells (a sine plus its inharmonic 2.76× partial)
// over a short sleigh-bell jingle. Warnings keep their usual sound, so they still read as warnings.
const bell = (frequency: number, gain: number, delay: number, decay: number) => [
  { source: { type: "sine", frequency }, envelope: { attack: 0.003, decay, release: 0.03 }, gain, delay },
  { source: { type: "sine", frequency: Math.round(frequency * 2.76) }, envelope: { attack: 0.003, decay: decay * 0.6, release: 0.02 }, gain: gain * 0.35, delay },
] satisfies Layer[];
const jingle = (gain: number, delay = 0.015) => ({ source: { type: "noise" }, filter: { type: "bandpass", frequency: 7000, resonance: 2.5 }, envelope: { attack: 0.002, decay: 0.07, release: 0.02 }, gain, delay }) satisfies Layer;
export const holidaySounds = {
  organize: { layers: [...bell(1047, 0.09, 0, 0.16), ...bell(1319, 0.08, 0.04, 0.16), ...bell(1568, 0.08, 0.08, 0.16), jingle(0.06)] },
  restore: { layers: [...bell(1568, 0.09, 0, 0.14), ...bell(1047, 0.09, 0.05, 0.14), jingle(0.05)] },
  saved: { layers: [...bell(1568, 0.1, 0, 0.1), jingle(0.05, 0.005)] },
} satisfies Partial<Record<SoundName, SoundDefinition>>;

// A command/progress completion alone does not prove that the individual moves succeeded.
export function operationSound(kind: "organize" | "undo", operation?: Operation | OperationSummary, expectedCount?: number): SoundName | null {
  if (!operation || (kind === "organize" && operation.kind !== "manual")) return null;
  const summary = summarizeOperation(operation);
  if (!summary.total) return null;
  if (summary.errors || (kind === "undo" ? summary.undone : summary.moved) !== summary.total
    || (expectedCount !== undefined && summary.total !== expectedCount)) return "warning";
  return kind === "undo" ? "restore" : "organize";
}
