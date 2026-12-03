import { createContext, useContext, type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { animate, motion } from "motion/react";
import { ArrowLeft, ArrowRight, Copy, Download, Gift, Loader2, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { activity } from "@/components/statistics";
import { SIZE, TONES, cardSummary, shareText, useCardActions, useCardDrawing } from "@/components/share-stats";
import { useMotionAllowed } from "@/components/motion/feedback";
import { api, bytes, totals, type Category, type Statistics } from "@/lib/api";
import { errorMessage } from "@/lib/experience";
import { locale, t } from "@/lib/i18n";
import brandWhite from "@/assets/branding/symbol-white.svg";

/** Below this many files the story is too thin, so the review asks for more first. */
const REVIEW_MINIMUM = 20;
/** The calendar year in seconds: from its first second up to the next year's. */
export const yearRange = (year: number) => [new Date(year, 0, 1).getTime() / 1000, new Date(year + 1, 0, 1).getTime() / 1000] as const;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
// On a tie the first wins: Monday, the earlier hour, day, week or month.
const topIndex = (values: number[]) => values.indexOf(Math.max(...values));
const tone = (id: string) => TONES[id] ?? TONES.other;
// The longest word, so CSS can shrink a large word to fit its column instead of breaking it.
const fit = (text: string) => ({ "--chars": Math.max(...text.split(/[\s-]+/).map(word => word.length)) }) as CSSProperties;

interface Period { start: number; end: number; files: number }

/** Months of the year, or weeks when the year started late (as 2026 did, with the app out on November 1), so the chart isn't mostly empty. */
export function periods(operations: Statistics["operations"], now = Date.now()): { weekly: boolean; periods: Period[] } {
  const first = new Date(operations[0].created * 1000);
  const year = first.getFullYear();
  const weekly = first.getMonth() >= 8;
  const list: Period[] = [];
  if (!weekly) for (let month = 0; month < 12; month++) list.push({ start: new Date(year, month, 1).getTime(), end: new Date(year, month + 1, 1).getTime(), files: 0 });
  else {
    // From the Monday of the first file's week up to this week, or the year's last week.
    const limit = Math.min(now, new Date(year + 1, 0, 1).getTime());
    const start = new Date(year, first.getMonth(), first.getDate() - (first.getDay() + 6) % 7);
    while (start.getTime() < limit) {
      const begin = start.getTime();
      start.setDate(start.getDate() + 7);
      list.push({ start: begin, end: start.getTime(), files: 0 });
    }
  }
  for (const operation of operations) {
    const at = operation.created * 1000;
    const period = list.find(item => at >= item.start && at < item.end);
    if (period) period.files += operation.files;
  }
  return { weekly, periods: list };
}

/** The year's highlights, or null below the minimum. Operations come oldest first. */
export function highlights(stats: Statistics, now = Date.now()) {
  const files = sum(stats.operations.map(operation => operation.files));
  if (files < REVIEW_MINIMUM || !stats.categories.length) return null;
  const grid = activity(stats.operations);
  const timeline = periods(stats.operations, now);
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
    categories: stats.categories,
    extensions: stats.extensions.slice(0, 5),
    ...timeline, best: topIndex(timeline.periods.map(period => period.files)),
    grid,
    weekday: topIndex(grid.map(sum)),
    hour: topIndex(Array.from({ length: 24 }, (_, hour) => sum(grid.map(row => row[hour])))),
    day, dayFiles,
    largest: stats.largest[0],
  };
}
type Found = NonNullable<ReturnType<typeof highlights>>;

// Formatting for the slides, in the current language.
function useFormat(categories: Category[]) {
  return useMemo(() => {
    const number = new Intl.NumberFormat(locale());
    const upper = (text: string) => text[0].toLocaleUpperCase(locale()) + text.slice(1);
    return {
      number: (value: number) => number.format(value),
      files: (count: number) => `${number.format(count)} ${count === 1 ? t("file") : t("files")}`,
      date: (ms: number) => new Intl.DateTimeFormat(locale(), { dateStyle: "long" }).format(ms),
      // A month by name, or a week by its days, such as "9–15 de nov." or "09/11" on the axis.
      period: ({ start, end }: Period, weekly: boolean, style: "long" | "short") => {
        if (!weekly) return upper(new Intl.DateTimeFormat(locale(), { month: style }).format(start).replace(/\.$/, ""));
        if (style === "short") return new Intl.DateTimeFormat(locale(), { day: "2-digit", month: "2-digit" }).format(start);
        const last = new Date(end); last.setDate(last.getDate() - 1);
        const day = new Intl.DateTimeFormat(locale(), { day: "numeric", month: "short" });
        return new Date(start).getMonth() === last.getMonth() ? `${new Date(start).getDate()}–${day.format(last)}` : `${day.format(start)} – ${day.format(last)}`;
      },
      // 1 January 2024 was a Monday, the first row of the activity grid.
      weekday: (index: number, style: "long" | "narrow") => upper(new Intl.DateTimeFormat(locale(), { weekday: style }).format(new Date(2024, 0, 1 + index))),
      time: (hour: number) => new Intl.DateTimeFormat(locale(), { hour: "numeric", minute: "2-digit" }).format(new Date(2024, 0, 1, hour)),
      name: (id: string) => categories.find(category => category.id === id)?.name ?? id,
    };
  }, [categories]);
}

const ease = [0.22, 1, 0.36, 1] as const;
const Moving = createContext(false);

/** Fades and lifts its content in, after `delay` seconds. Still with reduced motion. */
function Rise({ delay = 0, className, children }: { delay?: number; className?: string; children: ReactNode }) {
  const moving = useContext(Moving);
  return <motion.div className={className} initial={moving ? { opacity: 0, y: 18 } : false} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.7, delay, ease }}>{children}</motion.div>;
}

/** Counts up to the value; screen readers get only the final number. */
function CountUp({ value, format, delay = 0.3 }: { value: number; format: (value: number) => string; delay?: number }) {
  const moving = useContext(Moving);
  const visual = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = visual.current;
    if (!element || !moving) return;
    element.textContent = format(0);
    const animation = animate(0, value, { duration: 1.6, delay, ease, onUpdate: latest => { element.textContent = format(Math.round(latest)); } });
    return () => { animation.stop(); element.textContent = format(value); };
  }, [value, format, delay, moving]);
  return <><span className="sr-only">{format(value)}</span><span aria-hidden="true" ref={visual}>{format(value)}</span></>;
}

const percent = (value: number) => `${value}%`;

function Intro({ found, year, format }: { found: Found; year: number; format: ReturnType<typeof useFormat> }) {
  const moving = useContext(Moving);
  return <div className="yr-slide yr-center">
    <Rise><p className="yr-kicker">{t("Your year in files")}</p></Rise>
    <h2 className="yr-year" aria-label={String(year)}>{[...String(year)].map((digit, index) => <motion.span key={index} aria-hidden="true" initial={moving ? { opacity: 0, y: "0.5em" } : false} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.9, delay: 0.15 + index * 0.1, ease }}>{digit}</motion.span>)}</h2>
    {/* shortcut: the date is the first file of this year, right only for 2026 when the app launched; pass the first date of the whole history before the 2027 review (the share card's line too). */}
    <Rise delay={0.8}><p className="yr-line">{`${t("Organizing since")} ${format.date(found.since)}`}</p></Rise>
    <Rise delay={1.1}><p className="yr-hint">{t("Use the arrow keys or the buttons below to go through your year.")}</p></Rise>
  </div>;
}

function Volume({ found, format }: { found: Found; format: ReturnType<typeof useFormat> }) {
  const moving = useContext(Moving);
  const top = Math.max(1, ...found.periods.map(period => period.files));
  const best = found.periods[found.best];
  // About a dozen labels at most: with more weeks, every other one.
  const every = found.periods.length > 12 ? 2 : 1;
  return <div className="yr-slide yr-split">
    <div className="yr-copy">
      <Rise><p className="yr-kicker">{t("Files organized")}</p></Rise>
      <Rise delay={0.1}><p className="yr-figure"><CountUp value={found.files} format={format.number} /></p></Rise>
      <Rise delay={0.5}><p className="yr-line">{`${bytes(found.bytes)} ${t("moved")}`}</p></Rise>
      <Rise delay={0.7}><p className="yr-line">{found.weekly ? t("Busiest week") : t("Busiest month")}: <strong>{format.period(best, found.weekly, "long")}</strong> · {format.files(best.files)}</p></Rise>
    </div>
    <div className="yr-months" style={{ gridTemplateColumns: `repeat(${found.periods.length}, minmax(0, 1fr))` }} role="img" aria-label={found.periods.map(period => `${format.period(period, found.weekly, "long")}: ${format.files(period.files)}`).join(", ")}>
      {found.periods.map((period, index) => <div key={period.start} className={"yr-month" + (index === found.best ? " best" : "")}>
        <div className="yr-month-track"><motion.i style={{ height: `${Math.max(period.files / top * 100, period.files ? 3 : 1.5)}%` }} initial={moving ? { scaleY: 0 } : false} animate={{ scaleY: 1 }} transition={{ duration: 0.9, delay: 0.35 + index * Math.min(0.05, 0.6 / found.periods.length), ease }} /></div>
        <span aria-hidden="true">{(found.periods.length - 1 - index) % every === 0 ? format.period(period, found.weekly, "short") : ""}</span>
      </div>)}
    </div>
  </div>;
}

function Categories({ found, format }: { found: Found; format: ReturnType<typeof useFormat> }) {
  const moving = useContext(Moving);
  const [id, count] = found.categories[0];
  return <div className="yr-slide yr-split">
    <div className="yr-copy">
      <Rise><p className="yr-kicker">{t("Top category")}</p></Rise>
      <Rise delay={0.1}><p className="yr-figure fit" style={{ color: tone(id), ...fit(format.name(id)) }}>{format.name(id)}</p></Rise>
      <Rise delay={0.4}><p className="yr-line">{`${format.files(count)} · ${Math.round(count / found.files * 100)}% ${t("of the year")}`}</p></Rise>
    </div>
    <div className="yr-panel">
      <div className="yr-stack" role="img" aria-label={found.categories.map(([category, files]) => `${format.name(category)}: ${format.files(files)}`).join(", ")}>
        {found.categories.map(([category, files], index) => <motion.i key={category} style={{ flexGrow: files, background: tone(category) }} initial={moving ? { opacity: 0, scaleX: 0 } : false} animate={{ opacity: 1, scaleX: 1 }} transition={{ duration: 0.7, delay: 0.3 + index * 0.08, ease }} />)}
      </div>
      <ul className="yr-legend">{found.categories.slice(0, 5).map(([category, files], index) => <motion.li key={category} initial={moving ? { opacity: 0, x: -8 } : false} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.5, delay: 0.6 + index * 0.07, ease }}>
        <i style={{ background: tone(category) }} aria-hidden="true" />{format.name(category)}<strong>{format.number(files)}</strong>
      </motion.li>)}</ul>
      {!!found.extensions.length && <Rise delay={1} className="yr-extensions">
        <p>{t("Most common extensions")}</p>
        <ul>{found.extensions.map(([extension, files]) => <li key={extension}>{extension ? "." + extension : t("No extension")}<small>{format.number(files)}</small></li>)}</ul>
      </Rise>}
    </div>
  </div>;
}

function Rhythm({ found, format }: { found: Found; format: ReturnType<typeof useFormat> }) {
  const moving = useContext(Moving);
  const largest = Math.max(1, ...found.grid.flat());
  return <div className="yr-slide yr-split">
    <div className="yr-copy">
      <Rise><p className="yr-kicker">{t("Busiest day of the week")}</p></Rise>
      <Rise delay={0.1}><p className="yr-figure fit" style={fit(format.weekday(found.weekday, "long"))}>{format.weekday(found.weekday, "long")}</p></Rise>
      <Rise delay={0.4}><p className="yr-line">{t("Busiest hour")}: <strong>{format.time(found.hour)}</strong></p></Rise>
      <Rise delay={0.6}><p className="yr-line">{t("Busiest day")}: <strong>{format.date(found.day)}</strong> · {format.files(found.dayFiles)}</p></Rise>
    </div>
    <div className="yr-heatmap" role="img" aria-label={`${t("Busiest day of the week")}: ${format.weekday(found.weekday, "long")}. ${t("Busiest hour")}: ${format.time(found.hour)}`}>
      {found.grid.map((row, day) => <div key={day} className="yr-heat-row">
        <span aria-hidden="true">{format.weekday(day, "narrow")}</span>
        {row.map((value, hour) => <motion.i key={hour} className={day === found.weekday && hour === found.hour ? "peak" : ""} style={{ opacity: value ? 0.22 + value / largest * 0.78 : 0.07 }}
          initial={moving ? { scale: 0.2, opacity: 0 } : false} animate={{ scale: 1, opacity: value ? 0.22 + value / largest * 0.78 : 0.07 }} transition={{ duration: 0.45, delay: 0.25 + hour * 0.025 + day * 0.015, ease }} />)}
      </div>)}
      <div className="yr-heat-row yr-heat-hours" aria-hidden="true"><span />{Array.from({ length: 24 }, (_, hour) => <span key={hour}>{hour % 6 === 0 ? format.time(hour) : ""}</span>)}</div>
    </div>
  </div>;
}

function Automatic({ found, format }: { found: Found; format: ReturnType<typeof useFormat> }) {
  const moving = useContext(Moving);
  const share = Math.round(found.automatic / found.files * 100);
  return <div className="yr-slide yr-split">
    <div className="yr-ring" role="img" aria-label={`${t("Organized automatically")}: ${share}%`}>
      <svg viewBox="0 0 200 200" aria-hidden="true">
        <circle cx="100" cy="100" r="84" className="yr-ring-track" />
        <motion.circle cx="100" cy="100" r="84" className="yr-ring-fill" initial={moving ? { pathLength: 0 } : false} animate={{ pathLength: Math.max(share / 100, 0.001) }} transition={{ duration: 1.6, delay: 0.3, ease }} />
      </svg>
      <p aria-hidden="true"><CountUp value={share} format={percent} /></p>
    </div>
    <div className="yr-copy">
      <Rise><p className="yr-kicker">{t("Organized automatically")}</p></Rise>
      <Rise delay={0.2}><p className="yr-title">{`${format.number(found.automatic)} ${t("of")} ${format.files(found.files)}`}</p></Rise>
      <Rise delay={0.5}><p className="yr-line">{found.automatic ? t("They found their folder on their own, without a click from you.") : t("Turn on automatic organization and new downloads find their folder on their own.")}</p></Rise>
    </div>
  </div>;
}

function Largest({ found, format }: { found: Found; format: ReturnType<typeof useFormat> }) {
  const [name, size, category] = found.largest;
  const extension = name.includes(".") ? name.split(".").pop()!.slice(0, 5).toUpperCase() : "";
  return <div className="yr-slide yr-split">
    <Rise className="yr-file">
      <svg viewBox="0 0 160 200" aria-hidden="true" style={{ color: tone(category) }}>
        <path d="M14 10h92l40 40v136a4 4 0 0 1-4 4H14a4 4 0 0 1-4-4V14a4 4 0 0 1 4-4z" className="yr-file-body" />
        <path d="M106 10v36a4 4 0 0 0 4 4h36" className="yr-file-fold" />
      </svg>
      {extension && <span aria-hidden="true" style={{ color: tone(category) }}>{extension}</span>}
    </Rise>
    <div className="yr-copy">
      <Rise><p className="yr-kicker">{t("Largest file")}</p></Rise>
      <Rise delay={0.15}><p className="yr-figure">{bytes(size)}</p></Rise>
      <Rise delay={0.4}><p className="yr-name" title={name}>{name}</p></Rise>
      <Rise delay={0.55}><p className="yr-line"><i className="yr-dot" style={{ background: tone(category) }} aria-hidden="true" />{format.name(category)}</p></Rise>
      <Rise delay={0.8}><p className="yr-hint">{t("Only you see this name. It never goes on the shared image.")}</p></Rise>
    </div>
  </div>;
}

function Finale({ stats, year, categories }: { stats: Statistics; year: number; categories: Category[] }) {
  const moving = useContext(Moving);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useMemo(() => shareText(totals(stats), categories), [stats, categories]);
  useCardDrawing(canvas, text, year);
  const { status, busy, copy, save } = useCardActions(canvas);
  return <div className="yr-slide yr-split">
    <div className="yr-copy">
      <Rise><p className="yr-kicker">{`${t("That was your")} ${year}`}</p></Rise>
      <Rise delay={0.15}><p className="yr-title">{t("Thanks for organizing with Download Organizer. Happy holidays!")}</p></Rise>
      <Rise delay={0.35}><p className="yr-line">{t("Share your year as an image. It shows only totals: no file names or paths.")}</p></Rise>
      <Rise delay={0.5} className="yr-actions">
        <Button disabled={busy} onClick={() => void save()}><Download aria-hidden="true" />{t("Save image")}</Button>
        <Button variant="outline" disabled={busy} onClick={() => void copy()}><Copy aria-hidden="true" />{t("Copy image")}</Button>
      </Rise>
      <p className={status.error ? "inline-error" : "yr-status"} role={status.error ? "alert" : "status"}>{status.text}</p>
    </div>
    <motion.div className="yr-card" initial={moving ? { opacity: 0, y: 24, rotate: -4 } : false} animate={{ opacity: 1, y: 0, rotate: -1.5 }} transition={{ duration: 1, delay: 0.2, ease }}>
      <canvas ref={canvas} width={SIZE} height={SIZE} role="img" aria-label={cardSummary(text, year)} />
    </motion.div>
  </div>;
}

// A soft light behind each chapter, in its own color.
const glows = ["#5fc4be", "#5fc4be", "category", "#89b5de", "#6fcf9f", "largest", "#5fc4be"];

export function YearReview({ year, categories, snow, onClose }: { year: number; categories: Category[]; snow: boolean; onClose: () => void }) {
  const moving = useMotionAllowed();
  const [stats, setStats] = useState<Statistics | null>(null);
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  const format = useFormat(categories);
  useEffect(() => {
    let stale = false;
    api.statistics(...yearRange(year)).then(next => { if (!stale) setStats(next); }).catch(problem => { if (!stale) setError(errorMessage(problem)); });
    return () => { stale = true; };
  }, [year]);
  const found = useMemo(() => stats ? highlights(stats) : null, [stats]);
  const slides = found && stats ? [
    <Intro key="intro" found={found} year={year} format={format} />,
    <Volume key="volume" found={found} format={format} />,
    <Categories key="categories" found={found} format={format} />,
    <Rhythm key="rhythm" found={found} format={format} />,
    <Automatic key="automatic" found={found} format={format} />,
    <Largest key="largest" found={found} format={format} />,
    <Finale key="finale" stats={stats} year={year} categories={categories} />,
  ] : [];
  const count = slides.length;
  const last = index === count - 1;
  const go = (step: number) => setIndex(current => Math.min(Math.max(current + step, 0), Math.max(count - 1, 0)));
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLButtonElement && (event.key === " " || event.key === "Enter")) return;
    if (event.key === "ArrowRight" || event.key === "PageDown") { event.preventDefault(); go(1); }
    if (event.key === "ArrowLeft" || event.key === "PageUp") { event.preventDefault(); go(-1); }
  };
  const glow = glows[index] === "category" && found ? tone(found.categories[0][0]) : glows[index] === "largest" && found ? tone(found.largest[2]) : glows[index];
  return <DialogPrimitive.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Content className="yr night dark" onKeyDown={onKeyDown} aria-describedby={undefined} onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}>
        <Moving.Provider value={moving}>
          <motion.div className="yr-glow" aria-hidden="true" animate={{ backgroundColor: glow, x: index % 2 ? "-8%" : "6%", y: index % 3 ? "4%" : "-6%" }} transition={{ duration: moving ? 1.4 : 0, ease }} />
          {snow && <div className="snow" aria-hidden="true" />}
          <header className="yr-header">
            <div className="yr-progress" aria-hidden="true">{slides.map((_, slide) => <span key={slide}><motion.i initial={false} animate={{ scaleX: slide <= index ? 1 : 0 }} transition={{ duration: moving ? 0.5 : 0, ease }} /></span>)}</div>
            <div className="yr-bar">
              <DialogPrimitive.Title className="yr-brand"><img src={brandWhite} alt="" />{`${t("Year in review")} ${year}`}</DialogPrimitive.Title>
              <DialogPrimitive.Close asChild><Button variant="ghost" size="icon" aria-label={t("Close")}><X aria-hidden="true" /></Button></DialogPrimitive.Close>
            </div>
          </header>
          <div className="yr-stage" aria-live="polite">
            {error ? <div className="yr-slide yr-center"><p className="inline-error" role="alert">{error}</p></div>
              : !stats ? <div className="yr-slide yr-center"><Loader2 className="spin" aria-label={t("Loading the stats…")} /></div>
              : !count ? <div className="yr-slide yr-center"><p className="yr-year">{year}</p><p className="yr-line">{t("Organize at least 20 files this year to see your year in review.")}</p></div>
              // A new key per chapter replays its entrance. No exit: the next chapter starts at once.
              : <motion.section key={index} className="yr-chapter" aria-label={`${index + 1} ${t("of")} ${count}`} initial={moving ? { opacity: 0, filter: "blur(6px)" } : false} animate={{ opacity: 1, filter: "blur(0px)" }} transition={{ duration: 0.45 }}>
                {slides[index]}
              </motion.section>}
          </div>
          <footer className="yr-footer">
            {count ? <>
              <Button variant="ghost" disabled={index === 0} onClick={() => go(-1)}><ArrowLeft aria-hidden="true" />{t("Back")}</Button>
              <span className="yr-step">{`${index + 1} / ${count}`}</span>
              {last ? <Button onClick={onClose}>{t("Done")}</Button> : <Button onClick={() => go(1)}>{t("Next")}<ArrowRight aria-hidden="true" /></Button>}
            </> : <Button className="yr-close" onClick={onClose}>{t("Close")}</Button>}
          </footer>
        </Moving.Provider>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}

const bannerKey = "download-organizer-review-banner";

/** Announces the year in review once there is enough to show, until it's opened or dismissed. */
export function YearReviewBanner({ year, snow, onOpen }: { year: number; snow: boolean; onOpen: () => void }) {
  const [hidden, setHidden] = useState(() => localStorage.getItem(bannerKey) === String(year));
  const [found, setFound] = useState<Found | null>(null);
  const moving = useMotionAllowed();
  useEffect(() => {
    if (hidden) return;
    let stale = false;
    api.statistics(...yearRange(year)).then(stats => { if (!stale) setFound(highlights(stats)); }).catch(() => {});
    return () => { stale = true; };
  }, [year, hidden]);
  if (hidden || !found) return null;
  const dismiss = () => { localStorage.setItem(bannerKey, String(year)); setHidden(true); };
  const top = Math.max(1, ...found.periods.map(period => period.files));
  return <section className="yr-banner night dark" aria-label={`${t("Year in review")} ${year}`}>
    {snow && <div className="snow" aria-hidden="true" />}
    {/* Two story cards peeking out: the year's months or weeks behind, the year in front. */}
    <div className="yr-banner-cards" aria-hidden="true">
      <motion.div className="yr-mini yr-mini-back" initial={moving ? { opacity: 0, rotate: 0, x: -20 } : false} animate={{ opacity: 1, rotate: 7, x: 0 }} transition={{ duration: 0.9, delay: 0.3, ease }}>
        <div className="yr-mini-months">{found.periods.map((period, index) => <i key={period.start} className={index === found.best ? "best" : ""} style={{ height: `${Math.max(period.files / top * 100, 5)}%` }} />)}</div>
      </motion.div>
      <motion.div className="yr-mini yr-mini-front" initial={moving ? { opacity: 0, rotate: 0, y: 16 } : false} animate={{ opacity: 1, rotate: -5, y: 0 }} transition={{ duration: 0.9, delay: 0.15, ease }}>
        <div className="yr-mini-progress"><i /><i /><i /><i /></div>
        <span>{t("Your year in files")}</span>
        <strong>{year}</strong>
        <small>{new Intl.NumberFormat(locale()).format(found.files)} {t("files")}</small>
      </motion.div>
    </div>
    <div className="yr-banner-copy">
      <p className="yr-banner-kicker"><Gift aria-hidden="true" />{`${t("Year in review")} ${year}`}</p>
      <h2>{t("Your year in files is ready")}</h2>
      <p>{`${new Intl.NumberFormat(locale()).format(found.files)} ${t("files organized in")} ${year}. ${t("See when you organized the most, your top category and the largest file of the year.")}`}</p>
      <div className="yr-banner-actions">
        <Button onClick={() => { dismiss(); onOpen(); }}>{t("See my year in review")}<ArrowRight aria-hidden="true" /></Button>
        <Button variant="ghost" onClick={dismiss}>{t("Not now")}</Button>
      </div>
    </div>
  </section>;
}
