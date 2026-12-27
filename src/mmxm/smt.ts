import { sweptHigh, sweptLow } from "./swings";
import type { Candle, Pair, SmtEvent, Swing } from "./types";

const SMT_MAX_AGE_BARS = 12;
const SMT_SWING_LOOKBACK_BARS = 36;

function alignByTime(a: Candle[], b: Candle[]): Array<{ a: Candle; b: Candle; time: number }> {
  const map = new Map(b.map((c) => [c.time, c]));
  const out: Array<{ a: Candle; b: Candle; time: number }> = [];
  for (const candle of a) {
    const other = map.get(candle.time);
    if (other) out.push({ a: candle, b: other, time: candle.time });
  }
  return out;
}

/**
 * Find recent matched pairs of swings (one on EU, one on GU) of the same kind whose
 * timestamps align within `maxDeltaSec`, newest first.
 */
function matchedSwingPairs(
  euSwings: Swing[],
  guSwings: Swing[],
  kind: "high" | "low",
  minTime: number,
  maxTime: number,
  maxDeltaSec: number,
): Array<{ eu: Swing; gu: Swing }> {
  const euList = euSwings.filter((s) => s.kind === kind && s.time >= minTime && s.time < maxTime);
  const guList = guSwings.filter((s) => s.kind === kind && s.time >= minTime && s.time < maxTime);
  const pairs: Array<{ eu: Swing; gu: Swing }> = [];
  for (let i = euList.length - 1; i >= 0; i--) {
    const e = euList[i];
    let best: Swing | null = null;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (let j = guList.length - 1; j >= 0; j--) {
      const g = guList[j];
      const diff = Math.abs(e.time - g.time);
      if (diff <= maxDeltaSec && diff < bestDiff) {
        best = g;
        bestDiff = diff;
      }
    }
    if (best) pairs.push({ eu: e, gu: best });
  }
  return pairs;
}

/**
 * Tightened EU <-> GU SMT divergence:
 * Compares matched recent swings across the FULL post-swing window (not a single bar).
 * Valid ONLY if one pair swept its swing while the other pair NEVER swept its corresponding
 * swing up to the latest bar, and the sweep occurred within the last 12 bars.
 */
export function detectSmt(
  eu: Candle[],
  gu: Candle[],
  euSwings: Swing[],
  guSwings: Swing[],
): SmtEvent | null {
  const synced = alignByTime(eu, gu);
  if (synced.length < 8) return null;
  const lastIdx = synced.length - 1;
  const lastTime = synced[lastIdx].time;
  const minSwingTime = synced[Math.max(0, lastIdx - SMT_SWING_LOOKBACK_BARS)].time;
  const barSec = Math.max(60, synced[lastIdx].time - synced[lastIdx - 1].time);
  const maxSwingDelta = barSec * 4;

  let latest: { event: SmtEvent; rowIdx: number } | null = null;

  const evaluateKind = (kind: "high" | "low") => {
    const pairs = matchedSwingPairs(euSwings, guSwings, kind, minSwingTime, lastTime, maxSwingDelta);
    for (const pair of pairs) {
      const afterTime = Math.max(pair.eu.time, pair.gu.time);
      let euSweepIdx = -1;
      let guSweepIdx = -1;
      for (let i = 0; i < synced.length; i++) {
        const row = synced[i];
        if (row.time <= afterTime) continue;
        if (kind === "high") {
          if (sweptHigh(row.a, pair.eu.price)) euSweepIdx = i;
          if (sweptHigh(row.b, pair.gu.price)) guSweepIdx = i;
        } else {
          if (sweptLow(row.a, pair.eu.price)) euSweepIdx = i;
          if (sweptLow(row.b, pair.gu.price)) guSweepIdx = i;
        }
      }
      // Both swept (even on different bars) -> NOT SMT. Neither swept -> keep checking prior matched swing.
      if ((euSweepIdx >= 0) === (guSweepIdx >= 0)) continue;

      const euSwept = euSweepIdx >= 0;
      const sweepIdx = euSwept ? euSweepIdx : guSweepIdx;
      // Expire stale SMTs.
      if (lastIdx - sweepIdx > SMT_MAX_AGE_BARS) continue;

      const row = synced[sweepIdx];
      const sweepC = euSwept ? row.a : row.b;
      const lagC = euSwept ? row.b : row.a;
      const high = kind === "high";
      const event: SmtEvent = {
        direction: high ? "sell" : "buy",
        time: row.time,
        sweepingPair: euSwept ? "EUR/USD" : "GBP/USD",
        laggingPair: euSwept ? "GBP/USD" : "EUR/USD",
        level: euSwept ? pair.gu.price : pair.eu.price,
        kind,
        sweptLevel: euSwept ? pair.eu.price : pair.gu.price,
        sweepExtreme: high ? sweepC.high : sweepC.low,
        laggingExtreme: high ? lagC.high : lagC.low,
      };
      if (!latest || sweepIdx >= latest.rowIdx) {
        latest = { event, rowIdx: sweepIdx };
      }
      break;
    }
  };

  evaluateKind("high");
  evaluateKind("low");

  return latest ? (latest as { event: SmtEvent; rowIdx: number }).event : null;
}

export function smtIndexForPair(candles: Candle[], smt: SmtEvent, _pair: Pair): number {
  let idx = candles.findIndex((c) => c.time === smt.time);
  if (idx >= 0) return idx;
  for (let i = candles.length - 1; i >= 0; i--) {
    if (candles[i].time <= smt.time) return i;
  }
  return -1;
}
