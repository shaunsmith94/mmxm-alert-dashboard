import type { Candle, FairValueGap } from "./types";

/**
 * FVG invalidation: only a candle BODY close completely beyond the gap.
 * Wick pierces do not invalidate. A flipped gap becomes an IFVG.
 */
function bodyClosesCompletelyBeyond(
  candle: Candle,
  gap: { top: number; bottom: number },
  side: "below" | "above",
): boolean {
  if (side === "below") {
    return candle.close < gap.bottom && Math.max(candle.open, candle.close) < gap.bottom;
  }
  return candle.close > gap.top && Math.min(candle.open, candle.close) > gap.top;
}

export function detectFvgs(candles: Candle[], minGap = 0, maxAge = 180): FairValueGap[] {
  const gaps: FairValueGap[] = [];
  for (let i = 2; i < candles.length; i++) {
    const c1 = candles[i - 2];
    const c3 = candles[i];
    if (c1.high < c3.low && c3.low - c1.high >= minGap) {
      gaps.push({
        id: `bull-${candles[i - 1].time}`,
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
      });
    } else if (c1.low > c3.high && c1.low - c3.high >= minGap) {
      gaps.push({
        id: `bear-${candles[i - 1].time}`,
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
      });
    }
  }

  for (const gap of gaps) {
    for (let i = gap.endIndex + 1; i < candles.length; i++) {
      const c = candles[i];
      if (!gap.inverted) {
        const flipped =
          gap.direction === "bullish"
            ? bodyClosesCompletelyBeyond(c, gap, "below")
            : bodyClosesCompletelyBeyond(c, gap, "above");
        if (flipped) {
          gap.inverted = true;
          gap.invertedIndex = i;
          gap.invertedTime = c.time;
          gap.direction = gap.direction === "bullish" ? "bearish" : "bullish";
        }
      } else {
        const dead =
          gap.direction === "bullish"
            ? bodyClosesCompletelyBeyond(c, gap, "below")
            : bodyClosesCompletelyBeyond(c, gap, "above");
        if (dead) {
          gap.active = false;
          break;
        }
      }
    }
  }

  const cutoff = Math.max(0, candles.length - maxAge);
  return gaps.filter((g) => g.active && g.endIndex >= cutoff);
}

export function activeFvgs(gaps: FairValueGap[], inverted: boolean): FairValueGap[] {
  return gaps.filter((g) => g.inverted === inverted);
}

export function priceInGap(price: number, gap: FairValueGap): boolean {
  return price <= gap.top && price >= gap.bottom;
}

export function gapOverlapsZone(gap: FairValueGap, low: number, high: number): boolean {
  return gap.bottom <= high && gap.top >= low;
}
