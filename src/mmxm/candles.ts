import type { Candle, Pair, Timeframe } from "./types";

export const TF_MINUTES: Record<Timeframe, number> = {
  "1m": 1,
  "5m": 5,
  "15m": 15,
  "1H": 60,
  "4H": 240,
};

export function isBullish(c: Candle): boolean {
  return c.close > c.open;
}

export function isBearish(c: Candle): boolean {
  return c.close < c.open;
}

export function bodyHigh(c: Candle): number {
  return Math.max(c.open, c.close);
}

export function bodyLow(c: Candle): number {
  return Math.min(c.open, c.close);
}

export function aggregate(candles: Candle[], minutes: number): Candle[] {
  if (minutes <= 1) return candles.slice();
  const bucket = minutes * 60;
  const out: Candle[] = [];
  let current: Candle | null = null;
  let currentKey = -1;
  for (const c of candles) {
    const key = Math.floor(c.time / bucket) * bucket;
    if (!current || key !== currentKey) {
      if (current) out.push(current);
      current = { ...c, time: key };
      currentKey = key;
    } else {
      current.high = Math.max(current.high, c.high);
      current.low = Math.min(current.low, c.low);
      current.close = c.close;
      current.volume += c.volume;
    }
  }
  if (current) out.push(current);
  return out;
}

export function pipSize(pair: Pair): number {
  if (pair === "XAU/USD") return 0.1;
  if (pair === "BTC/USD") return 1;
  return 0.0001;
}

export function equalTolerance(pair: Pair, price: number): number {
  if (pair === "BTC/USD") return Math.max(8, price * 0.00015);
  if (pair === "XAU/USD") return 0.25;
  return 0.00004;
}

export function formatPrice(pair: Pair, price: number): string {
  if (pair === "BTC/USD") return price.toFixed(1);
  if (pair === "XAU/USD") return price.toFixed(2);
  return price.toFixed(5);
}

export function decimals(pair: Pair): number {
  if (pair === "BTC/USD") return 1;
  if (pair === "XAU/USD") return 2;
  return 5;
}

/**
 * Return candles the chart library can always draw: finite OHLC values,
 * strictly ascending unique timestamps, and high/low that contain open/close.
 */
export function sanitizeCandles(candles: Candle[] | undefined | null): Candle[] {
  if (!Array.isArray(candles)) return [];
  const byTime = new Map<number, Candle>();
  for (const c of candles) {
    if (!c) continue;
    const time = Math.floor(Number(c.time));
    const open = Number(c.open);
    const close = Number(c.close);
    let high = Number(c.high);
    let low = Number(c.low);
    if (![time, open, close].every(Number.isFinite)) continue;
    if (!Number.isFinite(high)) high = Math.max(open, close);
    if (!Number.isFinite(low)) low = Math.min(open, close);
    high = Math.max(high, open, close);
    low = Math.min(low, open, close);
    const volume = Number(c.volume);
    byTime.set(time, { time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}
