import { analyzeTimeframe, htfDrawFrom1h, originDol } from "./analyze";
import { formatPrice } from "./candles";
import { inDiscount, inPremium } from "./equilibrium";
import { gapOverlapsZone, priceInGap } from "./fvg";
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
  pair: Pair;
  hasIfvg: boolean;
  smt: SmtEvent | null;
  direction: Direction;
  alignedCount: number;
}): Grade {
  const smtOk = Boolean(opts.smt && opts.smt.direction === opts.direction);
  if (opts.hasIfvg && (smtOk || opts.alignedCount >= 4)) return "A++";
  if (opts.hasIfvg || smtOk) return "A+";
  return "A";
}

/** Minimum protected-stop distance (price units) so a sliver stop can never inflate the RR. */
export const MIN_STOP: Record<Pair, number> = {
  "EUR/USD": 0.0004,
  "GBP/USD": 0.0004,
  "XAU/USD": 1.5,
  "BTC/USD": 50,
};

/**
 * Entry FVG: only a gap formed by the sweep/CISD displacement leg — its first candle is the sweep
 * candle or later (`sweepIndex`). Older gaps from before the sweep are never used.
 */
function pickEntryGap(
  state: TimeframeState,
  direction: Direction,
  sweepIndex: number,
): FairValueGap | null {
  const wanted = direction === "buy" ? "bullish" : "bearish";
  const price = state.lastPrice;
  const matches = state.fvgs.filter((g) => g.direction === wanted && g.startIndex >= sweepIndex);
  if (!matches.length) return null;
  const containing = matches.filter((g) => priceInGap(price, g));
  const pool = containing.length ? containing : matches;
  // Newest valid (unmitigated) gap from the displacement leg first; then iFVG; then nearest to price.
  pool.sort((a, b) => {
    if (a.endIndex !== b.endIndex) return b.endIndex - a.endIndex;
    if (a.inverted !== b.inverted) return a.inverted ? -1 : 1;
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

function activeCisd(
  state: TimeframeState,
  pair: Pair,
  smt: SmtEvent | null,
): { cisd: CisdEvent; mode: CisdMode } | null {
  if (smt && pair === smt.laggingPair) {
    if (state.earlySmtCisd) return { cisd: state.earlySmtCisd, mode: "early_smt" };
    if (state.structuralCisd) return { cisd: state.structuralCisd, mode: "structural" };
  }
  if (state.cisd) return { cisd: state.cisd, mode: "standard" };
  if (state.earlySmtCisd) return { cisd: state.earlySmtCisd, mode: "early_smt" };
  if (state.structuralCisd) return { cisd: state.structuralCisd, mode: "structural" };
  return null;
}

function rebalancedToEq(state1h: TimeframeState, direction: Direction): boolean {
  if (!state1h.equilibrium) return false;
  const price = state1h.lastPrice;
  const eq = state1h.equilibrium;
  const nearEq = Math.abs(price - eq.eq) / Math.max(eq.high - eq.low, 1e-9) <= 0.18;
  const inFvg = state1h.fvgs.some((g) => priceInGap(price, g) || gapOverlapsZone(g, eq.eq * 0.999, eq.eq * 1.001));
  if (direction === "buy") return (inDiscount(price, eq) && (nearEq || price <= eq.eq)) || inFvg;
  return (inPremium(price, eq) && (nearEq || price >= eq.eq)) || inFvg;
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

function buildPlan(args: {
  pair: Pair;
  direction: Direction;
  grade: Grade;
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
}): TradePlan | null {
  const sweepIndex = args.cisd.sweepIndex;
  const gap = pickEntryGap(args.m1, args.direction, sweepIndex);
  if (!gap) return null;
  const eq = args.h1.equilibrium ?? args.m15.equilibrium;
  const dealingPrice = args.h1.lastPrice || args.m15.lastPrice || args.m1.lastPrice;
  if (eq) {
    if (args.direction === "buy" && !inDiscount(dealingPrice, eq)) return null;
    if (args.direction === "sell" && !inPremium(dealingPrice, eq)) return null;
  }

  const buy = args.direction === "buy";
  const entryLow = gap.bottom;
  const entryHigh = gap.top;
  const entry = (gap.bottom + gap.top) / 2;
  const cisd = args.cisd;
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
  const buffer = Math.abs(entry) * (args.pair === "BTC/USD" ? 0.0004 : args.pair === "XAU/USD" ? 0.0003 : 0.00008);
  const stop = buy ? sweepExtreme - buffer : sweepExtreme + buffer;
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

  const rr = rrRatio(args.direction, entry, stop, partial);
  const rrOk = rr >= 2;
  const rejectedReason = rrOk
    ? null
    : `Nearest internal liquidity is ${rr.toFixed(2)}R — minimum 1:2 RR required`;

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
    dealingPrice,
    protectedSwing,
    m15Note: args.m15Note,
    eq,
    eqSource: args.h1.equilibrium ? "1H" : args.m15.equilibrium ? "15m" : null,
    smt: args.smt,
  });

  return {
    id,
    pair: args.pair,
    direction: args.direction,
    grade: args.grade,
    cisdMode: args.cisdMode,
    session: args.session,
    entryLow,
    entryHigh,
    entry,
    stop,
    partial,
    dol,
    rr,
    rrOk,
    rejectedReason,
    triggerTime: args.triggerTime,
    notes: args.notes,
    ...(trigger ? { trigger } : {}),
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

  const h4HasFvg = h4.fvgs.length > 0;
  const h1SweepCisd = Boolean(h1.cisd);
  const chop = h1.chop || (!h1SweepCisd && h1.alignment === "chop");
  const stayOut = chop || !h1SweepCisd;

  const session = sessionAt(m1.lastTime || nowSec);
  const price = m1.lastPrice || h1.lastPrice;

  let setup: TradePlan | null = null;
  let rejected: TradePlan | null = null;
  let roadblock: Roadblock = "none";
  let roadblockReason = "Waiting for 1H model";

  if (!stayOut && draw) {
    const clean15Soup = Boolean(m15.turtleSoup && m15.turtleSoup.direction === draw);
    const m15Aligned =
      m15.cisd?.direction === draw ||
      clean15Soup ||
      m5.cisd?.direction === draw ||
      Boolean(smt && smt.direction === draw && (m15.earlySmtCisd || m15.structuralCisd || m5.earlySmtCisd || m5.structuralCisd));
    const rb = fiveMinuteRoadblock(m5, draw, clean15Soup);
    roadblock = rb.roadblock;
    roadblockReason = rb.reason;

    const rebalanced = rebalancedToEq(h1, draw) || rebalancedToEq(m15, draw);
    const m1Trigger = activeCisd(m1, data.pair, smt);
    const m1Soup = m1.turtleSoup?.direction === draw;
    const alignedCount = TIMEFRAMES.filter((tf) => timeframes[tf].alignment === draw).length;
    const preferLagging = Boolean(smt && data.pair === smt.laggingPair);
    const notes: string[] = [];
    if (h4HasFvg) notes.push("4H FVG context");
    if (h1.cisd) notes.push("1H sweep + CISD");
    if (rebalanced) notes.push("1H rebalance to EQ/FVG");
    if (clean15Soup) notes.push("15m Turtle Soup");
    if (m15.cisd?.direction === draw) notes.push("15m aligned CISD");
    if (preferLagging) notes.push("Lagging SMT pair");
    if (m1.fvgs.some((g) => g.inverted)) notes.push("1m iFVG");

    const m15Parts: string[] = [];
    if (clean15Soup) m15Parts.push("clean 15m Turtle Soup");
    if (m15.cisd?.direction === draw) m15Parts.push("15m CISD aligned");
    if (m5.cisd?.direction === draw) m15Parts.push("5m CISD aligned");
    if (smt && smt.direction === draw && (m15.earlySmtCisd || m15.structuralCisd || m5.earlySmtCisd || m5.structuralCisd)) {
      m15Parts.push("SMT divergence CISD");
    }
    m15Parts.push(rb.reason);

    const minAlign = alignment["1H"] === draw && (alignment["15m"] === draw || alignment["5m"] === draw || clean15Soup);
    if (
      rebalanced &&
      m15Aligned &&
      minAlign &&
      roadblock !== "blocked" &&
      m1Trigger &&
      m1Trigger.cisd.direction === draw &&
      (m1Soup || m1.cisd || m1Trigger)
    ) {
      const hasIfvg = m1.fvgs.some((g) => g.inverted && g.direction === (draw === "buy" ? "bullish" : "bearish"));
      const plan = buildPlan({
        pair: data.pair,
        direction: draw,
        grade: gradeSetup({
          pair: data.pair,
          hasIfvg,
          smt: data.pair === "EUR/USD" || data.pair === "GBP/USD" ? smt : null,
          direction: draw,
          alignedCount,
        }),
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
        smt: data.pair === "EUR/USD" || data.pair === "GBP/USD" ? smt : null,
        m15Note: m15Parts.length ? "15m/5m confirmation: " + m15Parts.join(", ") : null,
      });
      if (plan) {
        if (plan.rrOk) setup = plan;
        else rejected = plan;
      }
    }
  } else if (stayOut) {
    roadblockReason = "Stay Out / Chop — no clean 1H sweep and CISD";
  }

  return {
    pair: data.pair,
    price,
    source: data.source,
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
  const pairs = books.filter((book) => !only || book.pair === only).map((book) => {
    const pairSmt = book.pair === "EUR/USD" || book.pair === "GBP/USD" ? smt : smt;
    return scanPair(book, book.pair === "XAU/USD" || book.pair === "BTC/USD" ? null : pairSmt, nowSec);
  });
  return { pairs, smt };
}

export function formatPlan(plan: TradePlan): string {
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
    `Entry: ${formatPrice(plan.pair, plan.entryLow)} – ${formatPrice(plan.pair, plan.entryHigh)}`,
    `Protected SL: ${formatPrice(plan.pair, plan.stop)}`,
    `Partial TP: ${formatPrice(plan.pair, plan.partial)}`,
    `DOL Runner: ${formatPrice(plan.pair, plan.dol)}`,
    `RR: 1:${plan.rr.toFixed(2)}`,
    ...(plan.trigger?.leg
      ? [
          `Current-leg 50% EQ: ${formatPrice(plan.pair, plan.trigger.leg.eq)} (leg ${formatPrice(plan.pair, plan.trigger.leg.low)} → ${formatPrice(plan.pair, plan.trigger.leg.high)}${plan.trigger.leg.pullbackTime !== null ? ", pullback validated" : ", awaiting pullback"})`,
        ]
      : []),
  ].join("\n");
}
