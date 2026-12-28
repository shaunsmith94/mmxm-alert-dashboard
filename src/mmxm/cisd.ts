import { isBearish, isBullish } from "./candles";
import { lastSwing, sweptHigh, sweptLow } from "./swings";
import type { Candle, CisdEvent, CisdMode, Direction, IrlSweepEvent, MssEvent, Swing } from "./types";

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

/** True iff `breakIndex` is the first candle after `swing.index` to exceed `swing.price`. */
export function isFreshBreak(candles: Candle[], swing: Pick<Swing, "index" | "price" | "kind">, breakIndex: number): boolean {
  if (breakIndex <= swing.index) return false;
  for (let k = swing.index + 1; k < breakIndex; k++) {
    if (swing.kind === "high" && candles[k].high > swing.price) return false;
    if (swing.kind === "low" && candles[k].low < swing.price) return false;
  }
  return true;
}

/** True when a candle after CISD confirmation closes beyond the sweep candle's extreme, invalidating the model. */
function isCisdInvalidated(
  candles: Candle[],
  direction: Direction,
  sweepIndex: number,
  confirmIndex: number,
): boolean {
  const sweepExtreme = direction === "buy" ? candles[sweepIndex].low : candles[sweepIndex].high;
  for (let k = confirmIndex + 1; k < candles.length; k++) {
    if (direction === "buy" && candles[k].close < sweepExtreme) return true;
    if (direction === "sell" && candles[k].close > sweepExtreme) return true;
  }
  return false;
}

function findSweep(
  candles: Candle[],
  swings: Swing[],
  kind: "high" | "low",
  requireErl = false,
  lookback = 180,
): { sweepIndex: number; swing: Swing } | null {
  const start = Math.max(0, candles.length - lookback);
  for (let i = candles.length - 1; i >= start; i--) {
    for (let sIdx = swings.length - 1; sIdx >= 0; sIdx--) {
      const swing = swings[sIdx];
      if (swing.index >= i) continue;
      if (swing.kind !== kind) continue;
      if (requireErl && swing.range !== "ERL") continue;
      const swept = kind === "high" ? sweptHigh(candles[i], swing.price) : sweptLow(candles[i], swing.price);
      if (!swept) continue;
      if (!isFreshBreak(candles, swing, i)) continue;
      return { sweepIndex: i, swing };
    }
  }
  return null;
}

function findSweeps(
  candles: Candle[],
  swings: Swing[],
  kind: "high" | "low",
  requireErl = false,
  lookback = 180,
): Array<{ sweepIndex: number; swing: Swing }> {
  const start = Math.max(0, candles.length - lookback);
  const out: Array<{ sweepIndex: number; swing: Swing }> = [];
  for (let i = candles.length - 1; i >= start; i--) {
    for (let sIdx = swings.length - 1; sIdx >= 0; sIdx--) {
      const swing = swings[sIdx];
      if (swing.index >= i) continue;
      if (swing.kind !== kind) continue;
      if (requireErl && swing.range !== "ERL") continue;
      const swept = kind === "high" ? sweptHigh(candles[i], swing.price) : sweptLow(candles[i], swing.price);
      if (!swept) continue;
      if (!isFreshBreak(candles, swing, i)) continue;
      out.push({ sweepIndex: i, swing });
      break;
    }
  }
  return out;
}

/**
 * Standard CISD:
 * Bearish: fresh sweep of buy-side -> displacement & body close (on a later bar) below last up-closed series.
 * Bullish: fresh sweep of sell-side -> displacement & body close (on a later bar) above last down-closed series.
 * When `requireErl` is true (4H/1H), only ERL swings qualify (no fallback to IRL).
 * When `maxAgeBars` is set (e.g. 6 on 1H), stale models older than maxAgeBars are expired.
 */
export function detectStandardCisd(
  candles: Candle[],
  swings: Swing[],
  requireErl = false,
  maxAgeBars?: number,
  holdUntilProtectedBreak = false,
): CisdEvent | null {
  const buySweep = findSweep(candles, swings, "high", requireErl);
  const sellSweep = findSweep(candles, swings, "low", requireErl);

  const candidates: CisdEvent[] = [];

  if (buySweep) {
    const series = lastSeriesBefore(candles, buySweep.sweepIndex, "bullish");
    if (series) {
      // Strictly after the sweep candle (confirmIndex > sweepIndex)
      const confirm = confirmClose(candles, buySweep.sweepIndex + 1, "sell", series.level);
      if (
        confirm !== null &&
        !isCisdInvalidated(candles, "sell", buySweep.sweepIndex, confirm) &&
        (maxAgeBars === undefined || candles.length - 1 - confirm <= maxAgeBars)
      ) {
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
      // Strictly after the sweep candle (confirmIndex > sweepIndex)
      const confirm = confirmClose(candles, sellSweep.sweepIndex + 1, "buy", series.level);
      if (
        confirm !== null &&
        !isCisdInvalidated(candles, "buy", sellSweep.sweepIndex, confirm) &&
        (maxAgeBars === undefined || candles.length - 1 - confirm <= maxAgeBars)
      ) {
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

  if (!candidates.some((c) => c.direction === "sell")) {
    for (const sweep of (candidates.some((c) => c.direction === "sell") ? [] : findSweeps(candles, swings, "high", requireErl, 40).slice(1, 4))) {
      const series = lastSeriesBefore(candles, sweep.sweepIndex, "bullish");
      if (!series) continue;
      const confirm = confirmClose(candles, sweep.sweepIndex + 1, "sell", series.level);
      if (
        confirm !== null &&
        !isCisdInvalidated(candles, "sell", sweep.sweepIndex, confirm) &&
        (maxAgeBars === undefined || candles.length - 1 - confirm <= maxAgeBars)
      ) {
        candidates.push({
          mode: "standard",
          direction: "sell",
          sweepIndex: sweep.sweepIndex,
          confirmIndex: confirm,
          confirmTime: candles[confirm].time,
          level: series.level,
          protectedSwing: sweep.swing.price,
          seriesStart: series.start,
          seriesEnd: series.end,
        });
        break;
      }
    }
  }
  if (!candidates.some((c) => c.direction === "buy")) {
    for (const sweep of (candidates.some((c) => c.direction === "buy") ? [] : findSweeps(candles, swings, "low", requireErl, 40).slice(1, 4))) {
      const series = lastSeriesBefore(candles, sweep.sweepIndex, "bearish");
      if (!series) continue;
      const confirm = confirmClose(candles, sweep.sweepIndex + 1, "buy", series.level);
      if (
        confirm !== null &&
        !isCisdInvalidated(candles, "buy", sweep.sweepIndex, confirm) &&
        (maxAgeBars === undefined || candles.length - 1 - confirm <= maxAgeBars)
      ) {
        candidates.push({
          mode: "standard",
          direction: "buy",
          sweepIndex: sweep.sweepIndex,
          confirmIndex: confirm,
          confirmTime: candles[confirm].time,
          level: series.level,
          protectedSwing: sweep.swing.price,
          seriesStart: series.start,
          seriesEnd: series.end,
        });
        break;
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
  const confirm = confirmClose(candles, smtIndex + 1, direction, series.level);
  if (confirm === null) return null;
  if (isCisdInvalidated(candles, direction, smtIndex, confirm)) return null;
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
  const confirm = confirmClose(candles, smtIndex + 1, direction, prior.price);
  if (confirm === null) return null;
  if (isCisdInvalidated(candles, direction, smtIndex, confirm)) return null;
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
 * Post-CISD internal range liquidity (IRL) sweep:
 * After CISD confirms at `confirmIndex`, price must sweep an untouched internal swing
 * against the new directional draw (internal low for BUY, internal high for SELL) without
 * invalidating the protected sweep extreme.
 */
export function findPostCisdIrlSweep(
  candles: Candle[],
  swings: Swing[],
  direction: Direction,
  sweepIndex: number,
  confirmIndex: number,
  sweepExtreme: number,
): IrlSweepEvent | null {
  const buy = direction === "buy";
  const kind: "high" | "low" = buy ? "low" : "high";

  // Build candidate internal swings: detected IRL/internal swings + clean 1-bar pivots formed after confirmIndex.
  const candidates: Array<{ index: number; time: number; price: number; kind: "high" | "low" }> = [];
  for (const s of swings) {
    if (s.kind !== kind) continue;
    if (s.range !== "IRL" && s.index <= sweepIndex) continue;
    if (buy ? s.price <= sweepExtreme : s.price >= sweepExtreme) continue;
    candidates.push(s);
  }
  for (let k = Math.max(confirmIndex + 1, 1); k < candles.length - 1; k++) {
    const prev = candles[k - 1];
    const curr = candles[k];
    const next = candles[k + 1];
    if (buy && curr.low < prev.low && curr.low < next.low && curr.low > sweepExtreme) {
      if (!candidates.some((s) => s.index === k)) {
        candidates.push({ index: k, time: curr.time, price: curr.low, kind: "low" });
      }
    } else if (!buy && curr.high > prev.high && curr.high > next.high && curr.high < sweepExtreme) {
      if (!candidates.some((s) => s.index === k)) {
        candidates.push({ index: k, time: curr.time, price: curr.high, kind: "high" });
      }
    }
  }
  candidates.sort((a, b) => a.index - b.index);

  for (let i = confirmIndex + 1; i < candles.length; i++) {
    const c = candles[i];
    // If price already broke the protected sweep extreme, stop looking.
    if (buy ? c.low <= sweepExtreme : c.high >= sweepExtreme) return null;

    for (let sIdx = candidates.length - 1; sIdx >= 0; sIdx--) {
      const s = candidates[sIdx];
      if (s.index >= i) continue;
      const swept = buy ? c.low < s.price : c.high > s.price;
      if (!swept) continue;
      if (!isFreshBreak(candles, s, i)) continue;
      return {
        index: i,
        time: c.time,
        price: buy ? c.low : c.high,
        level: s.price,
        swingTime: s.time,
      };
    }
  }
  return null;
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


/**
 * Anchor for the execution sequence: the moment the 15m (or 5m) CISD / 15m Turtle Soup
 * is confirmed. Returns the close time (unix sec) of the earliest aligned anchor candle.
 * 15m confirmation is required by the engine, so a 5m CISD only moves the anchor earlier.
 */
export function executionAnchorClose(
  anchors: Array<{ confirmTime: number; timeframeMinutes: number }>,
): number | null {
  if (!anchors.length) return null;
  return Math.min(...anchors.map((a) => a.confirmTime + a.timeframeMinutes * 60));
}

function swingSweptBy(
  candles: Candle[],
  swings: Swing[],
  direction: Direction,
  i: number,
  allowErl: boolean,
  anchorCloseSec: number,
): { price: number; time: number } | null {
  const buy = direction === "buy";
  const kind: "high" | "low" = buy ? "low" : "high";
  const c = candles[i];
  for (let sIdx = swings.length - 1; sIdx >= 0; sIdx--) {
    const s = swings[sIdx];
    if (s.index >= i) continue;
    if (s.kind !== kind) continue;
    // Internal swing, or a swing that formed after the 15m/5m anchor (internal to that leg),
    // or any swing taken by the 1m entry sweep itself when allowErl is set by the caller.
    const internal = s.range === "IRL" || s.time >= anchorCloseSec || allowErl;
    if (!internal) continue;
    const swept = buy ? c.low < s.price : c.high > s.price;
    if (!swept) continue;
    if (!isFreshBreak(candles, s, i)) continue;
    return { price: s.price, time: s.time };
  }
  return null;
}

function indexAtOrBefore(candles: Candle[], time: number): number {
  let idx = -1;
  for (let i = 0; i < candles.length; i++) {
    if (candles[i].time <= time) idx = i;
    else break;
  }
  return idx;
}

/**
 * IRL sweep after the 15m/5m CISD (or 15m Turtle Soup) anchor.
 * The 1m liquidity sweep that starts the 1m entry model counts when that sweep candle
 * is at or after the anchor close. A later 5m or 1m sweep of an internal swing also counts.
 * A post-1m-CISD internal sweep remains valid when it is the sweep that occurred.
 * Returned index is on the 1m series so the 50% EQ pullback can be gated against it.
 */
export function findIrlSweepAfterAnchor(
  m1: Candle[],
  m1Swings: Swing[],
  m5: Candle[],
  m5Swings: Swing[],
  direction: Direction,
  anchorCloseSec: number,
  entrySweepIndex: number,
  entryConfirmIndex: number,
): IrlSweepEvent | null {
  const buy = direction === "buy";
  type Hit = { time: number; index: number; price: number; level: number; swingTime: number };
  const hits: Hit[] = [];


  // A pullback high/low that is not a detected swing still counts when a later candle
  // trades through it after the 15m/5m anchor (EUR/USD 07:00 high 1.06955 through the 06:59 high).
  const pullbackSweep = (i: number): { price: number; time: number } | null => {
    if (i < 2) return null;
    const buy = direction === "buy";
    let extremeIdx = -1;
    for (let k = i - 1; k >= Math.max(1, i - 30); k--) {
      if (m1[k].time < anchorCloseSec) break;
      // Sell: pullback starts at a pivot low, then bounces into an internal high.
      // Buy: pullback starts at a pivot high, then dips into an internal low.
      const pivot = buy
        ? m1[k].high > m1[k - 1].high && m1[k].high >= m1[k + 1].high
        : m1[k].low < m1[k - 1].low && m1[k].low <= m1[k + 1].low;
      if (pivot) { extremeIdx = k; break; }
    }
    if (extremeIdx < 0) return null;
    let refIdx = -1;
    for (let k = extremeIdx + 1; k < i; k++) {
      if (refIdx < 0) refIdx = k;
      else if (buy ? m1[k].low < m1[refIdx].low : m1[k].high > m1[refIdx].high) refIdx = k;
    }
    if (refIdx < 0) return null;
    const ref = m1[refIdx];
    const swept = buy ? m1[i].low < ref.low : m1[i].high > ref.high;
    if (!swept) return null;
    return { price: buy ? ref.low : ref.high, time: ref.time };
  };

  const entrySweep = m1[entrySweepIndex];
  if (entrySweep && entrySweep.time >= anchorCloseSec) {
    const taken = swingSweptBy(m1, m1Swings, direction, entrySweepIndex, true, anchorCloseSec);
    if (taken) {
      hits.push({
        time: entrySweep.time,
        index: entrySweepIndex,
        price: buy ? entrySweep.low : entrySweep.high,
        level: taken.price,
        swingTime: taken.time,
      });
    }
  }

  for (let i = 0; i < m1.length; i++) {
    if (m1[i].time < anchorCloseSec) continue;
    if (i === entrySweepIndex) continue;
    const taken = swingSweptBy(m1, m1Swings, direction, i, false, anchorCloseSec) ?? pullbackSweep(i);
    if (!taken) continue;
    hits.push({
      time: m1[i].time,
      index: i,
      price: buy ? m1[i].low : m1[i].high,
      level: taken.price,
      swingTime: taken.time,
    });
  }

  for (let i = 0; i < m5.length; i++) {
    const close = m5[i].time + 5 * 60;
    if (close <= anchorCloseSec) continue;
    if (m5[i].time < anchorCloseSec && close <= anchorCloseSec) continue;
    // 5m candle must open at or after the anchor close so the sweep is after confirmation.
    if (m5[i].time < anchorCloseSec) continue;
    const taken = swingSweptBy(m5, m5Swings, direction, i, false, anchorCloseSec);
    if (!taken) continue;
    const idx = indexAtOrBefore(m1, m5[i].time);
    if (idx < 0) continue;
    hits.push({
      time: m5[i].time,
      index: idx,
      price: buy ? m5[i].low : m5[i].high,
      level: taken.price,
      swingTime: taken.time,
    });
  }

  if (!hits.length) return null;
  hits.sort((a, b) => a.time - b.time || a.index - b.index);
  // Prefer the earliest sweep that is at or before the 1m CISD confirmation, so the
  // sequence is 15m/5m CISD -> IRL sweep -> 1m CISD. Fall back to a later internal sweep.
  const beforeOrAt = hits.filter((h) => h.index <= entryConfirmIndex);
  const chosen = beforeOrAt[0] ?? hits[0];
  return {
    index: chosen.index,
    time: chosen.time,
    price: chosen.price,
    level: chosen.level,
    swingTime: chosen.swingTime,
  };
}


/**
 * Order-flow / displacement CISD.
 * A recent swing high or low (ERL, internal, or session extreme) followed by a body close
 * beyond the last opposing closed-candle series. Unlike the strict 1H detector, the swing
 * itself does not have to sweep an earlier external swing.
 */
export function detectOrderFlowCisd(
  candles: Candle[],
  swings: Swing[],
  maxAgeBars?: number,
  holdUntilProtectedBreak = false,
): CisdEvent | null {
  if (candles.length < 4) return null;
  const candidates: CisdEvent[] = [];

  const consider = (direction: Direction) => {
    const kind: "high" | "low" = direction === "sell" ? "high" : "low";
    const recent = swings.filter((s) => s.kind === kind && s.index < candles.length - 1);
    for (let n = recent.length - 1; n >= 0 && n >= recent.length - 8; n--) {
      const swing = recent[n];
      const series = lastSeriesBefore(
        candles,
        swing.index + 1,
        direction === "sell" ? "bullish" : "bearish",
      );
      if (!series) continue;
      // Order-flow CISD closes through the last opposing candle of that series
      // (5m 06:50 close 1.06927 below the 06:35 up-candle low 1.06928), not the
      // lowest low of a long opposing run.
      const lastOpp = candles[series.end];
      const level = direction === "sell" ? lastOpp.low : lastOpp.high;
      const confirm = confirmClose(candles, swing.index + 1, direction, level);
      if (confirm === null || confirm <= swing.index) continue;
      if (isCisdInvalidated(candles, direction, swing.index, confirm)) continue;
      if (maxAgeBars !== undefined && candles.length - 1 - confirm > maxAgeBars) continue;
      candidates.push({
        mode: "standard",
        direction,
        sweepIndex: swing.index,
        confirmIndex: confirm,
        confirmTime: candles[confirm].time,
        level,
        protectedSwing: direction === "sell" ? candles[swing.index].high : candles[swing.index].low,
        seriesStart: series.start,
        seriesEnd: series.end,
      });
      break;
    }
  };
  consider("sell");
  consider("buy");
  if (!candidates.length) return null;
  const sell = candidates.find((c) => c.direction === "sell") ?? null;
  const buy = candidates.find((c) => c.direction === "buy") ?? null;
  if (!sell) return buy;
  if (!buy) return sell;
  const later = buy.confirmIndex >= sell.confirmIndex ? buy : sell;
  const earlier = later === buy ? sell : buy;
  // A pullback can print an opposite order-flow CISD without closing through the
  // active model's protected swing. Keep the earlier bias until that swing is closed through.
  if (!holdUntilProtectedBreak) return later;
  const broke = later.direction === "buy"
    ? candles.slice(earlier.confirmIndex + 1).some((c) => c.close > earlier.protectedSwing)
    : candles.slice(earlier.confirmIndex + 1).some((c) => c.close < earlier.protectedSwing);
  return broke ? later : earlier;
}
