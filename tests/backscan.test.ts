import { describe, expect, it } from "vitest";
import { findLatestHistoricalSetup, sliceBooksAt, MIN_LOOKBACK_1M } from "../src/mmxm/backscan";
import type { PairCandles } from "../src/mmxm/engine";
import { buildReplayBooks } from "../src/mmxm/replay";
import { TF_MINUTES } from "../src/mmxm/candles";
import type { Grade } from "../src/mmxm/types";
import { TIMEFRAMES } from "../src/mmxm/types";
import { expectValidPlan } from "./invariants";

const now = Date.UTC(2026, 11, 18, 22, 0, 0) / 1000;
const replay = buildReplayBooks(now);
const books: PairCandles[] = (["EUR/USD", "GBP/USD"] as const).map((pair) => ({
  pair,
  source: "LIVE",
  sourceLabel: "test",
  marketOpen: true,
  candles: replay[pair].byTf,
}));
const GRADES: Grade[] = ["A+", "A++"];

describe("historical backscan", () => {
  it("finds the most recent A+/A++ EUR/USD setup quickly, with an accurate snapshot", () => {
    const started = Date.now();
    const r = findLatestHistoricalSetup(books, "EUR/USD", GRADES);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.found).not.toBeNull();
    const { plan, snapshot, atSec } = r.found!;
    expect(plan.pair).toBe("EUR/USD");
    expect(plan.rrOk).toBe(true);
    expectValidPlan(plan);
    expect(plan.rr).toBeGreaterThanOrEqual(2);
    expect(GRADES).toContain(plan.grade);
    expect(plan.triggerTime).toBeLessThanOrEqual(atSec);
    expect(r.latestSec).toBe(books[0].candles["1m"].at(-1)!.time);
    expect(atSec).toBeLessThanOrEqual(r.latestSec!);
    expect(r.candlesScanned).toBeGreaterThan(0);
    expect(r.earliestSec).not.toBeNull();

    // Snapshot ends exactly on the alert candle and never shows the future.
    expect(snapshot).not.toBeNull();
    expect(snapshot!.capturedAt).toBe(atSec);
    expect(snapshot!.candles.at(-1)!.time).toBe(atSec);
    expect(snapshot!.candles.every((c) => c.time <= atSec)).toBe(true);
    expect(snapshot!.markers.length).toBeGreaterThanOrEqual(4);
    expect(snapshot!.markers.every((m) => m.time <= atSec)).toBe(true);
    expect(snapshot!.reasons.length).toBeGreaterThan(3);
  });

  it("slices every timeframe with no lookahead", () => {
    const t = books[0].candles["1m"].at(-1)!.time - 7 * 60 - 20 * 3600;
    for (const book of sliceBooksAt(books, t)) {
      for (const tf of TIMEFRAMES) {
        const c = book.candles[tf];
        expect(c.length).toBeGreaterThan(0);
        // every candle has fully closed by the end of the 1m bar at t
        expect(c.at(-1)!.time + TF_MINUTES[tf] * 60).toBeLessThanOrEqual(t + 60);
      }
      expect(book.candles["1m"].at(-1)!.time).toBe(t);
    }
  });

  it("the stay-out prefilter never changes the answer", () => {
    const a = findLatestHistoricalSetup(books, "EUR/USD", GRADES);
    const b = findLatestHistoricalSetup(books, "EUR/USD", GRADES, { prefilter: false });
    expect(b.found?.atSec).toBe(a.found?.atSec);
    expect(b.found?.plan.id).toBe(a.found?.plan.id);
    expect(b.stepsScanned).toBeGreaterThanOrEqual(a.stepsScanned);
  }, 60_000);

  it("continues further back with beforeSec and never returns a later setup", () => {
    const first = findLatestHistoricalSetup(books, "EUR/USD", GRADES);
    const before = first.found!.atSec - 60;
    const older = findLatestHistoricalSetup(books.map((b) => ({ ...b, candles: { ...b.candles, "1m": b.candles["1m"].slice(-1500) } })), "EUR/USD", GRADES, { beforeSec: before });
    expect(older.latestSec === null || older.latestSec <= before).toBe(true);
    if (older.found) expect(older.found.atSec).toBeLessThanOrEqual(before);
  }, 60_000);

  it("reports the range scanned and best grade when nothing qualifies, and honours the deadline", () => {
    const none = findLatestHistoricalSetup(books, "EUR/USD", ["A++"], { beforeSec: books[0].candles["1m"].at(-300)!.time });
    if (!none.found) {
      expect(none.earliestSec).not.toBeNull();
      expect(none.exhausted || none.timedOut).toBe(true);
    }
    const timed = findLatestHistoricalSetup(books, "EUR/USD", ["A++"], { deadlineMs: Date.now() - 1 });
    expect(timed.timedOut || timed.stepsScanned === 0).toBe(true);
    expect(MIN_LOOKBACK_1M).toBeGreaterThan(0);
  }, 60_000);
});
