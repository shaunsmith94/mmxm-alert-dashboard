import { analyzeTimeframe } from "./analyze";
import { TF_MINUTES } from "./candles";
import { scanMarket, type PairCandles } from "./engine";
import { isFxWeekend } from "./sessions";
import { buildAlertSnapshot } from "./snapshot";
import type { AlertSnapshot, Candle, Grade, Pair, Timeframe, TradePlan } from "./types";
import { TIMEFRAMES } from "./types";

/** Trailing windows the live scanner feeds the engine (see server/feeds.ts). */
export const WINDOW_BARS: Record<Timeframe, number> = {
  "1m": 2000,
  "5m": 1500,
  "15m": 800,
  "1H": 800,
  "4H": 800,
};

/** Minimum 1m bars of history before a candidate timestamp (the engine needs swing context). */
export const MIN_LOOKBACK_1M = 300;

const GRADE_RANK: Record<Grade, number> = { A: 1, "A+": 2, "A++": 3 };

export interface BackscanOptions {
  /** Only scan candidate timestamps <= this (unix sec). Used to continue after loading older candles. */
  beforeSec?: number;
  /** Absolute Date.now() deadline; the scan stops cleanly and reports timedOut. */
  deadlineMs?: number;
  /** Skip hours with no 1H sweep + CISD (exactly the engine's stay-out rule). Default true. */
  prefilter?: boolean;
}

export interface HistoricalSetup {
  plan: TradePlan;
  snapshot: AlertSnapshot | null;
  /** Close of the 1m candle (open time) the setup was first valid on — the moment it would have alerted. */
  atSec: number;
}

export interface BackscanResult {
  found: HistoricalSetup | null;
  /** 1m candidate timestamps actually evaluated by the engine. */
  stepsScanned: number;
  /** 1m candles examined (including ones skipped by the 1H stay-out prefilter). */
  candlesScanned: number;
  /** Oldest / newest candidate timestamp covered by this call (unix sec). */
  earliestSec: number | null;
  latestSec: number | null;
  /** True when the scan ran out of 1m history (more candles must be loaded to go further back). */
  exhausted: boolean;
  timedOut: boolean;
  /** Best grades seen on valid (RR >= 1:2) setups / on RR-rejected plans. */
  bestValidGrade: Grade | null;
  bestRejectedGrade: Grade | null;
  elapsedMs: number;
}

/** Count of candles whose period has fully closed by `closeSec` (binary search over time + tf). */
function closedCount(candles: Candle[], tf: Timeframe, closeSec: number): number {
  const span = TF_MINUTES[tf] * 60;
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].time + span <= closeSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The books exactly as the live scanner would have seen them right after the 1m candle opening at
 * `t` closed: no candle (on any timeframe) that was still forming is included, so no lookahead.
 */
export function sliceBooksAt(books: PairCandles[], t: number): PairCandles[] {
  const closeSec = t + 60;
  return books.map((book) => {
    const candles = {} as Record<Timeframe, Candle[]>;
    for (const tf of TIMEFRAMES) {
      const all = book.candles[tf];
      const end = closedCount(all, tf, closeSec);
      candles[tf] = all.slice(Math.max(0, end - WINDOW_BARS[tf]), end);
    }
    return { ...book, candles };
  });
}

function isValid(plan: TradePlan | null | undefined, grades: Grade[]): plan is TradePlan {
  return Boolean(plan && plan.rrOk && grades.includes(plan.grade));
}

function better(a: Grade | null, b: Grade): Grade {
  return a && GRADE_RANK[a] >= GRADE_RANK[b] ? a : b;
}

/**
 * Walk backwards through real 1m candles of `targetPair` and return the most recent moment the
 * engine produced a valid (rrOk) setup with one of `grades`. Each step re-runs the live engine on
 * candles sliced to that moment. The returned `atSec` is the first 1m bar of the contiguous run
 * (same direction + trigger candle), i.e. when the alert would really have fired.
 */
export function findLatestHistoricalSetup(
  books: PairCandles[],
  targetPair: Pair,
  grades: Grade[],
  options: BackscanOptions = {},
): BackscanResult {
  const started = Date.now();
  const target = books.find((b) => b.pair === targetPair);
  const result: BackscanResult = {
    found: null,
    stepsScanned: 0,
    candlesScanned: 0,
    earliestSec: null,
    latestSec: null,
    exhausted: false,
    timedOut: false,
    bestValidGrade: null,
    bestRejectedGrade: null,
    elapsedMs: 0,
  };
  if (!target || target.candles["1m"].length === 0) {
    result.exhausted = true;
    return result;
  }
  const scanBooks = books.filter((b) => b.pair === "EUR/USD" || b.pair === "GBP/USD" || b.pair === targetPair);
  const m1 = target.candles["1m"];
  const minIndex = Math.min(MIN_LOOKBACK_1M, Math.max(0, m1.length - 1));
  const upper = options.beforeSec ?? Infinity;
  const prefilter = options.prefilter !== false;

  // Memoised 1H stay-out check keyed by the number of closed 1H candles.
  const h1All = target.candles["1H"];
  const h1Memo = new Map<number, boolean>();
  const h1Eligible = (t: number): boolean => {
    if (!prefilter) return true;
    const end = closedCount(h1All, "1H", t + 60);
    const hit = h1Memo.get(end);
    if (hit !== undefined) return hit;
    const slice = h1All.slice(Math.max(0, end - WINDOW_BARS["1H"]), end);
    const st = analyzeTimeframe(slice, targetPair, "1H", null, null);
    const ok = Boolean(st.cisd) && !st.chop;
    h1Memo.set(end, ok);
    return ok;
  };

  const evaluate = (t: number): TradePlan | null => {
    const { pairs } = scanMarket(sliceBooksAt(scanBooks, t), t, targetPair);
    const scan = pairs[0];
    if (scan?.rejected) result.bestRejectedGrade = better(result.bestRejectedGrade, scan.rejected.grade);
    if (scan?.setup) result.bestValidGrade = better(result.bestValidGrade, scan.setup.grade);
    return scan?.setup ?? null;
  };

  let hitIndex = -1;
  let hitPlan: TradePlan | null = null;
  let i = m1.length - 1;
  for (; i >= minIndex; i--) {
    const t = m1[i].time;
    if (t > upper) continue;
    if (result.latestSec === null) result.latestSec = t;
    result.earliestSec = t;
    result.candlesScanned++;
    if (isFxWeekend(t) && targetPair !== "BTC/USD") continue;
    if (!h1Eligible(t)) continue;
    if (result.stepsScanned % 20 === 0 && options.deadlineMs && Date.now() > options.deadlineMs) {
      result.timedOut = true;
      break;
    }
    result.stepsScanned++;
    const plan = evaluate(t);
    if (isValid(plan, grades)) {
      hitIndex = i;
      hitPlan = plan;
      break;
    }
  }
  if (hitPlan === null) {
    result.exhausted = !result.timedOut && i < minIndex;
    result.elapsedMs = Date.now() - started;
    return result;
  }

  // Refine: walk back while the same setup (direction + trigger candle) was already valid.
  let firstIndex = hitIndex;
  let firstPlan: TradePlan = hitPlan;
  for (let j = hitIndex - 1; j >= minIndex; j--) {
    const t = m1[j].time;
    if (isFxWeekend(t) && targetPair !== "BTC/USD") break;
    result.stepsScanned++;
    const plan = evaluate(t);
    if (
      isValid(plan, grades) &&
      plan.direction === hitPlan.direction &&
      plan.triggerTime === hitPlan.triggerTime
    ) {
      firstIndex = j;
      firstPlan = plan;
    } else break;
  }

  const atSec = m1[firstIndex].time;
  const upTo = closedCount(m1, "1m", atSec + 60);
  const snapshot = buildAlertSnapshot(firstPlan, m1.slice(Math.max(0, upTo - 1000), upTo), atSec);
  result.found = { plan: firstPlan, snapshot, atSec };
  result.elapsedMs = Date.now() - started;
  return result;
}
