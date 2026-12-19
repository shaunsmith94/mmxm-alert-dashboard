import { lastSwing, sweptHigh, sweptLow } from "./swings";
import type { Candle, Pair, SmtEvent, Swing } from "./types";

function alignByTime(a: Candle[], b: Candle[]): Array<{ a: Candle; b: Candle; time: number }> {
  const map = new Map(b.map((c) => [c.time, c]));
  const out: Array<{ a: Candle; b: Candle; time: number }> = [];
  for (const candle of a) {
    const other = map.get(candle.time);
    if (other) out.push({ a: candle, b: other, time: candle.time });
  }
  return out;
}

function referenceSwing(swings: Swing[], kind: "high" | "low"): Swing | null {
  const latest = lastSwing(swings, kind);
  if (!latest) return null;
  const prior = lastSwing(swings, kind, undefined, latest.index);
  return prior ?? latest;
}

/**
 * SMT: one correlated pair sweeps a high/low while the other fails to sweep it.
 * Lagging pair holds directional order flow and is preferred.
 */
export function detectSmt(
  eu: Candle[],
  gu: Candle[],
  euSwings: Swing[],
  guSwings: Swing[],
): SmtEvent | null {
  const synced = alignByTime(eu, gu);
  if (synced.length < 8) return null;
  const lookback = Math.min(36, synced.length);
  const window = synced.slice(-lookback);

  const euHigh = referenceSwing(euSwings, "high");
  const guHigh = referenceSwing(guSwings, "high");
  const euLow = referenceSwing(euSwings, "low");
  const guLow = referenceSwing(guSwings, "low");

  let latest: SmtEvent | null = null;

  if (euHigh && guHigh) {
    for (const row of window) {
      const euSweep = sweptHigh(row.a, euHigh.price) && row.a.time >= euHigh.time;
      const guSweep = sweptHigh(row.b, guHigh.price) && row.b.time >= guHigh.time;
      if (euSweep && !guSweep) {
        latest = {
          direction: "sell",
          time: row.time,
          sweepingPair: "EUR/USD",
          laggingPair: "GBP/USD",
          level: guHigh.price,
          kind: "high",
        };
      } else if (guSweep && !euSweep) {
        latest = {
          direction: "sell",
          time: row.time,
          sweepingPair: "GBP/USD",
          laggingPair: "EUR/USD",
          level: euHigh.price,
          kind: "high",
        };
      }
    }
  }

  if (euLow && guLow) {
    for (const row of window) {
      const euSweep = sweptLow(row.a, euLow.price) && row.a.time >= euLow.time;
      const guSweep = sweptLow(row.b, guLow.price) && row.b.time >= guLow.time;
      if (euSweep && !guSweep) {
        const event: SmtEvent = {
          direction: "buy",
          time: row.time,
          sweepingPair: "EUR/USD",
          laggingPair: "GBP/USD",
          level: guLow.price,
          kind: "low",
        };
        if (!latest || event.time >= latest.time) latest = event;
      } else if (guSweep && !euSweep) {
        const event: SmtEvent = {
          direction: "buy",
          time: row.time,
          sweepingPair: "GBP/USD",
          laggingPair: "EUR/USD",
          level: euLow.price,
          kind: "low",
        };
        if (!latest || event.time >= latest.time) latest = event;
      }
    }
  }

  if (latest) {
    const row = window.find((r) => r.time === latest!.time);
    if (row) {
      const euSweeps = latest.sweepingPair === "EUR/USD";
      const sweepC = euSweeps ? row.a : row.b;
      const lagC = euSweeps ? row.b : row.a;
      const high = latest.kind === "high";
      const swing = high ? (euSweeps ? euHigh : guHigh) : euSweeps ? euLow : guLow;
      latest.sweptLevel = swing?.price;
      latest.sweepExtreme = high ? sweepC.high : sweepC.low;
      latest.laggingExtreme = high ? lagC.high : lagC.low;
    }
  }
  return latest;
}

export function smtIndexForPair(candles: Candle[], smt: SmtEvent, pair: Pair): number {
  if (pair !== "EUR/USD" && pair !== "GBP/USD") return -1;
  let idx = candles.findIndex((c) => c.time === smt.time);
  if (idx >= 0) return idx;
  for (let i = candles.length - 1; i >= 0; i--) {
    if (candles[i].time <= smt.time) return i;
  }
  return -1;
}
