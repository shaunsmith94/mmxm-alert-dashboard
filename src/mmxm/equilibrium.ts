import { lastSwing } from "./swings";
import type { Candle, CurrentLeg, Direction, Equilibrium, Swing } from "./types";

/** Equilibrium of the current (most recent) price leg only. Fibs: 0, 0.5, 1. */
export function currentLegEquilibrium(
  candles: Candle[],
  swings: Swing[],
): Equilibrium | null {
  if (candles.length < 5) return null;
  const lastHigh = lastSwing(swings, "high");
  const lastLow = lastSwing(swings, "low");
  if (!lastHigh || !lastLow) return null;

  const bullishLeg = lastLow.index < lastHigh.index;
  const low = bullishLeg ? lastLow.price : lastLow.price;
  const high = bullishLeg ? lastHigh.price : lastHigh.price;
  const legStart = Math.min(lastHigh.index, lastLow.index);
  const legEnd = Math.max(lastHigh.index, lastLow.index);
  if (high <= low) return null;
  const eq = (high + low) / 2;
  const price = candles[candles.length - 1].close;
  let zone: Equilibrium["zone"] = "equilibrium";
  if (price < eq) zone = "discount";
  else if (price > eq) zone = "premium";
  return { legStart, legEnd, low, high, eq, zone };
}

export function inDiscount(price: number, eq: Equilibrium): boolean {
  return price <= eq.eq;
}

export function inPremium(price: number, eq: Equilibrium): boolean {
  return price >= eq.eq;
}

/**
 * Current 1m execution price leg for a setup: sweep wick extreme -> displacement extreme, and the
 * pullback candle that retraced into its 50% EQ. Candles are the 1m series up to the alert candle.
 *
 * Walking forward from the sweep, the displacement extreme is the running extreme of the leg. The
 * pullback is the first candle AFTER the CISD candle that trades back to the leg's 50% EQ
 * (BUY: low <= eq, SELL: high >= eq); the leg then ends at the extreme printed before it. When no
 * candle has pulled back yet, the leg runs to the latest extreme and pullbackTime is null.
 */
export function computeCurrentLeg(
  candles: Candle[],
  direction: Direction,
  sweepIndex: number,
  confirmIndex: number,
): CurrentLeg | null {
  if (sweepIndex < 0 || sweepIndex >= candles.length || confirmIndex < sweepIndex) return null;
  const buy = direction === "buy";
  const sweepC = candles[sweepIndex];
  const last = candles.length - 1;
  let start = buy ? sweepC.low : sweepC.high;
  let end = buy ? sweepC.high : sweepC.low;
  let peakIdx = sweepIndex;
  let pullbackIdx: number | null = null;
  for (let i = sweepIndex + 1; i <= last; i++) {
    const c = candles[i];
    if (i > confirmIndex) {
      const eq = (start + end) / 2;
      const touched = buy ? c.low <= eq : c.high >= eq;
      if (touched && peakIdx > sweepIndex) {
        pullbackIdx = i;
        break;
      }
    }
    if (buy) {
      if (c.low < start) start = c.low;
      if (c.high > end) {
        end = c.high;
        peakIdx = i;
      }
    } else {
      if (c.high > start) start = c.high;
      if (c.low < end) {
        end = c.low;
        peakIdx = i;
      }
    }
  }
  const low = buy ? start : end;
  const high = buy ? end : start;
  if (high <= low) return null;
  const pb = pullbackIdx === null ? null : candles[pullbackIdx];
  return {
    start,
    end,
    low,
    high,
    eq: (low + high) / 2,
    sweepTime: sweepC.time,
    peakTime: candles[peakIdx].time,
    pullbackTime: pb ? pb.time : null,
    pullbackPrice: pb ? (buy ? pb.low : pb.high) : null,
  };
}
