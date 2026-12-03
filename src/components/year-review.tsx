import { useEffect, useMemo, useState } from "react";
import { Loader2, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { activity } from "@/components/statistics";
import { api, bytes, type Category, type Statistics } from "@/lib/api";
import { errorMessage } from "@/lib/experience";
import { locale, t } from "@/lib/i18n";

/** Below this many files the story is too thin, so the review asks for more first. */
export const REVIEW_MINIMUM = 20;
/** The calendar year in seconds: from its first second up to the next year's. */
export const yearRange = (year: number) => [new Date(year, 0, 1).getTime() / 1000, new Date(year + 1, 0, 1).getTime() / 1000] as const;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
// On a tie the first wins: Monday, the earlier hour, the earlier day.
const topIndex = (values: number[]) => values.indexOf(Math.max(...values));

/** The year's highlights, or null below the minimum. Operations come oldest first. */
export function highlights(stats: Statistics) {
  const files = sum(stats.operations.map(operation => operation.files));
  if (files < REVIEW_MINIMUM || !stats.categories.length) return null;
  const grid = activity(stats.operations);
  const days = new Map<number, number>();
  for (const operation of stats.operations) {
    const day = new Date(operation.created * 1000).setHours(0, 0, 0, 0);
    days.set(day, (days.get(day) ?? 0) + operation.files);
  }
  const [day, dayFiles] = [...days].reduce((best, entry) => entry[1] > best[1] ? entry : best);
  return {
    files,
    bytes: sum(stats.operations.map(operation => operation.bytes)),
    automatic: sum(stats.operations.map(operation => operation.automatic ? operation.files : 0)),
    since: stats.operations[0].created * 1000,
    category: stats.categories[0],
    extension: stats.extensions[0]?.[0] ?? "",
    weekday: topIndex(grid.map(sum)),
    hour: topIndex(Array.from({ length: 24 }, (_, hour) => sum(grid.map(row => row[hour])))),
    day, dayFiles,
    largest: stats.largest[0],
  };
}

type Slide = { kicker: string; value: string; lines: string[] };

function slides(found: NonNullable<ReturnType<typeof highlights>>, year: number, categories: Category[]): Slide[] {
  const number = new Intl.NumberFormat(locale());
  const files = (count: number) => `${number.format(count)} ${count === 1 ? t("file") : t("files")}`;
  const date = (ms: number) => new Intl.DateTimeFormat(locale(), { dateStyle: "long" }).format(ms);
  const name = (id: string) => categories.find(category => category.id === id)?.name ?? id;
  // 1 January 2024 was a Monday, the first row of the activity grid.
  const weekday = new Intl.DateTimeFormat(locale(), { weekday: "long" }).format(new Date(2024, 0, 1 + found.weekday));
  const time = new Intl.DateTimeFormat(locale(), { hour: "numeric", minute: "2-digit" }).format(new Date(2024, 0, 1, found.hour));
  const [category, categoryFiles] = found.category;
  const [largest, largestSize, largestCategory] = found.largest;
  return [
    { kicker: t("Your year in files"), value: String(year), lines: [`${t("Organizing since")} ${date(found.since)}`] },
    { kicker: t("Files organized"), value: number.format(found.files), lines: [`${bytes(found.bytes)} ${t("moved")}`] },
    { kicker: t("Top category"), value: name(category), lines: [`${files(categoryFiles)} · ${Math.round(categoryFiles / found.files * 100)}%`, `${t("Most common extension")}: ${found.extension ? "." + found.extension : t("No extension")}`] },
    { kicker: t("Busiest day of the week"), value: weekday[0].toLocaleUpperCase(locale()) + weekday.slice(1), lines: [`${t("Busiest hour")}: ${time}`, `${t("Busiest day")}: ${date(found.day)} · ${files(found.dayFiles)}`] },
    { kicker: t("Organized automatically"), value: `${Math.round(found.automatic / found.files * 100)}%`, lines: [`${number.format(found.automatic)} ${t("of")} ${files(found.files)}`] },
    // The name shows only here, never on the shared image.
    { kicker: t("Largest file"), value: bytes(largestSize), lines: [largest, name(largestCategory)] },
    { kicker: t("Share your year"), value: String(year), lines: [t("The image shows only totals: no file names or paths.")] },
  ];
}

export function YearReview({ year, categories, snow, onClose, onShare }: { year: number; categories: Category[]; snow: boolean; onClose: () => void; onShare: () => void }) {
  const [stats, setStats] = useState<Statistics | null>(null);
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  useEffect(() => {
    let stale = false;
    api.statistics(...yearRange(year)).then(next => { if (!stale) setStats(next); }).catch(problem => { if (!stale) setError(errorMessage(problem)); });
    return () => { stale = true; };
  }, [year]);
  const list = useMemo(() => {
    if (!stats) return null;
    const found = highlights(stats);
    return found ? slides(found, year, categories) : [];
  }, [stats, year, categories]);
  const slide = list?.[index];
  const last = !list?.length || index === list.length - 1;
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="guide">
      <div className="review-stage" aria-live="polite">
        {snow && <div className="snow" aria-hidden="true" />}
        {slide ? <><p className="review-kicker">{slide.kicker}</p><p className="review-value">{slide.value}</p>{slide.lines.map(line => <p key={line} className="review-line">{line}</p>)}</>
          : error ? <p className="inline-error" role="alert">{error}</p>
          : list ? <><p className="review-value">{year}</p><p className="review-line">{t("Organize at least 20 files this year to see your year in review.")}</p></>
          : <Loader2 className="spin" aria-label={t("Loading the stats…")} />}
      </div>
      <DialogHeader><DialogTitle>{`${t("Year in review")} ${year}`}</DialogTitle><DialogDescription>{list?.length ? `${t("Step")} ${index + 1} ${t("of")} ${list.length}` : ""}</DialogDescription></DialogHeader>
      <DialogFooter>
        {index > 0 && <Button key="back" variant="outline" onClick={() => setIndex(index - 1)}>{t("Back")}</Button>}
        {!last ? <Button key="next" onClick={() => setIndex(index + 1)}>{t("Next")}</Button>
          : list?.length ? <Button key="share" onClick={onShare}><Share2 aria-hidden="true" />{t("Create the image")}</Button>
          : <Button key="close" onClick={onClose}>{t("Close")}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
