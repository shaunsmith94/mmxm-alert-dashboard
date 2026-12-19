import { aggregate, TF_MINUTES } from "./candles";
import { isFxWeekend } from "./sessions";
import type { Candle, Pair, Timeframe } from "./types";
import { TIMEFRAMES } from "./types";

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function lastFxClose(nowSec: number): number {
  let t = nowSec - (nowSec % 60);
  while (isFxWeekend(t)) t -= 60;
  return t;
}

class Path {
  candles: Candle[] = [];
  time: number;
  price: number;

  constructor(startTime: number, startPrice: number) {
    this.time = startTime;
    this.price = startPrice;
  }

  push(close: number, wick: number, volume = 100): void {
    const open = this.price;
    const high = Math.max(open, close) + wick;
    const low = Math.min(open, close) - wick;
    this.candles.push({ time: this.time, open, high, low, close, volume });
    this.price = close;
    this.time += 60;
  }

  drift(bars: number, step: number, rng: () => number, wick: number): void {
    for (let i = 0; i < bars; i++) {
      this.push(this.price + (rng() - 0.5) * step * 2, wick * (0.5 + rng()));
    }
  }

  run(bars: number, delta: number, wick: number): void {
    for (let i = 0; i < bars; i++) this.push(this.price + delta, wick);
  }

  sweepLow(depth: number, wick: number): void {
    const open = this.price;
    const low = open - depth;
    const close = open - depth * 0.15;
    this.candles.push({
      time: this.time,
      open,
      high: open + wick,
      low,
      close,
      volume: 140,
    });
    this.price = close;
    this.time += 60;
  }

  sweepHigh(depth: number, wick: number): void {
    const open = this.price;
    const high = open + depth;
    const close = open + depth * 0.15;
    this.candles.push({
      time: this.time,
      open,
      high,
      low: open - wick,
      close,
      volume: 140,
    });
    this.price = close;
    this.time += 60;
  }

  bullishFvg(gap: number, wick: number): void {
    const c1Close = this.price + gap * 0.2;
    this.push(c1Close, wick);
    const c1High = this.candles[this.candles.length - 1].high;
    const impulseClose = c1High + gap * 3;
    this.push(impulseClose, wick);
    const c3Low = c1High + gap;
    const c3Close = c3Low + gap * 0.4;
    const open = this.price;
    this.candles.push({
      time: this.time,
      open,
      high: Math.max(open, c3Close) + wick,
      low: c3Low,
      close: c3Close,
      volume: 120,
    });
    this.price = c3Close;
    this.time += 60;
  }

  bearishFvg(gap: number, wick: number): void {
    const c1Close = this.price - gap * 0.2;
    this.push(c1Close, wick);
    const c1Low = this.candles[this.candles.length - 1].low;
    const impulseClose = c1Low - gap * 3;
    this.push(impulseClose, wick);
    const c3High = c1Low - gap;
    const c3Close = c3High - gap * 0.4;
    const open = this.price;
    this.candles.push({
      time: this.time,
      open,
      high: c3High,
      low: Math.min(open, c3Close) - wick,
      close: c3Close,
      volume: 120,
    });
    this.price = c3Close;
    this.time += 60;
  }
}

function stampBuyModel(path: Path, unit: number): void {
  const wick = unit * 0.4;
  // Build a sell-side curve, sweep ERL, then displace back through the bearish series.
  path.run(70, unit * 0.22, wick);
  const origin = path.price;
  path.run(160, -unit * 0.28, wick);
  path.sweepLow(unit * 10, wick);
  path.run(10, -unit * 0.06, wick);
  path.run(80, unit * 0.34, wick);
  path.bullishFvg(unit * 2.2, wick);
  while (path.price < origin + unit * 8) path.push(path.price + unit * 0.3, wick);
  path.run(20, unit * 0.08, wick);
  // Rebalance into discount / EQ without taking the new ERL low.
  const impulseHigh = path.price;
  const eq = (impulseHigh + (origin - unit * 70)) / 2;
  while (path.price > eq - unit * 4) {
    path.push(path.price - unit * 0.12, wick);
    path.push(path.price + unit * 0.04, wick);
  }
  // 15m/5m/1m aligned trigger: swing low, sweep, short bearish series, CISD, FVG.
  path.run(30, -unit * 0.08, wick);
  path.run(30, unit * 0.07, wick);
  path.run(30, -unit * 0.06, wick);
  const seriesHigh = path.price + unit * 3;
  path.sweepLow(unit * 10, wick);
  path.run(8, -unit * 0.04, wick);
  while (path.price < seriesHigh + unit * 4) path.push(path.price + unit * 0.18, wick);
  path.bullishFvg(unit * 1.8, wick);
  // Leave price inside the entry gap before the next internal high forms.
  path.run(2, -unit * 0.02, wick);
}

function stampSellModel(path: Path, unit: number): void {
  const wick = unit * 0.4;
  path.run(70, -unit * 0.22, wick);
  const origin = path.price;
  path.run(160, unit * 0.28, wick);
  path.sweepHigh(unit * 10, wick);
  path.run(10, unit * 0.06, wick);
  path.run(80, -unit * 0.34, wick);
  path.bearishFvg(unit * 2.2, wick);
  while (path.price > origin - unit * 8) path.push(path.price - unit * 0.3, wick);
  path.run(20, -unit * 0.08, wick);
  const impulseLow = path.price;
  const eq = (impulseLow + (origin + unit * 70)) / 2;
  while (path.price < eq + unit * 4) {
    path.push(path.price + unit * 0.12, wick);
    path.push(path.price - unit * 0.04, wick);
  }
  path.run(30, unit * 0.08, wick);
  path.run(30, -unit * 0.07, wick);
  path.run(30, unit * 0.06, wick);
  const seriesLow = path.price - unit * 3;
  path.sweepHigh(unit * 10, wick);
  path.run(8, unit * 0.04, wick);
  while (path.price > seriesLow - unit * 4) path.push(path.price - unit * 0.18, wick);
  path.bearishFvg(unit * 1.8, wick);
  path.run(2, unit * 0.02, wick);
}

function shiftToNow(candles: Candle[], nowSec: number): Candle[] {
  if (!candles.length) return candles;
  const end = nowSec - (nowSec % 60);
  const delta = end - candles[candles.length - 1].time;
  if (delta === 0) return candles;
  return candles.map((c) => ({ ...c, time: c.time + delta }));
}

function pack(pair: Pair, candles1m: Candle[], nowSec: number): ReplayBook {
  const shifted = shiftToNow(candles1m, nowSec);
  const byTf = {} as Record<Timeframe, Candle[]>;
  for (const tf of TIMEFRAMES) byTf[tf] = aggregate(shifted, TF_MINUTES[tf]);
  return { pair, candles1m: shifted, byTf };
}

export interface ReplayBook {
  pair: Pair;
  candles1m: Candle[];
  byTf: Record<Timeframe, Candle[]>;
}

export function buildReplayBooks(nowSec: number): Record<"EUR/USD" | "GBP/USD" | "XAU/USD", ReplayBook> {
  const history = 60 * 24 * 5;
  const end = lastFxClose(nowSec);
  const start = end - (history - 1) * 60;

  const euPath = new Path(start, 1.0784);
  euPath.drift(history, 0.00007, mulberry32(19042026), 0.00005);
  stampBuyModel(euPath, 0.00012);

  const guCandles = euPath.candles.map((c) => ({
    time: c.time,
    open: c.open * 1.168,
    high: c.high * 1.168,
    low: c.low * 1.168,
    close: c.close * 1.168,
    volume: c.volume,
  }));
  const euPriorLow = Math.min(...euPath.candles.slice(-220, -80).map((c) => c.low));
  const guHold = euPriorLow * 1.168 + 0.00004;
  for (const candle of guCandles.slice(-140)) {
    if (candle.low < guHold) candle.low = guHold;
    if (candle.close < candle.low) candle.close = candle.low;
    if (candle.open < candle.low) candle.open = candle.low;
    // A lifted low must never end up above the high, or the candle is invalid.
    if (candle.high < candle.low) candle.high = Math.max(candle.open, candle.close, candle.low);
  }

  const xauPath = new Path(start, 2624.5);
  xauPath.drift(history, 0.28, mulberry32(26012026), 0.18);
  stampSellModel(xauPath, 0.55);

  return {
    "EUR/USD": pack("EUR/USD", euPath.candles, nowSec),
    "GBP/USD": pack("GBP/USD", guCandles, nowSec),
    "XAU/USD": pack("XAU/USD", xauPath.candles, nowSec),
  };
}
