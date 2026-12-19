import { detectStandardCisd, detectEarlySmtCisd, detectStructuralCisd, detectMss } from "./cisd";
import { currentLegEquilibrium } from "./equilibrium";
import { pipSize } from "./candles";
import { detectFvgs } from "./fvg";
import { detectSwings, lastSwing } from "./swings";
import { detectTurtleSoup } from "./turtle";
import type {
  Alignment,
  Candle,
  CisdEvent,
  Direction,
  Pair,
  SmtEvent,
  Timeframe,
  TimeframeState,
} from "./types";
import { smtIndexForPair } from "./smt";

function choppy(candles: Candle[], cisd: CisdEvent | null, swingsCount: number): boolean {
  if (candles.length < 20) return true;
  const window = candles.slice(-24);
  const high = Math.max(...window.map((c) => c.high));
  const low = Math.min(...window.map((c) => c.low));
  const range = high - low;
  if (range <= 0) return true;
  const net = Math.abs(window[window.length - 1].close - window[0].open);
  const overlapping = net / range < 0.22;
  return overlapping && !cisd && swingsCount < 3;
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
  const preferErl = timeframe === "4H" || timeframe === "1H";
  const cisd = detectStandardCisd(candles, swings, preferErl);
  let earlySmtCisd: CisdEvent | null = null;
  let structuralCisd: CisdEvent | null = null;
  if (smt && (pair === "EUR/USD" || pair === "GBP/USD") && pair === smt.laggingPair) {
    const idx = smtIndexForPair(candles, smt, pair);
    if (idx >= 0) {
      earlySmtCisd = detectEarlySmtCisd(candles, idx, smt.direction);
      structuralCisd = detectStructuralCisd(candles, swings, idx, smt.direction);
    }
  }
  const mss = detectMss(candles, swings, cisd);
  const turtleSoup = detectTurtleSoup(candles, swings, fvgs, htfDraw);
  const chop = choppy(candles, cisd, swings.length);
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
  if (state.cisd) return state.cisd.direction;
  return null;
}

export function originDol(state: TimeframeState, direction: Direction): number | null {
  if (direction === "buy") {
    const high = lastSwing(state.swings, "high", "ERL") ?? lastSwing(state.swings, "high");
    return high?.price ?? state.equilibrium?.high ?? null;
  }
  const low = lastSwing(state.swings, "low", "ERL") ?? lastSwing(state.swings, "low");
  return low?.price ?? state.equilibrium?.low ?? null;
}
