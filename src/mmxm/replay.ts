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

  pushBar(open: number, high: number, low: number, close: number, volume = 110): void {
    this.candles.push({
      time: this.time,
      open,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      volume,
    });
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

  alignTo(minutes: number, wick: number): void {
    const sec = minutes * 60;
    while (this.time % sec !== 0) {
      this.push(this.price, wick * 0.5);
    }
  }

  moveTo(target: number, bars: number, wick: number): void {
    const delta = (target - this.price) / Math.max(1, bars);
    this.run(bars, delta, wick);
  }
}

/**
 * Stamps a textbook strict MMXM BUY model on 1m candles:
 * - Active bullish 4H FVG POI
 * - Fresh 1H ERL swing low swept directly into that 4H FVG (body stays inside/above)
 * - 1H CISD on a later 1H bar (age <= 4 hours)
 * - Rebalance into 1H Discount (<= 50% EQ)
 * - 15m aligned CISD + 5m aligned (no roadblock)
 * - 1m sweep -> 1m CISD (next bar) + 1m displacement FVG -> post-CISD 1m IRL sweep -> 50% EQ rebalance
 */
function stampStrictBuyModel(path: Path, unit: number): void {
  const wick = unit * 0.25;
  // Align to 4H boundary so 4H FVG candles are exact.
  path.alignTo(240, wick);
  const base = path.price;

  // 4H Bar 1 (240m): calm base around base .. base + 10u
  path.moveTo(base + unit * 10, 240, wick);
  // 4H Bar 2 (240m): strong bullish displacement -> creates 4H FVG [base + 11u .. base + 88u]
  path.moveTo(base + unit * 100, 240, wick);
  // 4H Bar 3 (240m): stays high above base + 90u (origin high ~ base + 150u)
  path.moveTo(base + unit * 150, 240, wick);

  // Build a clear 1H ERL swing low at ~base + 78u (4H bars left & right above it)
  // 4H Bar 4 (240m = 4 x 1H): descend to ERL low at hour 2, then bounce
  path.moveTo(base + unit * 115, 60, wick); // H1
  path.moveTo(base + unit * 82, 60, wick);  // H2 (1H ERL low ~ 81.7u, above 4H FVG mid)
  path.moveTo(base + unit * 108, 60, wick); // H3
  path.moveTo(base + unit * 124, 60, wick); // H4
  // 3 more 1H bars staying above the ERL low (gives 4+ right bars for ERL classification)
  path.moveTo(base + unit * 132, 60, wick); // H5
  path.moveTo(base + unit * 118, 60, wick); // H6 (down-closed 1H candle before sweep)
  path.moveTo(base + unit * 96, 60, wick);  // H7 (down-closed 1H series)

  // H8 (60m): Fresh 1H ERL sweep candle — wick dips below 82u into 4H FVG [11u..88u], body closes at 86u (inside FVG)
  path.moveTo(base + unit * 68, 25, wick);
  path.moveTo(base + unit * 86, 35, wick);

  // H9 (60m): 1H CISD confirmation candle (strictly after sweep bar) — closes strongly above H6/H7 high (132u -> 144u)
  path.moveTo(base + unit * 144, 60, wick);

  // H10 (60m): Pullback into 1H Discount (1H leg ~68u..144u, 50% EQ ~106u; bring price down to ~98u)
  // Includes a 15m swing high (~126u) for >= 1:2 RR partial TP1
  path.moveTo(base + unit * 126, 15, wick);
  path.moveTo(base + unit * 108, 15, wick);
  path.moveTo(base + unit * 98, 15, wick);
  path.moveTo(base + unit * 103, 15, wick);

  // H11 (60m = 4 x 15m): 15m aligned model inside 1H Discount (all below 106u EQ)
  // 15m bar 1: set 15m swing low around 94u
  path.moveTo(base + unit * 94, 15, wick);
  // 15m bar 2: bounce to 100u (creates 15m swing low at bar 1)
  path.moveTo(base + unit * 100, 15, wick);
  // 15m bar 3: sweep below 94u to 91u, recover to 95u
  path.moveTo(base + unit * 91, 8, wick);
  path.moveTo(base + unit * 95, 7, wick);
  // 15m bar 4: 15m CISD close above 100u -> 102u (still in 1H discount < 106u!)
  path.moveTo(base + unit * 102, 8, wick);

  // Final 15m (15 x 1m bars): strict 1m execution sequence (all inside 1H discount < 106u):
  // Bars 0-2: form 1m swing low at 98.0u
  const p0 = base + unit * 100;
  path.pushBar(path.price, p0 + unit * 1.2, p0 - unit * 0.5, p0 - unit * 0.2);
  path.pushBar(path.price, p0, base + unit * 98.0, base + unit * 98.6); // swing low = 98.0
  path.pushBar(path.price, base + unit * 99.8, base + unit * 98.5, base + unit * 99.5);
  path.pushBar(path.price, base + unit * 100.2, base + unit * 99.3, base + unit * 99.9);
  // Down-closed delivery series before 1m sweep (high = 99.9)
  path.pushBar(base + unit * 99.9, base + unit * 99.9, base + unit * 98.8, base + unit * 99.0);
  path.pushBar(base + unit * 99.0, base + unit * 99.1, base + unit * 98.2, base + unit * 98.4);
  // 1m Sweep candle (sweeps 98.0 -> 97.2, closes 98.5)
  path.pushBar(base + unit * 98.4, base + unit * 98.8, base + unit * 97.2, base + unit * 98.5);
  // 1m CISD + bullish FVG candle 2 (displaces above 99.9 -> 101.8; c1.high = 98.8)
  path.pushBar(base + unit * 98.5, base + unit * 102.2, base + unit * 98.4, base + unit * 101.8);
  // 1m FVG candle 3 (low = 100.0 > c1.high 98.8 -> bullish FVG [98.8 .. 100.0]; peak = 103.2)
  path.pushBar(base + unit * 101.8, base + unit * 103.2, base + unit * 100.0, base + unit * 102.6);
  // Push high to 103.8, consolidate ~10m above 50% EQ (~100.5) forming a clean post-CISD 1m IRL swing low at 101.2
  path.pushBar(base + unit * 102.6, base + unit * 103.8, base + unit * 102.2, base + unit * 103.2);
  for (let k = 0; k < 7; k++) {
    path.pushBar(base + unit * 103.0, base + unit * 103.4, base + unit * 102.1, base + unit * 102.8);
  }
  path.pushBar(base + unit * 102.8, base + unit * 102.9, base + unit * 101.2, base + unit * 101.8);
  path.pushBar(base + unit * 101.8, base + unit * 102.8, base + unit * 101.6, base + unit * 102.5);
  // Post-CISD IRL sweep + 50% EQ rebalance candle: sweeps below IRL 101.2 AND touches 50% EQ (100.5) into entry FVG [98.8..100.0] without breaking SL (97.2)!
  path.pushBar(base + unit * 102.5, base + unit * 102.5, base + unit * 99.4, base + unit * 99.8);
}

/**
 * Stamps a textbook strict MMXM SELL model on 1m candles (mirror of stampStrictBuyModel).
 */
export function stampStrictSellModel(path: Path, unit: number): void {
  const wick = unit * 0.25;
  path.alignTo(240, wick);
  const base = path.price;

  // 4H Bar 1: calm base
  path.moveTo(base - unit * 10, 240, wick);
  // 4H Bar 2: strong bearish displacement -> creates bearish 4H FVG [base - 88u .. base - 11u]
  path.moveTo(base - unit * 100, 240, wick);
  // 4H Bar 3: stays low (origin low ~ base - 150u)
  path.moveTo(base - unit * 150, 240, wick);

  // 1H ERL swing high at ~base - 82u
  path.moveTo(base - unit * 115, 60, wick);
  path.moveTo(base - unit * 82, 60, wick);
  path.moveTo(base - unit * 108, 60, wick);
  path.moveTo(base - unit * 124, 60, wick);
  path.moveTo(base - unit * 132, 60, wick);
  path.moveTo(base - unit * 118, 60, wick);
  path.moveTo(base - unit * 96, 60, wick);

  // Fresh 1H ERL sweep high into bearish 4H FVG, body closes inside
  path.moveTo(base - unit * 68, 25, wick);
  path.moveTo(base - unit * 86, 35, wick);

  // 1H CISD confirmation candle (closes below up-closed series)
  path.moveTo(base - unit * 144, 60, wick);

  // Rebalance into 1H Premium (above 50% EQ ~ base - 106u)
  path.moveTo(base - unit * 126, 15, wick);
  path.moveTo(base - unit * 108, 15, wick);
  path.moveTo(base - unit * 98, 15, wick);
  path.moveTo(base - unit * 103, 15, wick);

  // 15m aligned bearish model inside 1H Premium
  path.moveTo(base - unit * 94, 15, wick);
  path.moveTo(base - unit * 100, 15, wick);
  path.moveTo(base - unit * 91, 8, wick);
  path.moveTo(base - unit * 95, 7, wick);
  path.moveTo(base - unit * 102, 8, wick);

  // 1m strict execution sequence: Sweep -> CISD + bearish FVG -> post-CISD IRL sweep -> 50% EQ rebalance
  const p0 = base - unit * 100;
  path.pushBar(path.price, p0 + unit * 0.5, p0 - unit * 1.2, p0 + unit * 0.2);
  path.pushBar(path.price, base - unit * 98.0, p0, base - unit * 98.6);
  path.pushBar(path.price, base - unit * 98.5, base - unit * 99.8, base - unit * 99.5);
  path.pushBar(path.price, base - unit * 99.3, base - unit * 100.2, base - unit * 99.9);
  path.pushBar(base - unit * 99.9, base - unit * 98.8, base - unit * 99.9, base - unit * 99.0);
  path.pushBar(base - unit * 99.0, base - unit * 98.2, base - unit * 99.1, base - unit * 98.4);
  path.pushBar(base - unit * 98.4, base - unit * 97.2, base - unit * 98.8, base - unit * 98.5);
  path.pushBar(base - unit * 98.5, base - unit * 98.4, base - unit * 102.2, base - unit * 101.8);
  path.pushBar(base - unit * 101.8, base - unit * 100.0, base - unit * 103.2, base - unit * 102.6);
  path.pushBar(base - unit * 102.6, base - unit * 102.2, base - unit * 103.8, base - unit * 103.2);
  for (let k = 0; k < 7; k++) {
    path.pushBar(base - unit * 103.0, base - unit * 102.1, base - unit * 103.4, base - unit * 102.8);
  }
  path.pushBar(base - unit * 103.2, base - unit * 101.2, base - unit * 103.3, base - unit * 101.8);
  path.pushBar(base - unit * 101.8, base - unit * 101.6, base - unit * 102.8, base - unit * 102.5);
  path.pushBar(base - unit * 102.5, base - unit * 99.4, base - unit * 102.5, base - unit * 99.8);
}

function shiftToNow(candles: Candle[], nowSec: number): Candle[] {
  if (!candles.length) return candles;
  const end = nowSec - (nowSec % 60);
  const last = candles[candles.length - 1].time;
  // Shift by whole 4H multiples so 4H, 1H, 15m and 5m boundaries never drift with nowSec.
  const delta = Math.floor((end - last) / 14400) * 14400;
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

export function buildReplayBooks(nowSec: number): Record<Pair, ReplayBook> {
  const history = 60 * 24 * 4;
  const end = lastFxClose(nowSec);
  const start = end - (history + 1600) * 60;

  const euPath = new Path(start, 1.0784);
  euPath.drift(history, 0.00007, mulberry32(19042026), 0.00005);
  stampStrictBuyModel(euPath, 0.00018);

  const guCandles = euPath.candles.map((c) => ({
    time: c.time,
    open: c.open * 1.168,
    high: c.high * 1.168,
    low: c.low * 1.168,
    close: c.close * 1.168,
    volume: c.volume,
  }));
  // Make GBP/USD the lagging SMT pair on the 15m sweep: EUR/USD sweeps its 15m swing low (~-73..-58)
  // during the 15m sweep bar (~-43..-28), while GBP/USD holds above its corresponding 15m swing low.
  const n = guCandles.length;
  const guSwingLow = Math.min(...guCandles.slice(n - 75, n - 55).map((c) => c.low));
  const guHold = guSwingLow + 0.00012;
  for (let i = n - 50; i < n; i++) {
    const candle = guCandles[i];
    if (candle.low < guHold) candle.low = guHold;
    if (candle.close < candle.low) candle.close = candle.low;
    if (candle.open < candle.low) candle.open = candle.low;
    if (candle.high < candle.low) candle.high = Math.max(candle.open, candle.close, candle.low);
  }

  return {
    "EUR/USD": pack("EUR/USD", euPath.candles, end),
    "GBP/USD": pack("GBP/USD", guCandles, end),
  };
}

/** Build a standalone strict SELL replay book (used in tests to verify both BUY and SELL models). */
export function buildReplaySellBook(pair: Pair, nowSec: number): ReplayBook {
  const history = 60 * 24 * 4;
  const end = lastFxClose(nowSec);
  const start = end - (history + 1600) * 60;
  const p = new Path(start, pair === "EUR/USD" ? 1.095 : 1.285);
  p.drift(history, 0.00007, mulberry32(26012026), 0.00005);
  stampStrictSellModel(p, 0.00018);
  return pack(pair, p.candles, end);
}
