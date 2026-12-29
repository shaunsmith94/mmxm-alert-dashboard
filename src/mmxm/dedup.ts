import { TF_MINUTES } from "./candles";
import type { Candle, Direction, Pair, Timeframe, TradePlan } from "./types";

/** Two DOL levels within this distance (2 pips on EUR/USD & GBP/USD) count as the same target. */
export const DOL_SAME_TOLERANCE = 0.0002;

/** Maximum lifetime of an alert when no candle history covers it. */
export const MISSING_HISTORY_MAX_AGE_SEC = 48 * 60 * 60;

export type HigherTimeframeCandles = Partial<Record<Exclude<Timeframe, "1m">, readonly Candle[]>>;

export interface SetupResolution {
  /** Unix sec of the candle that resolved the setup, or when missing history caused it to expire. */
  resolvedAt: number;
  outcome: "sl_hit" | "tp2_hit" | "invalidated" | "expired";
}

/** Exact progress through 1m candles for an unresolved alert, saved before those candles roll out. */
export interface DedupCheckpoint {
  /** Exclusive unix sec: every candle opening before this has already been checked. */
  until: number;
  filled: boolean;
}

/** Minimal view of an earlier alert needed for the active-setup check. */
export interface PriorAlert {
  id: string;
  createdAt: number;
  pair: Pair;
  direction: Direction;
  setup: TradePlan | null;
  /** Test alerts never hold an active setup. */
  test?: boolean;
  resolution?: SetupResolution;
  dedupCheckpoint?: DedupCheckpoint;
  /** 1m candles captured with the original alert, used to trim the first higher-timeframe candle. */
  initialCandles?: readonly Candle[];
}

export interface ActiveSetupCheck {
  active: boolean;
  /** The earlier alert that is still unresolved and blocks this plan. */
  blockingAlertId?: string;
  sameDol?: boolean;
}

/** Floor a unix time to the open of its 1m candle. */
function minuteOpen(sec: number): number {
  return sec - (sec % 60);
}

export function sameDolLevel(a: number, b: number, tolerance = DOL_SAME_TOLERANCE): boolean {
  return Math.abs(a - b) <= tolerance + 1e-12;
}

interface Progress {
  filled: boolean;
  resolution: SetupResolution | null;
}

/** Same fill, SL and DOL TP2 rules as evaluatePostAlertOutcome, continuing from saved progress. */
function walk(plan: TradePlan, candles: readonly Candle[], initiallyFilled = false): Progress {
  const buy = plan.direction === "buy";
  let filled = initiallyFilled;
  for (const c of candles) {
    const sl = buy ? c.low <= plan.stop : c.high >= plan.stop;
    if (!filled) {
      const touchedZone = c.low <= plan.entryHigh && c.high >= plan.entryLow;
      if (touchedZone) filled = true;
      else if (sl) return { filled, resolution: { resolvedAt: c.time, outcome: "invalidated" } };
      else continue;
    }
    if (sl) return { filled, resolution: { resolvedAt: c.time, outcome: "sl_hit" } };
    const tp2 = buy ? c.high >= plan.dol : c.low <= plan.dol;
    if (tp2) return { filled, resolution: { resolvedAt: c.time, outcome: "tp2_hit" } };
  }
  return { filled, resolution: null };
}

/**
 * True when the alerted plan has NOT yet resolved on the candles printed from its alert candle up to
 * (and including) the candle opening at `uptoSec`: neither the protected SL nor DOL TP2 has traded.
 * Partial TP1 does not resolve a setup. An SL traded before entry (invalidated limit) does resolve it.
 */
export function isSetupUnresolved(plan: TradePlan, candles1m: readonly Candle[], alertSec: number, uptoSec: number): boolean {
  const start = minuteOpen(alertSec);
  const end = minuteOpen(uptoSec);
  const post = candles1m.filter((c) => c.time >= start && c.time <= end);
  return walk(plan, post).resolution === null;
}

interface Series {
  span: number;
  candles: readonly Candle[];
}

/**
 * Rebuild the history before the rolling 1m window, preferring the finest available timeframe.
 * Higher-timeframe candles must be closed by `nowSec` so historical checks never look ahead.
 */
function historyBefore(
  start: number,
  boundary: number,
  end: number,
  higher: HigherTimeframeCandles | undefined,
  initial: readonly Candle[] | undefined,
): { candles: Candle[]; covered: boolean; endTime: number } {
  const htf: Series[] = (["5m", "15m", "1H", "4H"] as const).map((tf) => ({
    span: TF_MINUTES[tf] * 60,
    candles: (higher?.[tf] ?? []).filter((c) => c.time + TF_MINUTES[tf] * 60 <= end + 60),
  }));

  // Build backwards from the 1m window. Each coarser timeframe only fills what finer ones cannot.
  let cursor = boundary;
  let result: { candle: Candle; span: number }[] = [];
  for (const s of htf) {
    if (cursor <= start) break;
    if (s.candles.length === 0) continue;
    const first = s.candles[0].time;
    if (first >= cursor) continue;
    const chunk = s.candles
      .filter((c) => c.time + s.span > start && c.time < cursor)
      .map((c) => ({ candle: c, span: s.span }));
    // If a coarser candle overlaps the already collected finer history, prefer finer history.
    // Keep the coarser candle when it is needed to cover the minutes before that finer history.
    // The finer candles fully contained in it are removed to avoid counting the same prices twice.
    const last = chunk[chunk.length - 1];
    if (last && last.candle.time + last.span > cursor) {
      const overlapEnd = last.candle.time + last.span;
      result = result.filter((r) => r.candle.time + r.span > overlapEnd);
    }
    result = [...chunk, ...result];
    cursor = first;
  }

  // The first higher-timeframe candle may include prices from before the alert.
  // Trim it using saved 1m candles and finer higher-timeframe candles when they cover that interval.
  if (result.length > 0 && result[0].candle.time < start) {
    const head = result[0];
    const headEnd = head.candle.time + head.span;
    const refined = refineInterval(start, headEnd, head.span, htf, initial);
    if (refined) result = [...refined, ...result.slice(1)];
  }

  return {
    endTime: result.length ? result[result.length - 1].candle.time + result[result.length - 1].span : -Infinity,
    candles: result.map((r) => r.candle).filter((c) => c.time <= end),
    covered: cursor <= start,
  };
}

type Segment = { candle: Candle; span: number };

/** Cover [start, limit) without including any candle that opened before start, if possible. */
function refineInterval(
  start: number,
  limit: number,
  maxSpan: number,
  htf: readonly Series[],
  initial: readonly Candle[] | undefined,
): Segment[] | null {
  const candidates: Segment[] = [];
  for (const c of initial ?? []) {
    if (c.time >= start && c.time < limit) candidates.push({ candle: c, span: 60 });
  }
  for (const s of htf) {
    if (s.span >= maxSpan) continue;
    for (const c of s.candles) {
      if (c.time >= start && c.time < limit && c.time + s.span <= limit) candidates.push({ candle: c, span: s.span });
    }
  }
  candidates.sort((x, y) => x.candle.time - y.candle.time || y.span - x.span);
  const out: Segment[] = [];
  let cursor = start;
  while (cursor < limit) {
    let next: Segment | undefined;
    for (const c of candidates) {
      if (c.candle.time === cursor) {
        next = c;
        break;
      }
      if (c.candle.time > cursor) break;
    }
    if (!next) return null;
    out.push(next);
    cursor += next.span;
  }
  return out;
}

function alertStart(a: PriorAlert): number {
  // Start from the setup's trigger candle (the alert candle in backtests) or the alert time, whichever is earlier,
  // so the alert candle itself is checked even when the live alert was recorded a minute later.
  const setup = a.setup!;
  return minuteOpen(setup.triggerTime > 0 ? Math.min(setup.triggerTime, a.createdAt) : a.createdAt);
}

export interface PriorAlertState {
  resolution: SetupResolution | null;
  checkpoint?: DedupCheckpoint;
}

/** Evaluate one earlier alert using saved state, live 1m candles and, when needed, higher timeframes. */
export function evaluatePriorAlert(
  a: PriorAlert,
  candles1m: readonly Candle[],
  nowSec: number,
  higher?: HigherTimeframeCandles,
): PriorAlertState {
  if (!a.setup) return { resolution: null };
  const end = minuteOpen(nowSec);
  if (a.resolution && minuteOpen(a.resolution.resolvedAt) <= end) {
    return { resolution: a.resolution };
  }

  const originalStart = alertStart(a);
  const checkpoint =
    a.dedupCheckpoint && a.dedupCheckpoint.until > originalStart && a.dedupCheckpoint.until <= end + 60
      ? a.dedupCheckpoint
      : undefined;
  const start = checkpoint?.until ?? originalStart;
  const m1 = candles1m.filter((c) => c.time <= end);
  const current = m1.filter((c) => c.time >= start);

  // Nothing to recover when the checkpoint already reaches now.
  if (checkpoint && start > end) return { resolution: null, checkpoint };

  let candles: Candle[] = current;
  let covered = m1.length > 0 && m1[0].time <= start;
  if (!covered) {
    const boundary = m1.length > 0 ? m1[0].time : end + 60;
    const older = historyBefore(start, boundary, end, higher, checkpoint ? undefined : a.initialCandles);
    candles = [...older.candles];
    // Older higher-timeframe history can extend into the beginning of the 1m window.
    const olderEnd = older.endTime;
    for (const c of current) if (c.time >= olderEnd) candles.push(c);
    covered = older.covered;
  }

  const progress = walk(a.setup, candles, checkpoint?.filled ?? false);
  if (progress.resolution) {
    return {
      resolution: {
        ...progress.resolution,
        resolvedAt: Math.max(originalStart, Math.min(progress.resolution.resolvedAt, end)),
      },
    };
  }

  if (!covered) {
    // Never let an alert whose history is unavailable block the same direction forever.
    // If there is no feed data at all, keep a recent alert active for up to 48 hours.
    const hasHistory = m1.length > 0 || Object.values(higher ?? {}).some((c) => c && c.length > 0);
    const age = nowSec - a.createdAt;
    if (age >= MISSING_HISTORY_MAX_AGE_SEC || (hasHistory && age >= 33 * 60 * 60)) {
      return { resolution: { resolvedAt: nowSec, outcome: "expired" } };
    }
  }

  // Save exact progress only as the unchecked history approaches the start of the rolling window.
  // This avoids rewriting the alert file on every 20-second scan.
  let nextCheckpoint = checkpoint;
  if (covered && m1.length > 0) {
    const edgeIndex = Math.min(500, Math.floor(m1.length / 4));
    const nearEdge = m1.length >= 100 && start <= m1[edgeIndex].time;
    if (nearEdge) {
      const last = m1[m1.length - 1];
      const until = last.time + 60;
      if (!checkpoint || until > checkpoint.until) {
        nextCheckpoint = { until, filled: progress.filled };
      }
    }
  }
  return { resolution: null, ...(nextCheckpoint ? { checkpoint: nextCheckpoint } : {}) };
}

/**
 * Active-setup / same-DOL guard.
 *
 * Blocks `plan` when an earlier real alert on the same pair + direction is still unresolved
 * (neither SL nor DOL TP2 hit since that alert). This holds even after the
 * 45-minute cooldown and even when the 1H model label / anchors changed.
 *
 * `sameDolOnly`: when true, only an unresolved earlier alert targeting the same DOL (within
 * `DOL_SAME_TOLERANCE`) blocks. Default false = one active setup per pair + direction.
 */
export function findBlockingActiveSetup(
  plan: TradePlan,
  prior: readonly PriorAlert[],
  candles1m: readonly Candle[],
  nowSec: number,
  opts: { sameDolOnly?: boolean; higher?: HigherTimeframeCandles } = {},
): ActiveSetupCheck {
  for (const a of prior) {
    if (a.test || !a.setup) continue;
    if (a.pair !== plan.pair || a.direction !== plan.direction) continue;
    if (a.id === plan.id || a.setup.id === plan.id) continue;
    if (a.createdAt > nowSec) continue;
    const sameDol = sameDolLevel(a.setup.dol, plan.dol);
    if (opts.sameDolOnly && !sameDol) continue;
    if (!evaluatePriorAlert(a, candles1m, nowSec, opts.higher).resolution) {
      return { active: true, blockingAlertId: a.id, sameDol };
    }
  }
  return { active: false };
}
