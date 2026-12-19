import { equalTolerance } from "./candles";
import type { Candle, Pair, Swing } from "./types";

function isSwingHigh(candles: Candle[], i: number, left: number, right: number): boolean {
  const h = candles[i].high;
  for (let j = i - left; j < i; j++) {
    if (j < 0 || candles[j].high >= h) return false;
  }
  for (let j = i + 1; j <= i + right; j++) {
    if (j >= candles.length || candles[j].high > h) return false;
  }
  return true;
}

function isSwingLow(candles: Candle[], i: number, left: number, right: number): boolean {
  const l = candles[i].low;
  for (let j = i - left; j < i; j++) {
    if (j < 0 || candles[j].low <= l) return false;
  }
  for (let j = i + 1; j <= i + right; j++) {
    if (j >= candles.length || candles[j].low < l) return false;
  }
  return true;
}

function markEquals(swings: Swing[], pair: Pair): void {
  for (let i = 0; i < swings.length; i++) {
    const a = swings[i];
    for (let j = i + 1; j < swings.length; j++) {
      const b = swings[j];
      if (a.kind !== b.kind) continue;
      if (b.index - a.index >= 3 && Math.abs(a.price - b.price) <= equalTolerance(pair, a.price)) {
        a.equal = true;
        b.equal = true;
      }
    }
  }
}

export function detectSwings(candles: Candle[], pair: Pair): Swing[] {
  const swings: Swing[] = [];
  const erlL = 4;
  const irlL = 2;
  for (let i = 0; i < candles.length; i++) {
    if (isSwingHigh(candles, i, erlL, erlL)) {
      swings.push({
        index: i,
        time: candles[i].time,
        price: candles[i].high,
        kind: "high",
        range: "ERL",
        equal: false,
      });
    } else if (isSwingHigh(candles, i, irlL, irlL)) {
      swings.push({
        index: i,
        time: candles[i].time,
        price: candles[i].high,
        kind: "high",
        range: "IRL",
        equal: false,
      });
    }
    if (isSwingLow(candles, i, erlL, erlL)) {
      swings.push({
        index: i,
        time: candles[i].time,
        price: candles[i].low,
        kind: "low",
        range: "ERL",
        equal: false,
      });
    } else if (isSwingLow(candles, i, irlL, irlL)) {
      swings.push({
        index: i,
        time: candles[i].time,
        price: candles[i].low,
        kind: "low",
        range: "IRL",
        equal: false,
      });
    }
  }
  swings.sort((a, b) => a.index - b.index || a.price - b.price);
  markEquals(swings, pair);
  return swings;
}

export function lastSwing(
  swings: Swing[],
  kind: "high" | "low",
  range?: "ERL" | "IRL",
  beforeIndex = Number.POSITIVE_INFINITY,
): Swing | null {
  for (let i = swings.length - 1; i >= 0; i--) {
    const s = swings[i];
    if (s.index >= beforeIndex) continue;
    if (s.kind !== kind) continue;
    if (range && s.range !== range) continue;
    return s;
  }
  return null;
}

export function sweptHigh(candle: Candle, level: number): boolean {
  return candle.high > level;
}

export function sweptLow(candle: Candle, level: number): boolean {
  return candle.low < level;
}
