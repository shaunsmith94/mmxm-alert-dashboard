import { lastSwing } from "./swings";
import type { Candle, Equilibrium, Swing } from "./types";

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
