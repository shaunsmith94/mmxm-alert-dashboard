import { expect } from "vitest";
import { MIN_STOP } from "../src/mmxm/engine";
import type { TradePlan } from "../src/mmxm/types";

/** Hard price-ordering, stop-distance, entry-FVG-timing and current-leg EQ rules every plan must obey. */
export function expectValidPlan(plan: TradePlan): void {
  const { entryLow, entryHigh, stop, partial, dol } = plan;
  expect(entryLow).toBeLessThanOrEqual(entryHigh);
  if (plan.direction === "buy") {
    // BUY: SL < entryLow <= entryHigh < TP1 <= TP2
    expect(stop).toBeLessThan(entryLow);
    expect(entryHigh).toBeLessThan(partial);
    expect(partial).toBeLessThanOrEqual(dol);
  } else {
    // SELL: TP2 <= TP1 < entryLow <= entryHigh < SL
    expect(dol).toBeLessThanOrEqual(partial);
    expect(partial).toBeLessThan(entryLow);
    expect(entryHigh).toBeLessThan(stop);
  }
  // Realistic minimum stop distance.
  expect(Math.abs(plan.entry - stop)).toBeGreaterThanOrEqual(MIN_STOP[plan.pair]);

  const t = plan.trigger!;
  // Entry FVG formed by the sweep/CISD leg: its first candle is the sweep candle or later.
  expect(t.fvg.startTime).toBeGreaterThanOrEqual(t.sweep.time);
  // The stop sits beyond the sweep wick itself.
  if (plan.direction === "buy") expect(stop).toBeLessThan(t.sweep.price);
  else expect(stop).toBeGreaterThan(t.sweep.price);

  // Current-leg 50% EQ: sweep extreme -> displacement extreme.
  const leg = t.leg!;
  expect(leg).toBeTruthy();
  expect(leg.eq).toBeCloseTo((leg.low + leg.high) / 2, 10);
  expect(leg.start).toBe(plan.direction === "buy" ? leg.low : leg.high);
  expect(leg.end).toBe(plan.direction === "buy" ? leg.high : leg.low);
  expect(leg.sweepTime).toBe(t.sweep.time);
  if (leg.pullbackTime !== null) {
    expect(leg.pullbackTime).toBeGreaterThan(t.cisd.time);
    expect(leg.pullbackTime).not.toBe(t.sweep.time);
    expect(leg.pullbackTime).toBeGreaterThan(leg.peakTime);
  }
}
