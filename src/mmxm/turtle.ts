import { lastSwing, sweptHigh, sweptLow } from "./swings";
import type { Candle, Direction, FairValueGap, Swing, TurtleSoup } from "./types";

/**
 * Turtle soup: sweep of IRL against the HTF draw.
 * Preferred: wick dips into an FVG and the body closes back inside.
 */
export function detectTurtleSoup(
  candles: Candle[],
  swings: Swing[],
  fvgs: FairValueGap[],
  htfDraw: Direction | null,
): TurtleSoup | null {
  if (!htfDraw || candles.length < 6) return null;
  const last = candles[candles.length - 1];
  const lookbackStart = Math.max(0, candles.length - 12);

  if (htfDraw === "buy") {
    const irl = lastSwing(swings, "low", "IRL");
    if (!irl) return null;
    for (let i = candles.length - 1; i >= lookbackStart; i--) {
      const c = candles[i];
      if (!sweptLow(c, irl.price) || c.time <= irl.time) continue;
      const closedBack = c.close > irl.price;
      if (!closedBack) continue;
      const intoFvg = fvgs.some(
        (g) =>
          g.direction === "bullish" &&
          c.low <= g.top &&
          c.low >= g.bottom - (g.top - g.bottom) &&
          c.close >= g.bottom,
      );
      return { direction: "buy", sweepIndex: i, level: irl.price, intoFvg };
    }
    if (sweptLow(last, irl.price) && last.close > irl.price) {
      return { direction: "buy", sweepIndex: candles.length - 1, level: irl.price, intoFvg: false };
    }
  }

  if (htfDraw === "sell") {
    const irl = lastSwing(swings, "high", "IRL");
    if (!irl) return null;
    for (let i = candles.length - 1; i >= lookbackStart; i--) {
      const c = candles[i];
      if (!sweptHigh(c, irl.price) || c.time <= irl.time) continue;
      const closedBack = c.close < irl.price;
      if (!closedBack) continue;
      const intoFvg = fvgs.some(
        (g) =>
          g.direction === "bearish" &&
          c.high >= g.bottom &&
          c.high <= g.top + (g.top - g.bottom) &&
          c.close <= g.top,
      );
      return { direction: "sell", sweepIndex: i, level: irl.price, intoFvg };
    }
  }

  return null;
}
