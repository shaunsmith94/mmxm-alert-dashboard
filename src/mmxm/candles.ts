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
