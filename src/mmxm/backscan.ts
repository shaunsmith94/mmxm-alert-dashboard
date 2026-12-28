import { analyzeTimeframe } from "./analyze";
import { TF_MINUTES } from "./candles";
import { findPostCisdIrlSweep } from "./cisd";
import { computeCurrentLeg } from "./equilibrium";
import { h1SweepInto4hFvg, MIN_STOP, scanMarket, type PairCandles } from "./engine";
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
    if (isFxWeekend(t)) continue;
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
    if (isFxWeekend(t)) break;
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

export interface GateStats {
  minutesEvaluated: number;
  h1Cisd: number;
  h4Poi: number;
  h1Eq: number;
  m15Aligned: number;
  m5Clear: number;
  m1Cisd: number;
  stackReady: number;
  hasGap: number;
  hasIrlSweep: number;
  hasEqPullback: number;
  stopOk: number;
  rrRejected: number;
  validSetups: number;
}

export interface PostAlertOutcome {
  status: "tp2_hit" | "tp1_hit" | "sl_hit" | "open_after_fill" | "unfilled";
  filled: boolean;
  fillTime: number | null;
  fillPrice: number | null;
  tp1Time: number | null;
  tp2Time: number | null;
  slTime: number | null;
  barsChecked: number;
}

export function evaluatePostAlertOutcome(plan: TradePlan, postCandles: Candle[]): PostAlertOutcome {
  const buy = plan.direction === "buy";
  let filled = false;
  let fillTime: number | null = null;
  let fillPrice: number | null = null;
  let tp1Time: number | null = null;
  let tp2Time: number | null = null;
  let slTime: number | null = null;

  for (const c of postCandles) {
    if (!filled) {
      // If price already hits SL before ever filling, treat as invalidated/unfilled.
      const slPre = buy ? c.low <= plan.stop : c.high >= plan.stop;
      const touchedZone = c.low <= plan.entryHigh && c.high >= plan.entryLow;
      if (touchedZone) {
        filled = true;
        fillTime = c.time;
        fillPrice = plan.entry;
      } else if (slPre) {
        break;
      } else {
        continue;
      }
    }
    const slHit = buy ? c.low <= plan.stop : c.high >= plan.stop;
    const tp1Hit = buy ? c.high >= plan.partial : c.low <= plan.partial;
    const tp2Hit = buy ? c.high >= plan.dol : c.low <= plan.dol;
    if (slHit) {
      slTime = c.time;
      break;
    }
    if (tp1Hit && tp1Time === null) tp1Time = c.time;
    if (tp2Hit) {
      tp2Time = c.time;
      break;
    }
  }

  const status: PostAlertOutcome["status"] = !filled
    ? "unfilled"
    : tp2Time !== null
      ? "tp2_hit"
      : slTime !== null
        ? "sl_hit"
        : tp1Time !== null
          ? "tp1_hit"
          : "open_after_fill";

  return { status, filled, fillTime, fillPrice, tp1Time, tp2Time, slTime, barsChecked: postCandles.length };
}

export interface WindowBackscanResult {
  found: HistoricalSetup | null;
  scannedFrom: number | null;
  scannedTo: number | null;
  minutesScanned: number;
  nextTo: number | null;
  gateStats: Record<Pair, GateStats>;
  elapsedMs: number;
  rejectedSamples: Array<{ atSec: number; pair: Pair; direction: string; grade: string; rr: number; entry: number; stop: number; partial: number; reason: string | null }>;
}

function emptyGateStats(): GateStats {
  return {
    minutesEvaluated: 0,
    h1Cisd: 0,
    h4Poi: 0,
    h1Eq: 0,
    m15Aligned: 0,
    m5Clear: 0,
    m1Cisd: 0,
    stackReady: 0,
    hasGap: 0,
    hasIrlSweep: 0,
    hasEqPullback: 0,
    stopOk: 0,
    rrRejected: 0,
    validSetups: 0,
  };
}

/**
 * Walk backwards across both EUR/USD & GBP/USD in a loaded OANDA window and return the most recent
 * setup passing ALL strict rules (default grades A / A+ / A++), plus compact per-pair gate stats.
 */
export function backscanWindow(
  books: PairCandles[],
  options: { grades?: Grade[]; deadlineMs?: number } = {},
): WindowBackscanResult {
  const started = Date.now();
  const grades: Grade[] = options.grades?.length ? options.grades : ["A", "A+", "A++"];
  const gateStats: Record<Pair, GateStats> = {
    "EUR/USD": emptyGateStats(),
    "GBP/USD": emptyGateStats(),
  };

  // Build unified descending timeline of 1m timestamps where both pairs have >= MIN_LOOKBACK_1M bars.
  const eu = books.find((b) => b.pair === "EUR/USD");
  const gu = books.find((b) => b.pair === "GBP/USD");
  const primary = eu?.candles["1m"] ?? gu?.candles["1m"] ?? [];
  const minIndex = Math.min(MIN_LOOKBACK_1M, Math.max(0, primary.length - 1));
  if (primary.length <= minIndex) {
    return {
      found: null,
      scannedFrom: null,
      scannedTo: null,
      minutesScanned: 0,
      nextTo: primary[0]?.time ? primary[0].time - 60 : null,
      gateStats,
      elapsedMs: Date.now() - started,
      rejectedSamples: [],
    };
  }

  // Memoized HTF (1H CISD + 4H FVG POI) check per pair keyed by closed 1H bar count.
  const htfMemo: Record<Pair, Map<number, { h1Cisd: boolean; h4Poi: boolean }>> = {
    "EUR/USD": new Map(),
    "GBP/USD": new Map(),
  };
  const htfCheck = (book: PairCandles, t: number) => {
    const h1All = book.candles["1H"];
    const h4All = book.candles["4H"];
    const end1h = closedCount(h1All, "1H", t + 60);
    const memo = htfMemo[book.pair];
    const hit = memo.get(end1h);
    if (hit) return hit;
    const h1Slice = h1All.slice(Math.max(0, end1h - WINDOW_BARS["1H"]), end1h);
    const st1 = analyzeTimeframe(h1Slice, book.pair, "1H", null, null);
    const h1Cisd = Boolean(st1.cisd) && !st1.chop;
    let h4Poi = false;
    if (h1Cisd && st1.cisd) {
      const end4h = closedCount(h4All, "4H", t + 60);
      const h4Slice = h4All.slice(Math.max(0, end4h - WINDOW_BARS["4H"]), end4h);
      const st4 = analyzeTimeframe(h4Slice, book.pair, "4H", null, null);
      h4Poi = Boolean(h1SweepInto4hFvg(st4, h1Slice[st1.cisd.sweepIndex], st1.cisd.direction));
    }
    const val = { h1Cisd, h4Poi };
    memo.set(end1h, val);
    return val;
  };

  let scannedFrom: number | null = null;
  let scannedTo: number | null = null;
  let minutesScanned = 0;
  let found: HistoricalSetup | null = null;
  const rejectedSamples: WindowBackscanResult["rejectedSamples"] = [];
  const rejectedSeen = new Set<string>();

  for (let i = primary.length - 1; i >= minIndex; i--) {
    const t = primary[i].time;
    if (scannedTo === null) scannedTo = t;
    scannedFrom = t;
    minutesScanned++;
    if (isFxWeekend(t)) continue;
    if (minutesScanned % 40 === 0 && options.deadlineMs && Date.now() > options.deadlineMs) break;

    let anyHtf = false;
    for (const book of books) {
      const g = gateStats[book.pair];
      g.minutesEvaluated++;
      const h = htfCheck(book, t);
      if (h.h1Cisd) g.h1Cisd++;
      if (h.h4Poi) g.h4Poi++;
      // 4H FVG POI is optional confluence, so keep scanning whenever a 1H model is active.
      if (h.h1Cisd) anyHtf = true;
    }
    if (!anyHtf) continue;

    const { pairs } = scanMarket(sliceBooksAt(books, t), t);
    for (const scan of pairs) {
      const g = gateStats[scan.pair];
      const h1 = scan.timeframes["1H"];
      const m15 = scan.timeframes["15m"];
      const m1 = scan.timeframes["1m"];
      const draw = h1.cisd?.direction ?? null;
      if (draw && h1.equilibrium) {
        const eqOk = draw === "buy" ? scan.price <= h1.equilibrium.eq : scan.price >= h1.equilibrium.eq;
        if (eqOk) g.h1Eq++;
      }
      if (draw && (m15.cisd?.direction === draw || m15.turtleSoup?.direction === draw)) g.m15Aligned++;
      if (scan.roadblock !== "blocked") g.m5Clear++;
      const h1EqOk = Boolean(draw && h1.equilibrium && (draw === "buy" ? scan.price <= h1.equilibrium.eq : scan.price >= h1.equilibrium.eq));
      const clean15Soup = Boolean(draw && m15.turtleSoup && m15.turtleSoup.direction === draw);
      const m15Ok = Boolean(draw && (m15.cisd?.direction === draw || clean15Soup) && (m15.alignment === draw || clean15Soup));
      const m1Cands = draw
        ? [m1.cisd, m1.earlySmtCisd, m1.structuralCisd].filter((c): c is NonNullable<typeof c> => Boolean(c && c.direction === draw))
        : [];
      if (m1Cands.length > 0) g.m1Cisd++;
      if (draw && !scan.stayOut && h1EqOk && m15Ok && scan.roadblock !== "blocked" && m1Cands.length > 0) {
        g.stackReady++;
        const m1Bars = sliceBooksAt(books, t).find((b) => b.pair === scan.pair)?.candles["1m"] ?? [];
        let gotGap = false, gotIrl = false, gotPb = false, gotStop = false;
        for (const c of m1Cands) {
          if (c.confirmIndex <= c.sweepIndex) continue;
          const wanted = draw === "buy" ? "bullish" : "bearish";
          const maxIdx = c.confirmIndex + 3;
          const gap = m1.fvgs.find((f) => f.direction === wanted && (f.inverted ? f.invertedIndex !== null && f.invertedIndex >= c.sweepIndex && f.invertedIndex <= maxIdx : f.startIndex >= c.sweepIndex && f.startIndex <= maxIdx));
          if (!gap) continue;
          gotGap = true;
          const leg = m1Bars.slice(c.sweepIndex, c.confirmIndex + 1);
          if (!leg.length) continue;
          const buy = draw === "buy";
          const sweepExtreme = buy ? Math.min(c.protectedSwing, ...leg.map((x) => x.low)) : Math.max(c.protectedSwing, ...leg.map((x) => x.high));
          const irl = findPostCisdIrlSweep(m1Bars, m1.swings, draw, c.sweepIndex, c.confirmIndex, sweepExtreme);
          if (!irl) continue;
          gotIrl = true;
          const curLeg = computeCurrentLeg(m1Bars, draw, c.sweepIndex, c.confirmIndex, irl.index);
          if (!curLeg || curLeg.pullbackTime === null) continue;
          gotPb = true;
          const entry = (gap.bottom + gap.top) / 2;
          const stop = buy ? sweepExtreme - Math.abs(entry) * 0.00008 : sweepExtreme + Math.abs(entry) * 0.00008;
          if (Math.abs(entry - stop) >= MIN_STOP[scan.pair] && (buy ? stop < gap.bottom : stop > gap.top)) gotStop = true;
        }
        if (gotGap) g.hasGap++;
        if (gotIrl) g.hasIrlSweep++;
        if (gotPb) g.hasEqPullback++;
        if (gotStop) g.stopOk++;
      }
      if (scan.rejected) {
        g.rrRejected++;
        const key = scan.rejected.id;
        if (!rejectedSeen.has(key) && rejectedSamples.length < 12) {
          rejectedSeen.add(key);
          rejectedSamples.push({
            atSec: t,
            pair: scan.pair,
            direction: scan.rejected.direction,
            grade: scan.rejected.grade,
            rr: scan.rejected.rr,
            entry: scan.rejected.entry,
            stop: scan.rejected.stop,
            partial: scan.rejected.partial,
            reason: scan.rejected.rejectedReason,
          });
        }
      }
      if (scan.setup && scan.setup.rrOk && grades.includes(scan.setup.grade)) {
        g.validSetups++;
        if (!found) {
          // Refine backwards to the first bar of this setup's contiguous trigger run.
          let firstPlan = scan.setup;
          let firstIdx = i;
          for (let j = i - 1; j >= minIndex; j--) {
            const tj = primary[j].time;
            if (isFxWeekend(tj)) break;
            const prev = scanMarket(sliceBooksAt(books, tj), tj, scan.pair).pairs[0]?.setup;
            if (
              prev &&
              prev.rrOk &&
              grades.includes(prev.grade) &&
              prev.direction === scan.setup.direction &&
              prev.triggerTime === scan.setup.triggerTime
            ) {
              firstPlan = prev;
              firstIdx = j;
            } else break;
          }
          const atSec = primary[firstIdx].time;
          const targetBook = books.find((b) => b.pair === scan.pair)!;
          const m1All = targetBook.candles["1m"];
          const upTo = closedCount(m1All, "1m", atSec + 60);
          const snapshot = buildAlertSnapshot(firstPlan, m1All.slice(Math.max(0, upTo - 1000), upTo), atSec);
          found = { plan: firstPlan, snapshot, atSec };
        }
      }
    }
    if (found) break;
  }

  // Next pagination cursor overlaps by 360 minutes so we never miss a setup across window boundaries.
  const nextTo = scannedFrom !== null ? scannedFrom + 360 * 60 : null;
  return {
    found,
    scannedFrom,
    scannedTo,
    minutesScanned,
    nextTo,
    gateStats,
    elapsedMs: Date.now() - started,
    rejectedSamples,
  };
}

// Shared active-setup / same-DOL dedup guard (also used by the live scanner) for replay-style backtests.
export { findBlockingActiveSetup, isSetupUnresolved, sameDolLevel, DOL_SAME_TOLERANCE } from "./dedup";
export type { PriorAlert, ActiveSetupCheck } from "./dedup";
