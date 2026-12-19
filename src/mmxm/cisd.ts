import { isBearish, isBullish } from "./candles";
import { lastSwing, sweptHigh, sweptLow } from "./swings";
import type { Candle, CisdEvent, CisdMode, Direction, MssEvent, Swing } from "./types";

interface Series {
  start: number;
  end: number;
  level: number;
}

function lastSeriesBefore(
  candles: Candle[],
  beforeIndex: number,
  kind: "bullish" | "bearish",
): Series | null {
  const match = kind === "bullish" ? isBullish : isBearish;
  let end = beforeIndex - 1;
  while (end >= 0 && !match(candles[end])) end--;
  if (end < 0) return null;
  let start = end;
  while (start - 1 >= 0 && match(candles[start - 1])) start--;
  let level = kind === "bullish" ? candles[start].low : candles[start].high;
  for (let i = start; i <= end; i++) {
    level = kind === "bullish" ? Math.min(level, candles[i].low) : Math.max(level, candles[i].high);
  }
  return { start, end, level };
}

function confirmClose(
  candles: Candle[],
  fromIndex: number,
  direction: Direction,
  level: number,
): number | null {
  for (let i = fromIndex; i < candles.length; i++) {
    if (direction === "sell" && candles[i].close < level) return i;
    if (direction === "buy" && candles[i].close > level) return i;
  }
  return null;
}

function findSweep(
  candles: Candle[],
  swings: Swing[],
  kind: "high" | "low",
  preferErl = false,
  lookback = 180,
): { sweepIndex: number; swing: Swing } | null {
  const start = Math.max(0, candles.length - lookback);
  for (let i = candles.length - 1; i >= start; i--) {
    const swing =
      (preferErl ? lastSwing(swings, kind, "ERL", i) : null) ?? lastSwing(swings, kind, undefined, i);
    if (!swing) continue;
    if (kind === "high" && sweptHigh(candles[i], swing.price)) return { sweepIndex: i, swing };
    if (kind === "low" && sweptLow(candles[i], swing.price)) return { sweepIndex: i, swing };
  }
  return null;
}

/**
 * Standard CISD:
 * Bearish: sweep buy-side -> body close below last series of up-closed candles before the sweep.
 * Bullish: sweep sell-side -> body close above last series of down-closed candles before the sweep.
 */
export function detectStandardCisd(
  candles: Candle[],
  swings: Swing[],
  preferErl = false,
): CisdEvent | null {
  const buySweep = findSweep(candles, swings, "high", preferErl);
  const sellSweep = findSweep(candles, swings, "low", preferErl);

  const candidates: CisdEvent[] = [];

  if (buySweep) {
    const series = lastSeriesBefore(candles, buySweep.sweepIndex, "bullish");
    if (series) {
      const confirm = confirmClose(candles, buySweep.sweepIndex, "sell", series.level);
      if (confirm !== null) {
        candidates.push({
          mode: "standard",
          direction: "sell",
          sweepIndex: buySweep.sweepIndex,
          confirmIndex: confirm,
          confirmTime: candles[confirm].time,
          level: series.level,
          protectedSwing: buySweep.swing.price,
          seriesStart: series.start,
          seriesEnd: series.end,
        });
      }
    }
  }

  if (sellSweep) {
    const series = lastSeriesBefore(candles, sellSweep.sweepIndex, "bearish");
    if (series) {
      const confirm = confirmClose(candles, sellSweep.sweepIndex, "buy", series.level);
      if (confirm !== null) {
        candidates.push({
          mode: "standard",
          direction: "buy",
          sweepIndex: sellSweep.sweepIndex,
          confirmIndex: confirm,
          confirmTime: candles[confirm].time,
          level: series.level,
          protectedSwing: sellSweep.swing.price,
          seriesStart: series.start,
          seriesEnd: series.end,
        });
      }
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.confirmIndex - a.confirmIndex);
  return candidates[0];
}

/** Video 10: close beyond the last opposing closed candles forming the SMT high/low. */
export function detectEarlySmtCisd(
  candles: Candle[],
  smtIndex: number,
  direction: Direction,
): CisdEvent | null {
  if (smtIndex < 1 || smtIndex >= candles.length) return null;
  const series = lastSeriesBefore(
    candles,
    smtIndex + 1,
    direction === "sell" ? "bullish" : "bearish",
  );
  if (!series) return null;
  const confirm = confirmClose(candles, smtIndex, direction, series.level);
  if (confirm === null) return null;
  return {
    mode: "early_smt",
    direction,
    sweepIndex: smtIndex,
    confirmIndex: confirm,
    confirmTime: candles[confirm].time,
    level: series.level,
    protectedSwing: direction === "sell" ? candles[smtIndex].high : candles[smtIndex].low,
    seriesStart: series.start,
    seriesEnd: series.end,
  };
}

/** Video 4: close beyond the prior structural swing preceding the SMT high/low. */
export function detectStructuralCisd(
  candles: Candle[],
  swings: Swing[],
  smtIndex: number,
  direction: Direction,
): CisdEvent | null {
  if (smtIndex < 1 || smtIndex >= candles.length) return null;
  const prior =
    direction === "sell"
      ? lastSwing(swings, "low", undefined, smtIndex)
      : lastSwing(swings, "high", undefined, smtIndex);
  if (!prior) return null;
  const confirm = confirmClose(candles, smtIndex, direction, prior.price);
  if (confirm === null) return null;
  const series = lastSeriesBefore(
    candles,
    smtIndex + 1,
    direction === "sell" ? "bullish" : "bearish",
  );
  return {
    mode: "structural",
    direction,
    sweepIndex: smtIndex,
    confirmIndex: confirm,
    confirmTime: candles[confirm].time,
    level: prior.price,
    protectedSwing: direction === "sell" ? candles[smtIndex].high : candles[smtIndex].low,
    seriesStart: series?.start ?? prior.index,
    seriesEnd: series?.end ?? prior.index,
  };
}

/**
 * MSS: internal break before a CISD. Preceding peak/trough did not sweep external liquidity.
 * Only unlocks internal draws.
 */
export function detectMss(candles: Candle[], swings: Swing[], cisd: CisdEvent | null): MssEvent | null {
  if (candles.length < 6) return null;
  const last = candles.length - 1;
  const internalHigh = lastSwing(swings, "high", "IRL", last);
  const internalLow = lastSwing(swings, "low", "IRL", last);
  const erlHigh = lastSwing(swings, "high", "ERL", last);
  const erlLow = lastSwing(swings, "low", "ERL", last);

  if (internalHigh && candles[last].close > internalHigh.price) {
    const sweptErl = erlLow ? candles.slice(internalHigh.index).some((c) => c.low < erlLow.price) : false;
    if (!sweptErl && (!cisd || cisd.direction !== "buy" || cisd.confirmIndex > last - 1)) {
      return { direction: "buy", breakIndex: last, level: internalHigh.price };
    }
  }
  if (internalLow && candles[last].close < internalLow.price) {
    const sweptErl = erlHigh ? candles.slice(internalLow.index).some((c) => c.high > erlHigh.price) : false;
    if (!sweptErl && (!cisd || cisd.direction !== "sell" || cisd.confirmIndex > last - 1)) {
      return { direction: "sell", breakIndex: last, level: internalLow.price };
    }
  }
  return null;
}

export function cisdModeLabel(mode: CisdMode): string {
  if (mode === "early_smt") return "Early SMT CISD (Vid 10)";
  if (mode === "structural") return "Structural CISD (Vid 4)";
  return "Standard CISD";
}
