import { analyzeTimeframe, htfDrawFrom1h, originDol } from "./analyze";
import { detectStandardCisd } from "./cisd";
import { formatPrice } from "./candles";
import { executionAnchorClose, findIrlSweepAfterAnchor, findPostCisdIrlSweep } from "./cisd";
import { computeCurrentLeg, inDiscount, inPremium } from "./equilibrium";
import { priceInGap } from "./fvg";
import { detectSmt } from "./smt";
import { sessionAt } from "./sessions";
import { lastSwing } from "./swings";
import { buildTrigger } from "./snapshot";
import type {
  Alignment,
  Candle,
  CisdEvent,
  CisdMode,
  DataSource,
  Direction,
  FairValueGap,
  Grade,
  Pair,
  HeadsUp,
  PairScan,
  Roadblock,
  SmtEvent,
  Timeframe,
  TimeframeState,
  TradePlan,
} from "./types";
import { TIMEFRAMES } from "./types";

export interface PairCandles {
  pair: Pair;
  source: DataSource;
  sourceLabel: string;
  marketOpen: boolean;
  candles: Record<Timeframe, Candle[]>;
}

function gradeSetup(opts: {
  entryIsIfvg: boolean;
  smt: SmtEvent | null;
  direction: Direction;
  alignedCount: number;
}): Grade {
  const smtOk = Boolean(opts.smt && opts.smt.direction === opts.direction);
  if (opts.entryIsIfvg && (smtOk || opts.alignedCount >= 4)) return "A++";
  if (opts.entryIsIfvg || smtOk) return "A+";
  return "A";
}

/** Minimum protected-stop distance (price units) so a sliver stop can never inflate the RR. */
export const MIN_STOP: Record<Pair, number> = {
  "EUR/USD": 0.0004,
  "GBP/USD": 0.0004,
};

/**
 * 4H FVG POI check:
 * The 1H ERL sweep candle must actually trade into (overlap) an active 4H FVG aligned with the
 * reversal direction, formed before the sweep, without its candle body closing completely beyond
 * and invalidating that 4H FVG.
 */
export function h1SweepInto4hFvg(
  h4: TimeframeState,
  h1SweepCandle: Candle | undefined,
  direction: Direction,
): FairValueGap | null {
  if (!h1SweepCandle) return null;
  const wanted = direction === "buy" ? "bullish" : "bearish";
  for (let i = h4.fvgs.length - 1; i >= 0; i--) {
    const g = h4.fvgs[i];
    if (g.direction !== wanted) continue;
    if (g.startTime >= h1SweepCandle.time) continue;
    const overlaps = h1SweepCandle.low <= g.top && h1SweepCandle.high >= g.bottom;
    if (!overlaps) continue;
    const bodyInvalidated =
      direction === "buy" ? h1SweepCandle.close < g.bottom : h1SweepCandle.close > g.top;
    if (bodyInvalidated) continue;
    return g;
  }
  return null;
}

/**
 * Entry FVG/iFVG: only a gap created by (or inverted by) the displacement directly associated with
 * the 1m sweep/CISD — never an unrelated gap forming many minutes later.
 */
function pickEntryGap(
  state: TimeframeState,
  direction: Direction,
  sweepIndex: number,
  confirmIndex: number,
): FairValueGap | null {
  const wanted = direction === "buy" ? "bullish" : "bearish";
  const price = state.lastPrice;
  const maxIdx = confirmIndex + 3;
  const matches = state.fvgs.filter((g) => {
    if (g.direction !== wanted) return false;
    if (g.inverted) {
      return g.invertedIndex !== null && g.invertedIndex >= sweepIndex && g.invertedIndex <= maxIdx;
    }
    return g.startIndex >= sweepIndex && g.startIndex <= maxIdx;
  });
  if (!matches.length) return null;
  const containing = matches.filter((g) => priceInGap(price, g));
  const pool = containing.length ? containing : matches;
  // Prefer iFVG first; then newest gap from the displacement leg; then nearest to price.
  pool.sort((a, b) => {
    if (a.inverted !== b.inverted) return a.inverted ? -1 : 1;
    if (a.endIndex !== b.endIndex) return b.endIndex - a.endIndex;
    const da = Math.abs((a.top + a.bottom) / 2 - price);
    const db = Math.abs((b.top + b.bottom) / 2 - price);
    return da - db;
  });
  return pool[0];
}

function nearestInternalTarget(
  state: TimeframeState,
  direction: Direction,
  entryEdge: number,
  afterTime = 0,
): number | null {
  const swings = state.swings.filter(
    (s) => (s.range === "IRL" || s.range === "ERL") && s.time >= afterTime,
  );
  if (direction === "buy") {
    const highs = swings
      .filter((s) => s.kind === "high" && s.price > entryEdge)
      .sort((a, b) => a.price - b.price);
    return highs[0]?.price ?? null;
  }
  const lows = swings
    .filter((s) => s.kind === "low" && s.price < entryEdge)
    .sort((a, b) => b.price - a.price);
  return lows[0]?.price ?? null;
}

function rrRatio(direction: Direction, entry: number, stop: number, target: number): number {
  const risk = Math.abs(entry - stop);
  if (risk <= 0) return 0;
  const reward = direction === "buy" ? target - entry : entry - target;
  return reward / risk;
}

function candidateCisds(
  state: TimeframeState,
  pair: Pair,
  smt: SmtEvent | null,
): Array<{ cisd: CisdEvent; mode: CisdMode }> {
  const out: Array<{ cisd: CisdEvent; mode: CisdMode }> = [];
  const push = (cisd: CisdEvent | null, mode: CisdMode) => {
    if (cisd) out.push({ cisd, mode });
  };
  if (smt && pair === smt.laggingPair) {
    push(state.earlySmtCisd, "early_smt");
    push(state.structuralCisd, "structural");
    push(state.cisd, "standard");
  } else {
    push(state.cisd, "standard");
    push(state.earlySmtCisd, "early_smt");
    push(state.structuralCisd, "structural");
  }
  return out;
}

/**
 * 1H 50% EQ rebalance (pullback-tap):
 * A 1H model counts as rebalanced when any 1H or 15m candle at/after the 1H CISD confirmation
 * tapped 1H 50% EQ (BUY: low <= EQ, SELL: high >= EQ), OR live price is currently inside 1H EQ.
 * The model is void if price has already reached/swept the 1H DOL after that confirmation.
 */

/** True when price has already reached/swept the 1H DOL after the 1H CISD confirmation. */
export function reached1hDol(
  state1h: TimeframeState,
  direction: Direction,
  h1Candles: Candle[],
  m15Candles: Candle[],
  m1Candles: Candle[] = [],
): boolean {
  if (!state1h.cisd) return false;
  const dol = originDol(state1h, direction);
  if (dol === null) return false;
  const confirmTime = state1h.cisd.confirmTime;
  const buy = direction === "buy";
  const reached = (c: Candle) => c.time > confirmTime && (buy ? c.high >= dol : c.low <= dol);
  return h1Candles.some(reached) || m15Candles.some(reached) || m1Candles.some(reached);
}

export function rebalancedTo1hEq(
  state1h: TimeframeState,
  livePrice: number,
  direction: Direction,
  h1Candles: Candle[],
  m15Candles: Candle[],
  m1Candles: Candle[] = [],
): boolean {
  const eq = state1h.equilibrium;
  if (!eq || !state1h.cisd) return false;
  const confirmTime = state1h.cisd.confirmTime;
  const buy = direction === "buy";
  const tapped = (c: Candle) => (buy ? c.low <= eq.eq : c.high >= eq.eq);
  const after = (c: Candle) => c.time >= confirmTime;
  const tap =
    h1Candles.some((c) => after(c) && tapped(c)) ||
    m15Candles.some((c) => after(c) && tapped(c)) ||
    (buy ? inDiscount(livePrice, eq) : inPremium(livePrice, eq));
  if (!tap) return false;

  const dol = originDol(state1h, direction);
  if (dol !== null) {
    const reached = (c: Candle) => c.time > confirmTime && (buy ? c.high >= dol : c.low <= dol);
    if (h1Candles.some(reached) || m15Candles.some(reached) || m1Candles.some(reached)) return false;
  }
  return true;
}

function fiveMinuteRoadblock(
  state5: TimeframeState,
  direction: Direction,
  clean15Soup: boolean,
): { roadblock: Roadblock; reason: string } {
  const counter: Direction = direction === "buy" ? "sell" : "buy";
  const structuredCounter =
    state5.cisd?.direction === counter ||
    (state5.alignment === counter && !state5.chop);
  if (structuredCounter) {
    return {
      roadblock: "blocked",
      reason: "5m counter-model active — 1m entries blocked until 5m realigns",
    };
  }
  if (state5.cisd?.direction === direction || state5.alignment === direction) {
    return { roadblock: "clear", reason: "5m aligned with HTF draw" };
  }
  if (clean15Soup && !state5.cisd) {
    return { roadblock: "clear", reason: "Clean 15m Turtle Soup and no 5m counter-structure" };
  }
  return { roadblock: "none", reason: "No structured 5m counter-model" };
}


function anchorEvents(
  m15: TimeframeState,
  m5: TimeframeState,
  data: PairCandles,
  draw: Direction,
): Array<{ confirmTime: number; timeframeMinutes: number }> {
  const out: Array<{ confirmTime: number; timeframeMinutes: number }> = [];
  const push = (cisd: CisdEvent | null | undefined, minutes: number) => {
    if (cisd && cisd.direction === draw) out.push({ confirmTime: cisd.confirmTime, timeframeMinutes: minutes });
  };
  push(m15.cisd, 15);
  push(m15.earlySmtCisd, 15);
  push(m15.structuralCisd, 15);
  if (m15.turtleSoup && m15.turtleSoup.direction === draw) {
    const c = data.candles["15m"][m15.turtleSoup.sweepIndex];
    if (c) out.push({ confirmTime: c.time, timeframeMinutes: 15 });
  }
  push(m5.cisd, 5);
  push(m5.earlySmtCisd, 5);
  push(m5.structuralCisd, 5);
  return out;
}

export interface EntryRange {
  /** Exact worst price that still keeps >= 1:2 RR to DOL against the protected stop: (dol + 2*stop) / 3. */
  limit1to2: number;
  acceptableEntryLow: number;
  acceptableEntryHigh: number;
  /** Price beyond which the entry no longer qualifies (top of range for BUY, bottom for SELL). */
  doNotChasePrice: number;
  /** Fixed 1:2 target measured from the ideal entry midpoint. */
  target2R: number;
}

/**
 * Acceptable entry range that still keeps at least 1:2 RR to the DOL runner.
 * BUY:  entryLow – max(entryHigh, min(limit1to2, partial))  (never chase above that, never below SL)
 * SELL: min(entryLow, max(limit1to2, partial)) – entryHigh  (never chase below that, never above SL)
 */
export function computeEntryRange(plan: Pick<TradePlan, "direction" | "entryLow" | "entryHigh" | "entry" | "stop" | "partial" | "dol">): EntryRange {
  const buy = plan.direction === "buy";
  const limit1to2 = (plan.dol + 2 * plan.stop) / 3;
  const target2R = buy ? plan.entry + 2 * (plan.entry - plan.stop) : plan.entry - 2 * (plan.stop - plan.entry);
  if (buy) {
    const maxChase = Math.max(plan.entryHigh, Math.min(limit1to2, plan.partial));
    return { limit1to2, acceptableEntryLow: plan.entryLow, acceptableEntryHigh: maxChase, doNotChasePrice: maxChase, target2R };
  }
  const minChase = Math.min(plan.entryLow, Math.max(limit1to2, plan.partial));
  return { limit1to2, acceptableEntryLow: minChase, acceptableEntryHigh: plan.entryHigh, doNotChasePrice: minChase, target2R };
}

function buildPlan(args: {
  pair: Pair;
  direction: Direction;
  alignedCount: number;
  cisdMode: CisdMode;
  session: ReturnType<typeof sessionAt>;
  m1: TimeframeState;
  m15: TimeframeState;
  h1: TimeframeState;
  triggerTime: number;
  notes: string[];
  cisd: CisdEvent;
  m1Candles: Candle[];
  h1Candles: Candle[];
  m15Note: string | null;
  smt: SmtEvent | null;
  h1EqTapped?: boolean;
  h4Poi?: boolean;
  anchorCloseSec: number | null;
  m5Candles: Candle[];
  m5Swings: TimeframeState["swings"];
}): TradePlan | null {
  const sweepIndex = args.cisd.sweepIndex;
  const cisd = args.cisd;
  // Never allow same-bar sweep + CISD.
  if (cisd.confirmIndex <= sweepIndex) return null;

  let gap = pickEntryGap(args.m1, args.direction, sweepIndex, cisd.confirmIndex);

  const eq = args.h1.equilibrium;
  const livePrice = args.m1.lastPrice;
  if (!eq) return null;
  // 1H EQ is satisfied by a post-1H-CISD pullback tap (checked in scanPair before buildPlan).
  // Do not require live price or the entry midpoint to still sit inside 1H EQ after displacement.

  const buy = args.direction === "buy";

  const protectedSwing =
    cisd.protectedSwing ??
    (buy
      ? lastSwing(args.m1.swings, "low")?.price ?? args.m1.lastPrice
      : lastSwing(args.m1.swings, "high")?.price ?? args.m1.lastPrice);

  // Protected SL: beyond the real wick extreme of the sweep/manipulation leg (sweep candle ->
  // CISD candle) and the protected swing, never inside the entry zone.
  const leg1m = args.m1Candles.slice(sweepIndex, cisd.confirmIndex + 1);
  if (!leg1m.length) return null;
  const sweepExtreme = buy
    ? Math.min(protectedSwing, ...leg1m.map((c) => c.low))
    : Math.max(protectedSwing, ...leg1m.map((c) => c.high));

  // Chronological sequence:
  // 1) 15m/5m CISD (or 15m Turtle Soup) confirms first
  // 2) After that anchor, price sweeps internal liquidity on 5m or 1m.
  //    The 1m sweep that starts the 1m entry model counts when it is after the anchor.
  // 3) After the 1m CISD displacement, price rebalances to the current-leg 50% EQ.
  if (args.anchorCloseSec === null) return null;
  let irlSweep = findIrlSweepAfterAnchor(
    args.m1Candles,
    args.m1.swings,
    args.m5Candles,
    args.m5Swings,
    args.direction,
    args.anchorCloseSec,
    sweepIndex,
    cisd.confirmIndex,
  );
  if (!irlSweep) {
    // Keep a post-1m-CISD internal sweep only when it itself happened after the HTF anchor.
    const later = findPostCisdIrlSweep(
      args.m1Candles,
      args.m1.swings,
      args.direction,
      sweepIndex,
      cisd.confirmIndex,
      sweepExtreme,
    );
    if (later && later.time >= args.anchorCloseSec) irlSweep = later;
  }
  if (!irlSweep) return null;

  // Displacement after a post-CISD IRL sweep can leave a small 1m FVG that the
  // default minimum gap filters out. EUR/USD 07:01 bearish gap 1.06906-1.06910 is that entry.
  if (irlSweep.index > cisd.confirmIndex) {
    const wanted = args.direction === "buy" ? "bullish" : "bearish";
    const candles = args.m1Candles;
    let best: FairValueGap | null = null;
    for (let i = Math.max(2, irlSweep.index); i < candles.length; i++) {
      const c1 = candles[i - 2];
      const c3 = candles[i];
      if (wanted === "bearish" && c1.low > c3.high) {
        best = {
          id: "bear-irl-" + candles[i - 1].time,
          direction: "bearish",
          top: c1.low,
          bottom: c3.high,
          startIndex: i - 2,
          endIndex: i,
          startTime: candles[i - 1].time,
          inverted: false,
          invertedIndex: null,
          invertedTime: null,
          active: true,
        };
      } else if (wanted === "bullish" && c1.high < c3.low) {
        best = {
          id: "bull-irl-" + candles[i - 1].time,
          direction: "bullish",
          top: c3.low,
          bottom: c1.high,
          startIndex: i - 2,
          endIndex: i,
          startTime: candles[i - 1].time,
          inverted: false,
          invertedIndex: null,
          invertedTime: null,
          active: true,
        };
      }
    }
    if (best) gap = best;
  }
  if (!gap) return null;
  const entryLow = gap.bottom;
  const entryHigh = gap.top;
  const entry = (gap.bottom + gap.top) / 2;

  const pullbackGate = irlSweep.index > cisd.confirmIndex ? irlSweep.index : cisd.confirmIndex + 1;
  // When the IRL sweep prints after the 1m CISD, the execution leg is that sweep
  // extreme to the displacement that follows it, not the earlier 1m sweep high/low.
  const legSweepIndex = irlSweep.index > cisd.confirmIndex ? irlSweep.index : sweepIndex;
  const legConfirmIndex = irlSweep.index > cisd.confirmIndex ? irlSweep.index : cisd.confirmIndex;
  const currentLeg = computeCurrentLeg(
    args.m1Candles,
    args.direction,
    legSweepIndex,
    legConfirmIndex,
    pullbackGate,
  );
  if (!currentLeg || currentLeg.pullbackTime === null) return null;
  if (currentLeg.pullbackTime < irlSweep.time) return null;

  const buffer = Math.abs(entry) * 0.00008;
  // If the internal sweep after the 1m CISD is the manipulation extreme, protect beyond that wick
  // (Jay EUR/USD short: SL 1.06956 just beyond the 07:00 sweep high 1.06955).
  let stopExtreme = sweepExtreme;
  if (irlSweep.index > cisd.confirmIndex) {
    const fromIrl = args.m1Candles.slice(irlSweep.index);
    stopExtreme = buy
      ? Math.min(...fromIrl.map((c) => c.low))
      : Math.max(...fromIrl.map((c) => c.high));
  }
  const stop = buy ? stopExtreme - buffer : stopExtreme + buffer;
  if (buy && !(stop < entryLow)) return null;
  if (!buy && !(stop > entryHigh)) return null;
  if (Math.abs(entry - stop) < MIN_STOP[args.pair]) return null;

  const rangeStart =
    args.h1.swings.find((s) => s.index === args.h1.equilibrium?.legStart)?.time ?? 0;
  // TP1 strictly beyond the entry zone; the runner at or beyond TP1 — never behind it.
  const entryEdge = buy ? entryHigh : entryLow;
  const internal =
    nearestInternalTarget(args.m15, args.direction, entryEdge, rangeStart) ??
    nearestInternalTarget(args.m1, args.direction, entryEdge, rangeStart);
  if (internal === null) return null;
  const partial = internal;
  const dol = originDol(args.h1, args.direction, partial) ?? originDol(args.m15, args.direction, partial) ?? partial;
  if (buy) {
    if (!(stop < entryLow && entryLow <= entryHigh && entryHigh < partial && partial <= dol)) return null;
  } else if (!(dol <= partial && partial < entryLow && entryLow <= entryHigh && entryHigh < stop)) {
    return null;
  }

  const partialRr = rrRatio(args.direction, entry, stop, partial);
  // Minimum 1:2 is judged to the main DOL (TP2), not the first internal partial (TP1).
  const rr = rrRatio(args.direction, entry, stop, dol);
  const rrOk = rr >= 2;
  const rejectedReason = rrOk
    ? null
    : `DOL TP2 is ${rr.toFixed(2)}R — minimum 1:2 RR to DOL required (Partial TP1 is ${partialRr.toFixed(2)}R)`;

  // Honest grading & notes: only badge "1m iFVG" and boost grade when the actual entry gap is inverted.
  const entryIsIfvg = gap.inverted;
  let grade = gradeSetup({
    entryIsIfvg,
    smt: args.smt,
    direction: args.direction,
    alignedCount: args.alignedCount,
  });
  // 4H FVG POI is a grade booster, not a hard blocker. A++ still requires an inverted entry gap.
  if (args.h4Poi && grade === "A") grade = "A+";
  else if (args.h4Poi && grade === "A+" && entryIsIfvg) grade = "A++";
  // Optional 1H 50% EQ tap is logged as confluence. It does not award A++ unless the entry gap is inverted.
  const notes = [
    ...args.notes,
    "15m/5m CISD → IRL sweep → 1m CISD → 50% EQ",
    entryIsIfvg ? "1m iFVG" : "1m FVG",
  ];

  const id = [
    args.pair,
    args.direction,
    args.cisdMode,
    args.triggerTime,
    entry.toFixed(5),
    stop.toFixed(5),
  ].join("|");

  const trigger = buildTrigger({
    pair: args.pair,
    direction: args.direction,
    cisd: args.cisd,
    gap,
    m1Candles: args.m1Candles,
    m1: args.m1,
    h1: args.h1,
    h1Candles: args.h1Candles,
    dealingPrice: livePrice,
    protectedSwing,
    m15Note: args.m15Note,
    eq,
    eqSource: "1H",
    smt: args.smt,
    irlSweep,
    leg: currentLeg,
  });

  return {
    id,
    pair: args.pair,
    direction: args.direction,
    grade,
    cisdMode: args.cisdMode,
    session: args.session,
    entryLow,
    entryHigh,
    entry,
    stop,
    partial,
    dol,
    rr,
    partialRr,
    rrOk,
    rejectedReason,
    triggerTime: args.triggerTime,
    notes,
    ...(trigger ? { trigger } : {}),
    ...(({ limit1to2: _l, ...range }) => range)(
      computeEntryRange({ direction: args.direction, entryLow, entryHigh, entry, stop, partial, dol }),
    ),
  };
}

export function scanPair(
  data: PairCandles,
  smt: SmtEvent | null,
  nowSec: number,
): PairScan {
  const h4 = analyzeTimeframe(data.candles["4H"], data.pair, "4H", smt, null);
  const h1raw = analyzeTimeframe(data.candles["1H"], data.pair, "1H", smt, null);
  const draw = htfDrawFrom1h(h1raw);
  const h1 = analyzeTimeframe(data.candles["1H"], data.pair, "1H", smt, draw);
  const m15 = analyzeTimeframe(data.candles["15m"], data.pair, "15m", smt, draw);
  const m5 = analyzeTimeframe(data.candles["5m"], data.pair, "5m", smt, draw);
  const m1 = analyzeTimeframe(data.candles["1m"], data.pair, "1m", smt, draw);

  const timeframes = { "4H": h4, "1H": h1, "15m": m15, "5m": m5, "1m": m1 };
  const alignment = Object.fromEntries(
    TIMEFRAMES.map((tf) => [tf, timeframes[tf].alignment]),
  ) as Record<Timeframe, Alignment>;

  const h1SweepCisd = Boolean(h1.cisd);
  const h1SweepCandle = h1.cisd ? data.candles["1H"][h1.cisd.sweepIndex] : undefined;
  const h4Poi = draw ? h1SweepInto4hFvg(h4, h1SweepCandle, draw) : null;
  const chop = h1.chop || m15.chop || (!h1SweepCisd && h1.alignment === "chop");
  const stayOut = chop || !h1SweepCisd;

  const session = sessionAt(m1.lastTime || nowSec);
  const price = m1.lastPrice || h1.lastPrice;

  let setup: TradePlan | null = null;
  let rejected: TradePlan | null = null;
  let roadblock: Roadblock = "none";
  let roadblockReason = "Waiting for 1H model";
  /** Same HTF gates the real 1m entry needs (aligned 15m/5m, min alignment, no 5m roadblock, DOL not hit). */
  let armedForEntry = false;
  /** Option 2 gate: 1H 50% EQ rebalance AND clean 15m Turtle Soup, both in the draw direction. */
  let option2Ready = false;
  let notes1h = "1H model";

  if (!stayOut && draw) {
    const clean15Soup = Boolean(m15.turtleSoup && m15.turtleSoup.direction === draw);
    // 15m confirmation, or 1H + 5m minimum alignment when 5m has an aligned CISD.
    const m15Aligned =
      m15.cisd?.direction === draw ||
      clean15Soup ||
      Boolean(
        smt &&
          smt.direction === draw &&
          (m15.earlySmtCisd?.direction === draw || m15.structuralCisd?.direction === draw),
      );

    const m5Aligned =
      m5.cisd?.direction === draw ||
      Boolean(
        smt &&
          smt.direction === draw &&
          (m5.earlySmtCisd?.direction === draw || m5.structuralCisd?.direction === draw),
      );
    const confirmationOk = m15Aligned || m5Aligned;

    const rb = fiveMinuteRoadblock(m5, draw, clean15Soup);
    roadblock = rb.roadblock;
    roadblockReason = rb.reason;

    if (!confirmationOk) {
      roadblockReason = "Waiting for 15m aligned model, 15m Turtle Soup, or 5m aligned CISD";
    }

    const rebalanced = rebalancedTo1hEq(h1, price, draw, data.candles["1H"], data.candles["15m"], data.candles["1m"]);
    const dolAlreadyHit = reached1hDol(h1, draw, data.candles["1H"], data.candles["15m"], data.candles["1m"]);
    const m1Candidates = candidateCisds(m1, data.pair, smt).filter((c) => c.cisd.direction === draw);
    const alignedCount = TIMEFRAMES.filter((tf) => timeframes[tf].alignment === draw).length;
    const preferLagging = Boolean(smt && data.pair === smt.laggingPair);
    const notes: string[] = [];
    if (h4Poi) notes.push("4H FVG POI");
    if (h1.cisd) {
      const strictH1 = detectStandardCisd(data.candles["1H"], h1.swings, true, 16);
      const erlAnchor = Boolean(strictH1 && strictH1.direction === h1.cisd.direction && strictH1.confirmIndex === h1.cisd.confirmIndex);
      notes.push(erlAnchor ? "1H ERL sweep + CISD" : "1H order-flow CISD");
      notes1h = erlAnchor ? "1H ERL sweep + CISD" : "1H order-flow CISD";
    }
    if (rebalanced) notes.push("1H 50% EQ rebalance (optional confluence)");
    if (clean15Soup) notes.push("15m Turtle Soup");
    if (m15.cisd?.direction === draw) notes.push("15m aligned CISD");
    if (!m15Aligned && m5Aligned) notes.push("1H + 5m alignment");
    if (preferLagging) notes.push("Lagging SMT pair");

    const m15Parts: string[] = [];
    if (clean15Soup) m15Parts.push("clean 15m Turtle Soup");
    if (m15.cisd?.direction === draw) m15Parts.push("15m CISD aligned");
    if (
      smt &&
      smt.direction === draw &&
      (m15.earlySmtCisd?.direction === draw || m15.structuralCisd?.direction === draw)
    ) {
      m15Parts.push("15m SMT divergence CISD");
    }
    m15Parts.push(rb.reason);

    const minAlign = alignment["1H"] === draw && (alignment["15m"] === draw || clean15Soup || m5Aligned);
    armedForEntry = !dolAlreadyHit && confirmationOk && minAlign && roadblock !== "blocked";
    option2Ready = rebalanced && clean15Soup;
    if (
      !dolAlreadyHit &&
      confirmationOk &&
      minAlign &&
      roadblock !== "blocked" &&
      m1Candidates.length > 0
    ) {
      for (const m1Trigger of m1Candidates) {
        const plan = buildPlan({
          pair: data.pair,
          direction: draw,
          alignedCount,
          cisdMode: m1Trigger.mode,
          session,
          m1,
          m15,
          h1,
          triggerTime: m1Trigger.cisd.confirmTime,
          notes,
          cisd: m1Trigger.cisd,
          m1Candles: data.candles["1m"],
          h1Candles: data.candles["1H"],
          smt,
          m15Note: m15Parts.length ? "15m confirmation: " + m15Parts.join(", ") : null,
          h1EqTapped: rebalanced,
          h4Poi: Boolean(h4Poi),
          anchorCloseSec: executionAnchorClose(anchorEvents(m15, m5, data, draw)),
          m5Candles: data.candles["5m"],
          m5Swings: m5.swings,
        });
        if (plan) {
          if (plan.rrOk) {
            setup = plan;
            break;
          }
          if (!rejected) rejected = plan;
        }
      }
    }
  } else if (stayOut) {
    roadblockReason = chop
      ? "Stay Out / Chop — choppy recent price action"
      : "Stay Out — no active 1H ERL sweep and CISD";
  }

  // Pre-entry heads-up: HTF model armed (1H bias + aligned 15m/5m + post-anchor IRL sweep) but the
  // full 1m entry (1m CISD → 50% EQ pullback into 1m FVG) has not printed yet.
  let headsUp: HeadsUp | null = null;
  // Option 2: no heads-up unless the 1H 50% EQ rebalance and the 15m Turtle Soup are both present,
  // otherwise Shaun would be warned about a setup the Option 2 trade gate will reject.
  if (!stayOut && draw && !setup && !rejected && armedForEntry && option2Ready) {
    const anchorCloseSec = executionAnchorClose(anchorEvents(m15, m5, data, draw));
    const dolTarget = originDol(h1, draw);
    if (anchorCloseSec !== null && dolTarget !== null) {
      const m1c = data.candles["1m"];
      const irl = findIrlSweepAfterAnchor(
        m1c,
        m1.swings,
        data.candles["5m"],
        m5.swings,
        draw,
        anchorCloseSec,
        -1,
        m1c.length - 1,
      );
      const buy = draw === "buy";
      const dolAhead = buy ? dolTarget > price : dolTarget < price;
      if (irl && dolAhead) {
        const h1SweepTime = h1.cisd ? data.candles["1H"][h1.cisd.sweepIndex]?.time ?? null : null;
        const h1CisdTime = h1.cisd?.confirmTime ?? null;
        headsUp = {
          id: ["headsup", data.pair, draw, h1SweepTime ?? "none", h1CisdTime ?? "none", irl.time].join("|"),
          pair: data.pair,
          direction: draw,
          session,
          biasNote: notes1h,
          h1SweepTime,
          h1CisdTime,
          dol: dolTarget,
          irlSweepLevel: irl.level,
          irlSweepPrice: irl.price,
          irlSweepTime: irl.time,
          price,
        };
      }
    }
  }

  return {
    pair: data.pair,
    price,
    source: data.source,
    headsUp,
    sourceLabel: data.sourceLabel,
    session,
    marketOpen: data.marketOpen,
    alignment,
    roadblock,
    roadblockReason,
    chop,
    stayOut,
    smt,
    preferLagging: Boolean(smt && data.pair === smt.laggingPair),
    setup,
    rejected,
    timeframes,
    updatedAt: nowSec,
  };
}

export function scanMarket(
  books: PairCandles[],
  nowSec: number,
  /** Scan (and return) only this pair — SMT still uses EUR/USD + GBP/USD. Used by the historical backscan. */
  only?: Pair,
): { pairs: PairScan[]; smt: SmtEvent | null } {
  const eu = books.find((b) => b.pair === "EUR/USD");
  const gu = books.find((b) => b.pair === "GBP/USD");
  let smt: SmtEvent | null = null;
  if (eu && gu) {
    const eu5 = analyzeTimeframe(eu.candles["5m"], "EUR/USD", "5m", null, null).swings;
    const gu5 = analyzeTimeframe(gu.candles["5m"], "GBP/USD", "5m", null, null).swings;
    const eu15 = analyzeTimeframe(eu.candles["15m"], "EUR/USD", "15m", null, null).swings;
    const gu15 = analyzeTimeframe(gu.candles["15m"], "GBP/USD", "15m", null, null).swings;
    const s5 = detectSmt(eu.candles["5m"], gu.candles["5m"], eu5, gu5);
    const s15 = s5 ? null : detectSmt(eu.candles["15m"], gu.candles["15m"], eu15, gu15);
    smt = s5 ? { ...s5, timeframe: "5m" } : s15 ? { ...s15, timeframe: "15m" } : null;
  }
  const pairs = books
    .filter((book) => !only || book.pair === only)
    .map((book) => scanPair(book, smt, nowSec));
  // Prioritize lagging SMT pair first when both pairs are returned.
  if (smt && pairs.length > 1) {
    pairs.sort((a, b) => Number(b.preferLagging) - Number(a.preferLagging));
  }
  return { pairs, smt };
}

export function formatPlan(plan: TradePlan): string {
  const range = computeEntryRange(plan);
  const side = plan.direction === "buy" ? "BUY" : "SELL";
  const mode =
    plan.cisdMode === "early_smt"
      ? "Early SMT CISD (Vid 10)"
      : plan.cisdMode === "structural"
        ? "Structural CISD (Vid 4)"
        : "Standard CISD";
  return [
    `MMXM ${side} ${plan.grade} | ${plan.pair}`,
    `Session: ${plan.session}`,
    `CISD: ${mode}`,
    `Ideal Entry (1m FVG): ${formatPrice(plan.pair, plan.entryLow)} – ${formatPrice(plan.pair, plan.entryHigh)}`,
    `Acceptable Entry (≥1:2 RR): ${formatPrice(plan.pair, range.acceptableEntryLow)} – ${formatPrice(plan.pair, range.acceptableEntryHigh)} (don't chase past ${formatPrice(plan.pair, range.doNotChasePrice)})`,
    `Protected SL: ${formatPrice(plan.pair, plan.stop)}`,
    `TP (1:2 Target): ${formatPrice(plan.pair, range.target2R)}`,
    `Partial TP (context): ${formatPrice(plan.pair, plan.partial)}`,
    `DOL Runner (context): ${formatPrice(plan.pair, plan.dol)}`,
    `RR to DOL TP2: 1:${plan.rr.toFixed(2)}${plan.partialRr !== undefined ? ` (Partial TP1 1:${plan.partialRr.toFixed(2)})` : ""}`,
    ...(plan.trigger?.irlSweep
      ? [
          `Sequence: CISD → IRL sweep (${formatPrice(plan.pair, plan.trigger.irlSweep.level)}) → 50% EQ`,
        ]
      : []),
    ...(plan.trigger?.leg
      ? [
          `Current-leg 50% EQ: ${formatPrice(plan.pair, plan.trigger.leg.eq)} (leg ${formatPrice(plan.pair, plan.trigger.leg.low)} → ${formatPrice(plan.pair, plan.trigger.leg.high)}${plan.trigger.leg.pullbackTime !== null ? ", pullback validated" : ", awaiting pullback"})`,
        ]
      : []),
  ].join("\n");
}

export const DASHBOARD_URL = "https://mmxm-alert-dashboard.onrender.com";

/** Pre-entry heads-up Telegram message. Clearly not an entry. */
export function formatHeadsUp(h: HeadsUp, dashboardUrl = DASHBOARD_URL): string {
  const side = h.direction === "buy" ? "BUY" : "SELL";
  return [
    `👀 MMXM HEADS-UP | ${h.pair} ${side}`,
    `Session: ${h.session}`,
    `1H bias: ${side} (${h.biasNote})`,
    `DOL target: ${formatPrice(h.pair, h.dol)}`,
    `IRL sweep: ${formatPrice(h.pair, h.irlSweepLevel)} (swept to ${formatPrice(h.pair, h.irlSweepPrice)})`,
    "Waiting for 1m CISD + 50% EQ pullback into 1m FVG — do not enter yet",
    `Dashboard: ${dashboardUrl}`,
  ].join("\n");
}
