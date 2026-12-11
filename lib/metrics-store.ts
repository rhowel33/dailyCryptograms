// Server-only aggregate counter store for usage metrics.
//
// Every event is folded into plain counters bucketed by the server's date
// (UTC in the Docker image). Raw events, IPs and
// user agents are never stored. The whole store lives in memory and is
// flushed to a single JSON file a few seconds after any change, so it costs
// nothing beyond the standalone Node server that already runs.

import fs from "node:fs";
import path from "node:path";
import { localDateKey, puzzleNumberForDate } from "./daily";
import { quotes } from "./quotes";
import { MODES, type MetricEvent, type Mode } from "./metrics-schema";
import { classifyReferrer, SOURCE_KINDS, type SourceKind } from "./referrers";

type Counters = Record<string, number>;

type PuzzleStats = {
  start: number;
  solve: number;
  hintsOnSolve: number; // total hints used across solves
  noHintSolves: number;
  timeSumSec: number; // over solves with a usable duration
  timeN: number;
};

type StoreData = {
  version: 1;
  days: Record<string, Counters>; // "YYYY-MM-DD" -> counters
  dailyPuzzles: Record<string, PuzzleStats>; // daily puzzle # -> stats
};

type State = {
  data: StoreData;
  file: string;
  dirty: boolean;
  timer: NodeJS.Timeout | null;
  writeErrorLogged: boolean;
};

const FLUSH_DELAY_MS = 5_000;
// Solves longer than this are almost always a tab left open overnight; they
// still count as solves but are left out of the average-time figures.
const MAX_TIMED_SOLVE_MS = 2 * 60 * 60 * 1000;

// Distinct referring sites tracked per day. Past this, new sites are lumped
// into OVERFLOW_REFERRER so forged requests can't grow the file without bound.
const MAX_REFERRERS_PER_DAY = 50;
const OVERFLOW_REFERRER = "(more sites)";
// How many referring sites the report lists.
const TOP_REFERRERS = 50;

export const HINT_BUCKETS = ["0", "1", "2", "3", "4", "5+"] as const;
export const TIME_BUCKETS = [
  "<1m",
  "1-2m",
  "2-5m",
  "5-10m",
  "10-20m",
  "20-60m",
  "60m+",
] as const;
export const STREAK_BUCKETS = ["1", "2-3", "4-7", "8-14", "15-30", "31+"] as const;

function hintBucket(h: number): string {
  return h >= 5 ? "5+" : String(h);
}

function timeBucket(ms: number): string {
  const m = ms / 60_000;
  if (m < 1) return "<1m";
  if (m < 2) return "1-2m";
  if (m < 5) return "2-5m";
  if (m < 10) return "5-10m";
  if (m < 20) return "10-20m";
  if (m < 60) return "20-60m";
  return "60m+";
}

function streakBucket(s: number): string {
  if (s <= 1) return "1";
  if (s <= 3) return "2-3";
  if (s <= 7) return "4-7";
  if (s <= 14) return "8-14";
  if (s <= 30) return "15-30";
  return "31+";
}

function emptyData(): StoreData {
  return { version: 1, days: {}, dailyPuzzles: {} };
}

function loadFromDisk(file: string): StoreData {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as StoreData;
    if (parsed && parsed.version === 1 && parsed.days && parsed.dailyPuzzles) {
      return parsed;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[metrics] could not read", file, err);
    }
  }
  return emptyData();
}

function flushSync(state: State): void {
  if (!state.dirty) return;
  try {
    fs.mkdirSync(path.dirname(state.file), { recursive: true });
    // Write-then-rename so a crash mid-write can't leave a truncated file.
    const tmp = `${state.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state.data));
    fs.renameSync(tmp, state.file);
    state.dirty = false;
  } catch (err) {
    if (!state.writeErrorLogged) {
      console.error("[metrics] could not write", state.file, err);
      state.writeErrorLogged = true;
    }
  }
}

// Kept on globalThis so every route bundle (and dev hot reloads) share one
// store instead of each holding its own copy.
const globalKey = Symbol.for("dailyCryptograms.metrics");
type GlobalWithMetrics = typeof globalThis & { [globalKey]?: State };

function getState(): State {
  const g = globalThis as GlobalWithMetrics;
  let state = g[globalKey];
  if (state) return state;
  const dir = process.env.METRICS_DIR || path.join(process.cwd(), "data");
  const file = path.join(dir, "metrics.json");
  state = {
    data: loadFromDisk(file),
    file,
    dirty: false,
    timer: null,
    writeErrorLogged: false,
  };
  g[globalKey] = state;
  const s = state;
  // `exit` handlers run synchronously on any process.exit — including the one
  // Next's standalone server performs on SIGTERM — so pending counts survive
  // a `docker compose down` / restart.
  process.on("exit", () => flushSync(s));
  return state;
}

function scheduleFlush(state: State): void {
  state.dirty = true;
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    flushSync(state);
  }, FLUSH_DELAY_MS);
  state.timer.unref?.();
}

function validPuzzle(mode: Mode, n: number, now: Date): boolean {
  if (mode === "daily") {
    // Players span time zones, so allow yesterday's through tomorrow's daily.
    // Anything else would only ever come from a forged request.
    const today = puzzleNumberForDate(now);
    return n >= 1 && n >= today - 1 && n <= today + 1;
  }
  return n >= 1 && n <= quotes.length;
}

/** Fold one validated event into the counters. Returns false if rejected. */
export function recordEvent(event: MetricEvent, now: Date = new Date()): boolean {
  if ("puzzle" in event && !validPuzzle(event.mode, event.puzzle, now)) {
    return false;
  }
  const state = getState();
  const dayKey = localDateKey(now);
  const day = (state.data.days[dayKey] ??= {});
  const inc = (key: string, by = 1) => {
    day[key] = (day[key] ?? 0) + by;
  };
  const puzzleStats = (n: number): PuzzleStats =>
    (state.data.dailyPuzzles[String(n)] ??= {
      start: 0,
      solve: 0,
      hintsOnSolve: 0,
      noHintSolves: 0,
      timeSumSec: 0,
      timeN: 0,
    });

  switch (event.type) {
    case "active":
      inc("active");
      if (event.isNew) inc("active.new");
      if (event.touch) inc("active.touch");
      inc(`landing.${event.mode}`);
      break;
    case "view":
      inc(`view.${event.mode}`);
      break;
    case "start":
      inc(`start.${event.mode}`);
      if (event.mode === "daily") puzzleStats(event.puzzle).start++;
      break;
    case "solve": {
      const m = event.mode;
      inc(`solve.${m}`);
      inc(`solve.${m}.hints.${hintBucket(event.hints)}`);
      const d = event.durationMs;
      const timed = d !== null && d <= MAX_TIMED_SOLVE_MS;
      if (d !== null) inc(`solve.${m}.time.${timeBucket(d)}`);
      if (timed) {
        inc(`solve.${m}.timeSumSec`, Math.round(d / 1000));
        inc(`solve.${m}.timeN`);
      }
      if (m === "daily") {
        const p = puzzleStats(event.puzzle);
        p.solve++;
        p.hintsOnSolve += event.hints;
        if (event.hints === 0) p.noHintSolves++;
        if (timed) {
          p.timeSumSec += Math.round(d / 1000);
          p.timeN++;
        }
      }
      break;
    }
    case "hint":
      inc(`hint.${event.mode}`);
      break;
    case "clear":
      inc(`clear.${event.mode}`);
      break;
    case "random":
      inc(`random.${event.mode}`);
      break;
    case "share":
      inc(`share.${event.method}`);
      break;
    case "streak":
      inc(`streak.${streakBucket(event.streak)}`);
      break;
    case "source": {
      if (event.shared) {
        inc("src.shared");
      } else if (event.host === null) {
        inc("src.direct");
      } else {
        const ref = classifyReferrer(event.host);
        if (!ref) return false; // the site itself, or not a valid host
        inc(`src.${ref.kind}`);
        // Key shape: ref.<kind>.<name>. Kinds never contain dots; names may.
        let key = `ref.${ref.kind}.${ref.name}`;
        if (!(key in day)) {
          const distinct = Object.keys(day).filter((k) => k.startsWith("ref.")).length;
          if (distinct >= MAX_REFERRERS_PER_DAY) key = `ref.other.${OVERFLOW_REFERRER}`;
        }
        inc(key);
      }
      break;
    }
  }
  scheduleFlush(state);
  return true;
}

// ---------------------------------------------------------------------------
// Reporting

type ByMode = Record<Mode, number>;

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (num: number, den: number) => (den > 0 ? round1((num / den) * 100) : null);

function topReferrers(c: Counters) {
  const rows: { site: string; kind: string; visits: number }[] = [];
  for (const [key, visits] of Object.entries(c)) {
    if (!key.startsWith("ref.")) continue;
    const rest = key.slice(4);
    const dot = rest.indexOf(".");
    if (dot < 0) continue;
    rows.push({ site: rest.slice(dot + 1), kind: rest.slice(0, dot), visits });
  }
  return rows
    .sort((a, b) => b.visits - a.visits || a.site.localeCompare(b.site))
    .slice(0, TOP_REFERRERS);
}

function summarizeCounters(c: Counters) {
  const get = (k: string) => c[k] ?? 0;
  const byMode = (prefix: string): ByMode =>
    Object.fromEntries(MODES.map((m) => [m, get(`${prefix}.${m}`)])) as ByMode;
  const perMode = <T>(fn: (m: Mode) => T) =>
    Object.fromEntries(MODES.map((m) => [m, fn(m)])) as Record<Mode, T>;
  const buckets = (prefix: string, keys: readonly string[]) =>
    Object.fromEntries(keys.map((k) => [k, get(`${prefix}.${k}`)]));

  const active = get("active");
  const newVisitors = get("active.new");
  const starts = byMode("start");
  const solves = byMode("solve");
  return {
    visitors: {
      active,
      new: newVisitors,
      returning: active - newVisitors,
      touchDevicePct: pct(get("active.touch"), active),
      landedOn: byMode("landing"),
    },
    pageViews: byMode("view"),
    puzzlesStarted: starts,
    puzzlesSolved: solves,
    completionRatePct: perMode((m) => pct(solves[m], starts[m])),
    hintsUsed: byMode("hint"),
    avgSolveSeconds: perMode((m) => {
      const n = get(`solve.${m}.timeN`);
      return n > 0 ? Math.round(get(`solve.${m}.timeSumSec`) / n) : null;
    }),
    solvesByHintsUsed: perMode((m) => buckets(`solve.${m}.hints`, HINT_BUCKETS)),
    solvesBySolveTime: perMode((m) => buckets(`solve.${m}.time`, TIME_BUCKETS)),
    dailyStreakAtSolve: buckets("streak", STREAK_BUCKETS),
    clears: byMode("clear"),
    randomPuzzleClicks: byMode("random"),
    shares: { native: get("share.native"), clipboard: get("share.clipboard") },
    // Counted once per browser tab session, so one person can add several
    // visits a day (unlike visitors.active).
    visitSources: Object.fromEntries(
      SOURCE_KINDS.map((k) => [k, get(`src.${k}`)])
    ) as Record<SourceKind, number>,
    topReferrers: topReferrers(c),
  };
}

/** Builds the report served by /api/stats for the most recent `days` days. */
export function buildReport(days: number, now: Date = new Date()) {
  const { data } = getState();
  const dayKeys: string[] = [];
  const cursor = new Date(now);
  for (let i = 0; i < days; i++) {
    dayKeys.push(localDateKey(cursor));
    cursor.setDate(cursor.getDate() - 1);
  }

  const total: Counters = {};
  for (const k of dayKeys) {
    for (const [key, v] of Object.entries(data.days[k] ?? {})) {
      total[key] = (total[key] ?? 0) + v;
    }
  }

  const todayN = puzzleNumberForDate(now);
  const dailyPuzzles = Object.entries(data.dailyPuzzles)
    .map(([n, p]) => ({ number: Number(n), ...p }))
    .filter((p) => p.number > todayN - days - 1)
    .sort((a, b) => b.number - a.number)
    .map((p) => ({
      puzzle: p.number,
      started: p.start,
      solved: p.solve,
      completionRatePct: pct(p.solve, p.start),
      avgHintsPerSolve: p.solve > 0 ? round1(p.hintsOnSolve / p.solve) : null,
      noHintSolves: p.noHintSolves,
      avgSolveSeconds: p.timeN > 0 ? Math.round(p.timeSumSec / p.timeN) : null,
    }));

  return {
    generatedAt: now.toISOString(),
    range: { days, from: dayKeys[dayKeys.length - 1], to: dayKeys[0] },
    // Note: "visitors.active" summed over a range counts a browser once per
    // day it visited, not once overall.
    totals: summarizeCounters(total),
    dailyPuzzles,
    byDay: dayKeys
      .filter((k) => data.days[k])
      .map((k) => ({ date: k, ...summarizeCounters(data.days[k]) })),
  };
}
