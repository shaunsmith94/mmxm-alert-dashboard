import { describe, expect, it } from "vitest";
import { scanMarket, type PairCandles } from "../src/mmxm/engine";
import { buildReplayBooks } from "../src/mmxm/replay";
import { buildAlertSnapshot, buildReasons, SNAPSHOT_MAX_BARS } from "../src/mmxm/snapshot";
import type { Pair, TradePlan } from "../src/mmxm/types";

const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
const replay = buildReplayBooks(now);
const PAIRS: Pair[] = ["EUR/USD", "GBP/USD", "XAU/USD"];
const books: PairCandles[] = PAIRS.map((pair) => ({
  pair,
  source: "DEMO",
  sourceLabel: "demo",
  marketOpen: true,
  candles: replay[pair as "EUR/USD"].byTf,
}));
const { pairs } = scanMarket(books, now);
const setups = pairs.filter((p) => p.setup).map((p) => ({ scan: p, plan: p.setup as TradePlan }));

describe("alert snapshot on a real replay setup", () => {
  it("replay produces at least one buy and one sell setup with exact trigger details", () => {
    expect(setups.some((s) => s.plan.direction === "buy")).toBe(true);
    expect(setups.some((s) => s.plan.direction === "sell")).toBe(true);
    for (const { plan } of setups) {
      expect(plan.trigger).toBeDefined();
      expect(plan.trigger!.timeframe).toBe("1m");
      expect(plan.trigger!.cisd.time).toBe(plan.triggerTime);
    }
  });

  for (const pair of PAIRS) {
    it("captures every trigger candle, level, zone and reason for " + pair, () => {
      const hit = setups.find((s) => s.plan.pair === pair);
      if (!hit) return;
      const plan = hit.plan;
      const candles1m = books.find((b) => b.pair === pair)!.candles["1m"];
      const snap = buildAlertSnapshot(plan, candles1m, now)!;
      expect(snap).not.toBeNull();
      const buy = plan.direction === "buy";

      expect(snap.timeframe).toBe("1m");
      expect(snap.candles.length).toBeGreaterThanOrEqual(60);
      expect(snap.candles.length).toBeLessThanOrEqual(SNAPSHOT_MAX_BARS);
      for (let i = 1; i < snap.candles.length; i++) {
        expect(snap.candles[i].time).toBeGreaterThan(snap.candles[i - 1].time);
      }
      const byTime = new Map(snap.candles.map((c) => [c.time, c]));

      const roles = snap.markers.map((m) => m.role);
      expect(roles).toEqual(expect.arrayContaining(["sweep", "cisd", "displacement", "entry"]));
      expect(snap.markers.map((m) => m.n)).toEqual(snap.markers.map((_, i) => i + 1));
      for (const m of snap.markers) {
        expect(m.onChart).toBe(true);
        expect(byTime.has(m.time)).toBe(true);
        expect(m.label.length).toBeGreaterThan(3);
        expect(m.detail.length).toBeGreaterThan(10);
      }

      // Sweep: the candle's wick really pierced the swept level.
      const sweep = snap.markers.find((m) => m.role === "sweep")!;
      const sweepC = byTime.get(sweep.time)!;
      const swept = snap.levels.find((l) => l.key === "swept")!;
      // Standard CISD sweeps a prior swing strictly; SMT modes use the sweep candle's own extreme.
      const strict = plan.cisdMode === "standard";
      if (buy) {
        if (strict) expect(sweepC.low).toBeLessThan(swept.price);
        else expect(sweepC.low).toBeLessThanOrEqual(swept.price);
        expect(sweep.price).toBe(sweepC.low);
      } else {
        if (strict) expect(sweepC.high).toBeGreaterThan(swept.price);
        else expect(sweepC.high).toBeGreaterThanOrEqual(swept.price);
        expect(sweep.price).toBe(sweepC.high);
      }

      // CISD: the trigger candle's body closed beyond the CISD level, at/after the sweep.
      const cisd = snap.markers.find((m) => m.role === "cisd")!;
      const cisdC = byTime.get(cisd.time)!;
      const cisdLevel = snap.levels.find((l) => l.key === "cisd")!;
      expect(cisd.time).toBeGreaterThanOrEqual(sweep.time);
      expect(cisd.time).toBe(plan.triggerTime);
      if (buy) expect(cisdC.close).toBeGreaterThan(cisdLevel.price);
      else expect(cisdC.close).toBeLessThan(cisdLevel.price);

      // FVG: three-candle imbalance matches the entry zone, displacement is the middle candle.
      const fvg = snap.zones.find((z) => z.key === "entry_fvg")!;
      expect(fvg.bottom).toBe(plan.entryLow);
      expect(fvg.top).toBe(plan.entryHigh);
      const disp = snap.markers.find((m) => m.role === "displacement")!;
      expect(disp.time).toBe(plan.trigger!.fvg.middleTime);
      expect(plan.trigger!.fvg.startTime).toBeLessThan(plan.trigger!.fvg.middleTime);
      expect(plan.trigger!.fvg.middleTime).toBeLessThan(plan.trigger!.fvg.endTime);

      // Alert candle is the last candle in the window.
      const entry = snap.markers.find((m) => m.role === "entry")!;
      expect(entry.time).toBe(snap.candles[snap.candles.length - 1].time);

      // Price levels match the plan exactly.
      const level = (k: string) => snap.levels.find((l) => l.key === k)!.price;
      expect(level("entry_low")).toBe(plan.entryLow);
      expect(level("entry_high")).toBe(plan.entryHigh);
      expect(level("sl")).toBe(plan.stop);
      expect(level("partial")).toBe(plan.partial);
      expect(level("runner")).toBe(plan.dol);

      // Marker sides alternate when candles are close, so labels don't stack.
      for (const a of snap.markers) {
        for (const b of snap.markers) {
          if (a.n < b.n && a.position === b.position) {
            expect(Math.abs(a.time - b.time)).toBeGreaterThanOrEqual(10 * 60);
          }
        }
      }

      // Reasons cover every criterion.
      const titles = snap.reasons.map((r) => r.title).join(" | ");
      for (const needle of ["Direction & grade", "Session", "HTF context", "sweep", "CISD", "Entry zone", "Protected stop", "Targets"]) {
        expect(titles).toContain(needle);
      }
      expect(snap.reasons[0].detail).toContain(buy ? "BUY" : "SELL");
      expect(snap.reasons.find((r) => r.title.startsWith("Targets"))!.detail).toContain("1:" + plan.rr.toFixed(2));

      // Stays small enough to persist (well under 40 KB).
      expect(JSON.stringify(snap).length).toBeLessThan(40_000);
    });
  }

  it("older plans without trigger details yield no snapshot but still produce reasons", () => {
    const { trigger: _t, ...legacy } = setups[0].plan;
    expect(buildAlertSnapshot(legacy as TradePlan, books[0].candles["1m"], now)).toBeNull();
    const reasons = buildReasons(legacy as TradePlan);
    expect(reasons.length).toBeGreaterThanOrEqual(5);
    expect(reasons.some((r) => r.title.includes("Targets"))).toBe(true);
  });
});
