import { detectStandardCisd, detectEarlySmtCisd, detectStructuralCisd, detectMss, detectOrderFlowCisd } from "./cisd";
import { currentLegEquilibrium } from "./equilibrium";
import { pipSize } from "./candles";
import { detectFvgs } from "./fvg";
import { detectSwings } from "./swings";
import { detectTurtleSoup } from "./turtle";
import type {
  Alignment,
  Candle,
  Direction,
  Pair,
  SmtEvent,
  Swing,
  Timeframe,
  TimeframeState,
} from "./types";
import { smtIndexForPair } from "./smt";

export const CHOP_WINDOW = 16;

/**
 * Rolling-window chop detector: inspects the most recent 16 bars rather than the entire history.
 * Flags sideways, low-efficiency price action with back-and-forth swings or alternating bars.
 */
export function isChoppyWindow(candles: Candle[], swings: Swing[]): boolean {
  if (candles.length < CHOP_WINDOW) return true;
  const startIdx = candles.length - CHOP_WINDOW;
  const window = candles.slice(startIdx);
  const high = Math.max(...window.map((c) => c.high));
  const low = Math.min(...window.map((c) => c.low));
  const range = high - low;
  if (range <= 0) return true;
  const net = Math.abs(window[window.length - 1].close - window[0].open);
  const efficiency = net / range;
  if (efficiency >= 0.2) return false;

  const recentSwings = swings.filter((s) => s.index >= startIdx);
  let flips = 0;
  let dirs = 0;
  let prevDir = 0;
  for (const c of window) {
    const dir = c.close > c.open ? 1 : c.close < c.open ? -1 : 0;
    if (dir === 0) continue;
    if (prevDir !== 0) {
      dirs++;
      if (dir !== prevDir) flips++;
    }
    prevDir = dir;
  }
  const flipRatio = dirs > 0 ? flips / dirs : 0;
  return recentSwings.length >= 3 && flipRatio >= 0.55;
}

export function analyzeTimeframe(
  candles: Candle[],
  pair: Pair,
  timeframe: Timeframe,
  smt: SmtEvent | null,
  htfDraw: Direction | null,
): TimeframeState {
  const swings = detectSwings(candles, pair);
  const fvgs = detectFvgs(candles, pipSize(pair) * 0.8, timeframe === "1m" ? 240 : 160);
  const equilibrium = currentLegEquilibrium(candles, swings);
  const requireErl = timeframe === "4H" || timeframe === "1H";
  const maxAgeBars = timeframe === "1H" ? 16 : undefined;
  const strictCisd = detectStandardCisd(candles, swings, requireErl, maxAgeBars);
  // 1H: keep a strict ERL-sweep CISD unless a newer order-flow displacement CISD has confirmed.
  // 5m: the same displacement CISD lets a close through the opposing series count after a session high/low.
  let cisd = strictCisd;
  if (timeframe === "1H" || timeframe === "5m") {
    const flow = detectOrderFlowCisd(candles, swings, timeframe === "1H" ? 16 : undefined, timeframe === "1H");
    if (flow && (!strictCisd || flow.confirmIndex > strictCisd.confirmIndex)) cisd = flow;
  }
  let earlySmtCisd = null;
  let structuralCisd = null;
  if (smt && pair === smt.laggingPair) {
    const idx = smtIndexForPair(candles, smt, pair);
    if (idx >= 0) {
      earlySmtCisd = detectEarlySmtCisd(candles, idx, smt.direction);
      structuralCisd = detectStructuralCisd(candles, swings, idx, smt.direction);
    }
  }
  const mss = detectMss(candles, swings, cisd);
  const turtleSoup = detectTurtleSoup(candles, swings, fvgs, htfDraw);
  const chop = isChoppyWindow(candles, swings);
  let alignment: Alignment = "neutral";
  if (chop) alignment = "chop";
  else if (cisd) alignment = cisd.direction;
  else if (turtleSoup) alignment = turtleSoup.direction;
  else if (mss) alignment = "neutral";

  const last = candles[candles.length - 1];
  return {
    timeframe,
    alignment,
    chop,
    swings,
    fvgs,
    equilibrium,
    cisd,
    earlySmtCisd,
    structuralCisd,
    mss,
    turtleSoup,
    lastPrice: last?.close ?? 0,
    lastTime: last?.time ?? 0,
  };
}

export function htfDrawFrom1h(state: TimeframeState): Direction | null {
  if (state.chop) return null;
  if (state.cisd) return state.cisd.direction;
  return null;
}

/**
 * External draw on liquidity. With a profit-side `floor` (the TP1 price) only swings at or beyond
 * it qualify — BUY: swing high >= floor, SELL: swing low <= floor — so the runner can never sit
 * behind TP1. Returns null when no swing qualifies.
 */
export function originDol(
  state: TimeframeState,
  direction: Direction,
  floor: number | null = null,
): number | null {
  const kind = direction === "buy" ? "high" : "low";
  const ok = (price: number) =>
    floor === null ? true : direction === "buy" ? price >= floor : price <= floor;
  const swings = state.swings.filter((s) => s.kind === kind && ok(s.price));
  const erl = swings.filter((s) => s.range === "ERL");
  const pool = erl.length ? erl : swings;
  if (pool.length) {
    return pool.reduce((a, b) => (b.index > a.index ? b : a)).price;
  }
  const eqEdge = direction === "buy" ? state.equilibrium?.high : state.equilibrium?.low;
  return eqEdge !== undefined && ok(eqEdge) ? eqEdge : null;
}
