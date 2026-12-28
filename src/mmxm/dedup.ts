import { evaluatePostAlertOutcome } from "./backscan";
import type { Candle, Direction, Pair, TradePlan } from "./types";

/** Two DOL levels within this distance (2 pips on EUR/USD & GBP/USD) count as the same target. */
export const DOL_SAME_TOLERANCE = 0.0002;

/** Minimal view of an earlier alert needed for the active-setup check. */
export interface PriorAlert {
  id: string;
  createdAt: number;
  pair: Pair;
  direction: Direction;
  setup: TradePlan | null;
  /** Test alerts never hold an active setup. */
  test?: boolean;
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

/**
 * True when the alerted plan has NOT yet resolved on the candles printed from its alert candle up to
 * (and including) the candle opening at `uptoSec`: neither the protected SL nor DOL TP2 has traded.
 * Partial TP1 does not resolve a setup. An SL traded before entry (invalidated limit) does resolve it.
 */
export function isSetupUnresolved(plan: TradePlan, candles1m: readonly Candle[], alertSec: number, uptoSec: number): boolean {
  const start = minuteOpen(alertSec);
  const end = minuteOpen(uptoSec);
  const post = candles1m.filter((c) => c.time >= start && c.time <= end);
  if (post.length === 0) return true;
  const outcome = evaluatePostAlertOutcome(plan, post);
  if (outcome.status === "tp2_hit" || outcome.status === "sl_hit") return false;
  if (!outcome.filled) {
    // evaluatePostAlertOutcome stops (status "unfilled") when SL trades before the entry zone: invalidated.
    const buy = plan.direction === "buy";
    for (const c of post) {
      const touchedZone = c.low <= plan.entryHigh && c.high >= plan.entryLow;
      if (touchedZone) break;
      const slPre = buy ? c.low <= plan.stop : c.high >= plan.stop;
      if (slPre) return false;
    }
  }
  return true;
}

/**
 * Active-setup / same-DOL guard.
 *
 * Blocks `plan` when an earlier real alert on the same pair + direction is still unresolved
 * (neither SL nor DOL TP2 hit on the 1m candles since that alert). This holds even after the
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
  opts: { sameDolOnly?: boolean } = {},
): ActiveSetupCheck {
  for (const a of prior) {
    if (a.test || !a.setup) continue;
    if (a.pair !== plan.pair || a.direction !== plan.direction) continue;
    if (a.id === plan.id || a.setup.id === plan.id) continue;
    if (a.createdAt > nowSec) continue;
    const sameDol = sameDolLevel(a.setup.dol, plan.dol);
    if (opts.sameDolOnly && !sameDol) continue;
    // Start from the setup's trigger candle (the alert candle in backtests) or the alert time, whichever is earlier,
    // so the alert candle itself is checked even when the live alert was recorded a minute later.
    const fromSec = a.setup.triggerTime > 0 ? Math.min(a.setup.triggerTime, a.createdAt) : a.createdAt;
    if (isSetupUnresolved(a.setup, candles1m, fromSec, nowSec)) {
      return { active: true, blockingAlertId: a.id, sameDol };
    }
  }
  return { active: false };
}
