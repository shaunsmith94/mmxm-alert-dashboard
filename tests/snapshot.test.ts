import { describe, expect, it } from "vitest";
import { scanMarket, type PairCandles } from "../src/mmxm/engine";
import { aggregate, TF_MINUTES } from "../src/mmxm/candles";
import { buildReplayBooks } from "../src/mmxm/replay";
import { TIMEFRAMES } from "../src/mmxm/types";
import { expectValidPlan } from "./invariants";
import {
  buildAlertSnapshot,
  buildReasons,
  computeTradeProgress,
  LIVE_MAX_POST_BARS,
  mergeLiveCandlesIntoSnapshot,
  SNAPSHOT_MAX_BARS,
} from "../src/mmxm/snapshot";
import type { AlertSnapshot, Candle, Direction, Pair, TradePlan } from "../src/mmxm/types";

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

      // Markers on different candles within 10 bars never share a side (same-candle markers stack).
      for (const a of snap.markers) {
        for (const b of snap.markers) {
          if (a.n < b.n && a.position === b.position && a.time !== b.time) {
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

  it("every replay plan obeys the strict price, stop, entry-FVG and current-leg rules", () => {
    expect(setups.length).toBeGreaterThan(0);
    for (const { plan } of setups) expectValidPlan(plan);
    for (const p of pairs) if (p.rejected) expectValidPlan(p.rejected);
  });

  it("annotates the CURRENT-LEG 50% EQ (sweep extreme -> displacement extreme), never on the sweep candle", () => {
    for (const { plan } of setups) {
      const candles1m = books.find((b) => b.pair === plan.pair)!.candles["1m"];
      const snap = buildAlertSnapshot(plan, candles1m, now)!;
      const t = plan.trigger!;
      const leg = t.leg!;
      const buy = plan.direction === "buy";
      const line = snap.levels.find((l) => l.key === "eq")!;
      expect(line.scope).toBe("leg");
      expect(line.price).toBe(leg.eq);
      expect(line.label).toContain("Current-leg 50% EQ");
      // The leg runs from the sweep wick extreme to the highest/lowest price printed after it.
      const sweepIdx = candles1m.findIndex((c) => c.time === t.sweep.time);
      expect(buy ? leg.low : leg.high).toBeCloseTo(t.sweep.price, 10);
      const legCandles = candles1m.slice(sweepIdx).filter((c) => leg.pullbackTime === null || c.time < leg.pullbackTime);
      const extreme = buy ? Math.max(...legCandles.map((c) => c.high)) : Math.min(...legCandles.map((c) => c.low));
      expect(buy ? leg.high : leg.low).toBeCloseTo(extreme, 10);
      expect(leg.eq).toBeGreaterThan(leg.low);
      expect(leg.eq).toBeLessThan(leg.high);

      // 1H dealing range is a separate HTF check — never mixed into the leg EQ.
      const h = t.htf;
      expect(h.zone).toBe(buy ? "discount" : "premium");
      const htfBadge = snap.validations!.find((x) => x.key === "htf_eq")!;
      expect(htfBadge.ok).toBe(true);
      expect(htfBadge.label).toContain(buy ? "discount" : "premium");
      const htfReason = snap.reasons.find((r) => r.title.startsWith("HTF context"))!;
      expect(htfReason.detail).toContain("HTF dealing range");
      const legBadge = snap.validations!.find((x) => x.key === "eq")!;
      expect(legBadge.label).toContain("Current-leg 50% EQ");
      const legReason = snap.reasons.find((r) => r.title === "Current-leg 50% EQ (pullback)")!;
      expect(legReason.detail).toContain("→");

      const eqMarker = snap.markers.find((m) => m.role === "eq");
      if (leg.pullbackTime === null) {
        expect(eqMarker).toBeUndefined();
        expect(legBadge.ok).toBe(false);
        expect(legReason.detail).toContain("No candle has pulled back");
      } else {
        expect(eqMarker).toBeDefined();
        expect(eqMarker!.time).toBe(leg.pullbackTime);
      }
      // A 50% EQ marker never sits on the sweep candle.
      expect(snap.markers.filter((m) => m.role === "eq").every((m) => m.time !== t.sweep.time)).toBe(true);
    }
  });

  it("puts the EQ marker on the pullback candle that retraces into the current leg's 50% EQ", () => {
    const eu = books.find((b) => b.pair === "EUR/USD")!;
    const base = pairs.find((p) => p.pair === "EUR/USD")!.setup!;
    const leg0 = base.trigger!.leg!;
    expect(leg0.pullbackTime).toBeNull();
    const m1 = eu.candles["1m"];
    const lastC = m1[m1.length - 1];
    // Wick down through the leg's 50% EQ, then close back inside the entry FVG (wicks never mitigate an FVG).
    const pull = {
      time: lastC.time + 60,
      open: lastC.close,
      high: lastC.close + 0.00002,
      low: leg0.eq - 0.00001,
      close: (base.entryLow + base.entryHigh) / 2,
      volume: 120,
    };
    const m1b = [...m1, pull];
    const byTf = {} as typeof eu.candles;
    for (const tf of TIMEFRAMES) byTf[tf] = aggregate(m1b, TF_MINUTES[tf]);
    const nowB = now + 60;
    const other = books.filter((b) => b.pair !== "EUR/USD");
    const res = scanMarket([{ ...eu, candles: byTf }, ...other], nowB).pairs.find((p) => p.pair === "EUR/USD")!;
    const plan = res.setup ?? res.rejected;
    expect(plan).toBeTruthy();
    expectValidPlan(plan!);
    const leg = plan!.trigger!.leg!;
    expect(leg.eq).toBeCloseTo(leg0.eq, 10);
    expect(leg.pullbackTime).toBe(pull.time);
    expect(leg.pullbackTime).not.toBe(plan!.trigger!.sweep.time);
    const snap = buildAlertSnapshot(plan!, m1b, nowB)!;
    const marker = snap.markers.find((m) => m.role === "eq")!;
    expect(marker.time).toBe(pull.time);
    expect(marker.label).toContain("Current-leg 50% EQ pullback");
    expect(marker.price).toBe(pull.low);
    expect(marker.onChart).toBe(true);
    expect(snap.candles.find((c) => c.time === marker.time)!.low).toBeLessThanOrEqual(leg.eq);
    expect(snap.validations!.find((v) => v.key === "eq")!.ok).toBe(true);
  });

  it("adds an SMT divergence marker only when SMT is evident for the setup", () => {
    const withSmt = setups.filter((s) => s.plan.trigger!.smt);
    const without = setups.filter((s) => !s.plan.trigger!.smt);
    expect(withSmt.length).toBeGreaterThan(0);
    expect(without.length).toBeGreaterThan(0);

    for (const { plan } of withSmt) {
      expect(plan.pair === "EUR/USD" || plan.pair === "GBP/USD").toBe(true);
      const sm = plan.trigger!.smt!;
      const snap = buildAlertSnapshot(plan, books.find((b) => b.pair === plan.pair)!.candles["1m"], now)!;
      expect(sm.direction).toBe(plan.direction);
      expect(["EUR/USD", "GBP/USD"]).toContain(sm.sweepingPair);
      expect(sm.sweepingPair).not.toBe(sm.laggingPair);
      expect(sm.thisIsLagging).toBe(plan.pair === sm.laggingPair);
      // The sweeping pair took out its level; the lagging pair stayed short of the level it failed to sweep.
      if (sm.kind === "low") {
        expect(sm.sweepExtreme!).toBeLessThan(sm.sweptLevel!);
        expect(sm.laggingExtreme!).toBeGreaterThanOrEqual(sm.heldLevel);
      } else {
        expect(sm.sweepExtreme!).toBeGreaterThan(sm.sweptLevel!);
        expect(sm.laggingExtreme!).toBeLessThanOrEqual(sm.heldLevel);
      }
      const marker = snap.markers.find((m) => m.role === "smt")!;
      expect(marker).toBeDefined();
      expect(marker.onChart).toBe(true);
      expect(marker.time).toBe(sm.candleTime);
      const bucket = sm.timeframe === "15m" ? 900 : 300;
      expect(marker.time).toBeGreaterThanOrEqual(sm.time);
      expect(marker.time).toBeLessThan(sm.time + bucket);
      expect(marker.detail).toContain(sm.laggingPair);
      expect(snap.validations!.some((v) => v.key === "smt")).toBe(true);
      const reason = snap.reasons.find((r) => r.title === "SMT divergence")!;
      expect(reason.detail).toContain(sm.sweepingPair);
      expect(reason.detail).toContain(sm.laggingPair);
      expect(reason.detail).toContain(plan.direction === "buy" ? "Bullish" : "Bearish");
      // The SMT candle that sits on the sweep candle is placed on the opposite side so labels don't collide.
      const sweep = snap.markers.find((m) => m.role === "sweep")!;
      if (sweep.time === marker.time) expect(marker.position).not.toBe(sweep.position);
    }

    for (const { plan } of without) {
      const snap = buildAlertSnapshot(plan, books.find((b) => b.pair === plan.pair)!.candles["1m"], now)!;
      expect(snap.markers.some((m) => m.role === "smt")).toBe(false);
      expect(snap.validations!.some((v) => v.key === "smt")).toBe(false);
      expect(snap.reasons.some((r) => r.title === "SMT divergence")).toBe(false);
    }
  });

  it("omits SMT and EQ annotations cleanly when the plan has none", () => {
    const base = setups.find((s) => s.plan.trigger!.smt)!.plan;
    const stripped: TradePlan = {
      ...base,
      trigger: {
        ...base.trigger!,
        smt: null,
        leg: null,
        htf: { ...base.trigger!.htf, eq: null, eqHigh: null, eqLow: null, zone: null, eqSource: null, eqTouchTime: null },
      },
    };
    const snap = buildAlertSnapshot(stripped, books.find((b) => b.pair === base.pair)!.candles["1m"], now)!;
    expect(snap.markers.map((m) => m.role)).not.toContain("smt");
    expect(snap.markers.map((m) => m.role)).not.toContain("eq");
    expect(snap.levels.some((l) => l.key === "eq")).toBe(false);
    expect(snap.validations).toEqual([]);
    expect(snap.markers.map((m) => m.n)).toEqual(snap.markers.map((_, i) => i + 1));
  });

  it("only attaches SMT that points the same way as the setup", () => {
    for (const { plan, scan } of setups) {
      if (plan.trigger!.smt) {
        expect(scan.smt).not.toBeNull();
        expect(scan.smt!.direction).toBe(plan.direction);
      }
    }
  });

  it("older plans without trigger details yield no snapshot but still produce reasons", () => {
    const { trigger: _t, ...legacy } = setups[0].plan;
    expect(buildAlertSnapshot(legacy as TradePlan, books[0].candles["1m"], now)).toBeNull();
    const reasons = buildReasons(legacy as TradePlan);
    expect(reasons.length).toBeGreaterThanOrEqual(5);
    expect(reasons.some((r) => r.title.includes("Targets"))).toBe(true);
  });
});


// ---------------------------------------------------------------------------------------------
// Live annotated chart: merge post-alert candles, dynamic 50% EQ pullback, trade status tracking
// ---------------------------------------------------------------------------------------------
describe("live alert chart", () => {
  const T0 = Date.UTC(2026, 11, 18, 9, 0, 0) / 1000;
  const bar = (i: number, o: number, h: number, l: number, c: number): Candle => ({ time: T0 + i * 60, open: o, high: h, low: l, close: c, volume: 1 });
  /** Flat candle at a price (never touches any level unless the price does). */
  const flat = (i: number, p: number): Candle => bar(i, p, p + 0.00005, p - 0.00005, p);
  const ALERT_I = 29;
  const live = { isLiveAlert: true, marketOpen: true, nowSec: T0 + 10_000 };

  /** BUY: entry 1.0800–1.0805, SL 1.0790, TP1 1.0830, TP2 1.0860, leg 50% EQ 1.0815 (alert fired awaiting pullback). */
  function buySnapshot(direction: Direction = "buy"): AlertSnapshot {
    const sgn = direction === "buy" ? 1 : -1;
    const at = (d: number) => 1.08 + sgn * d; // distance from the entry zone in price terms
    const candles = Array.from({ length: ALERT_I + 1 }, (_, i) => flat(i, at(0.002)));
    const lv = (key: AlertSnapshot["levels"][number]["key"], label: string, price: number, scope?: "leg") => ({ key, label, price, ...(scope ? { scope } : {}) });
    const lo = Math.min(at(0), at(0.0005));
    const hi = Math.max(at(0), at(0.0005));
    return {
      version: 1,
      capturedAt: T0 + ALERT_I * 60,
      pair: "EUR/USD",
      direction,
      timeframe: "1m",
      htfContext: [],
      candles,
      markers: [
        { n: 1, role: "sweep", label: "Liquidity sweep", detail: "d", time: T0 + 5 * 60, price: at(0.001), position: direction === "buy" ? "below" : "above", onChart: true },
        { n: 2, role: "cisd", label: "CISD trigger", detail: "d", time: T0 + 10 * 60, price: at(0.002), position: direction === "buy" ? "above" : "below", onChart: true },
        { n: 3, role: "entry", label: "Alert candle", detail: "d", time: T0 + ALERT_I * 60, price: at(0.002), position: direction === "buy" ? "above" : "below", onChart: true },
      ],
      levels: [
        lv("entry_high", "Entry zone high", hi),
        lv("entry_low", "Entry zone low", lo),
        lv("sl", "Protected SL", at(-0.001)),
        lv("partial", "Partial TP", at(0.003)),
        lv("runner", "DOL runner TP", at(0.006)),
        lv("eq", "Current-leg 50% EQ", at(0.0015), "leg"),
      ],
      zones: [{ key: "entry_fvg", label: "Entry FVG", top: hi, bottom: lo, startTime: T0 + 12 * 60, endTime: T0 + ALERT_I * 60 }],
      validations: [{ key: "eq", ok: false, label: "Current-leg 50% EQ 1.08150 · awaiting pullback", detail: "no pullback yet" }],
      reasons: [],
    };
  }
  const after = (i: number) => ALERT_I + i; // i-th candle after the alert

  it("merges only newer candles, sorted and de-duplicated, without losing trigger markers or mutating the stored snapshot", () => {
    const snap = buySnapshot();
    const before = JSON.stringify(snap);
    const feed = [
      flat(after(3), 1.082),
      flat(after(1), 1.082),
      flat(after(2), 1.082),
      flat(after(2), 1.0821), // duplicate time: last one wins, never twice
      flat(5, 1.0), // older than the alert: ignored
      flat(ALERT_I, 1.0), // the alert candle itself: ignored
      { ...flat(after(4), 1.082), high: Number.NaN },
    ];
    const merged = mergeLiveCandlesIntoSnapshot(snap, feed, live);
    expect(JSON.stringify(snap)).toBe(before);
    expect(merged.mode).toBe("live");
    expect(merged.candles.slice(0, ALERT_I + 1)).toEqual(snap.candles);
    const post = merged.candles.slice(ALERT_I + 1);
    expect(post.map((c) => c.time)).toEqual([T0 + after(1) * 60, T0 + after(2) * 60, T0 + after(3) * 60, T0 + after(4) * 60]);
    expect(new Set(merged.candles.map((c) => c.time)).size).toBe(merged.candles.length);
    expect(merged.barsAfterAlert).toBe(4);
    expect(merged.alertCandleTime).toBe(T0 + ALERT_I * 60);
    expect(merged.isLive).toBe(true);
    expect(merged.liveUpdatedAt).toBe(live.nowSec);
    // Trigger markers are all still there, numbered and on the chart.
    expect(merged.markers.slice(0, 3)).toEqual(snap.markers);
    expect(merged.levels).toEqual(snap.levels);
  });

  it("caps the drawn post-alert bars, flags closed markets as not live and leaves test alerts frozen", () => {
    const snap = buySnapshot();
    const feed = Array.from({ length: LIVE_MAX_POST_BARS + 60 }, (_, i) => flat(after(i + 1), 1.082));
    const merged = mergeLiveCandlesIntoSnapshot(snap, feed, live);
    expect(merged.candles.length).toBe(snap.candles.length + LIVE_MAX_POST_BARS);
    expect(merged.barsAfterAlert).toBe(LIVE_MAX_POST_BARS + 60);

    const closed = mergeLiveCandlesIntoSnapshot(snap, feed.slice(0, 3), { ...live, marketOpen: false });
    expect(closed.mode).toBe("live");
    expect(closed.isLive).toBe(false);
    expect(closed.candles.length).toBe(snap.candles.length + 3);

    // mode=snapshot equivalent for alerts that must never be merged (manual / historical test alerts).
    const frozen = mergeLiveCandlesIntoSnapshot(snap, feed, { ...live, isLiveAlert: false });
    expect(frozen.mode).toBe("snapshot");
    expect(frozen.isLive).toBe(false);
    expect(frozen.candles).toEqual(snap.candles);
    expect(frozen.tradeStatus).toBeUndefined();
    // The stored (At alert) snapshot has no live fields at all.
    expect(snap.mode).toBeUndefined();
    expect(snap.tradeStatus).toBeUndefined();
  });

  for (const direction of ["buy", "sell"] as const) {
    const sgn = direction === "buy" ? 1 : -1;
    const px = (d: number) => 1.08 + sgn * d;
    // Wick towards the entry zone from the far side (BUY: dips, SELL: spikes).
    const wick = (i: number, reach: number): Candle =>
      direction === "buy" ? bar(i, px(0.002), px(0.002) + 0.00005, reach, px(0.002)) : bar(i, px(0.002), reach, px(0.002) - 0.00005, px(0.002));

    it("detects the current-leg 50% EQ pullback after the alert (" + direction + ")", () => {
      const snap = buySnapshot(direction);
      expect(snap.markers.some((m) => m.role === "eq")).toBe(false);
      // Price stays above the EQ: still awaiting.
      const none = mergeLiveCandlesIntoSnapshot(snap, [flat(after(1), px(0.002)), flat(after(2), px(0.0018))], live);
      expect(none.markers.some((m) => m.role === "eq")).toBe(false);
      expect(none.validations!.find((v) => v.key === "eq")!.ok).toBe(false);
      expect(none.validations!.find((v) => v.key === "eq")!.label).toContain("awaiting pullback");

      // A later candle retraces to the 50% EQ (1.0815 for BUY).
      const pullbackCandle = wick(after(3), px(0.0015));
      const merged = mergeLiveCandlesIntoSnapshot(snap, [flat(after(1), px(0.002)), flat(after(2), px(0.0018)), pullbackCandle, flat(after(4), px(0.0019))], live);
      const eq = merged.markers.filter((m) => m.role === "eq");
      expect(eq).toHaveLength(1);
      expect(eq[0].time).toBe(pullbackCandle.time);
      expect(eq[0].onChart).toBe(true);
      expect(eq[0].position).toBe(direction === "buy" ? "below" : "above");
      expect(eq[0].n).toBe(snap.markers.length + 1);
      const v = merged.validations!.find((x) => x.key === "eq")!;
      expect(v.ok).toBe(true);
      expect(v.label).toContain("pullback ✓");
      expect(v.label).not.toContain("awaiting");
      expect(merged.validations!.filter((x) => x.key === "eq")).toHaveLength(1);
      // Original trigger markers untouched; numbering stays consecutive.
      expect(merged.markers.map((m) => m.n)).toEqual(merged.markers.map((_, i) => i + 1));
    });

    it("progresses awaiting_entry -> in_trade -> tp1_hit -> tp2_hit (" + direction + ")", () => {
      const snap = buySnapshot(direction);
      const status = (extra: Candle[]) => mergeLiveCandlesIntoSnapshot(snap, extra, live).tradeStatus!;
      const wait = flat(after(1), px(0.002));
      expect(status([]).state).toBe("awaiting_entry");
      expect(status([wait]).label).toBe("Awaiting entry / pullback");

      // Tag the entry zone with a candle that closes back with the trade (bullish for BUY / bearish for SELL).
      const tag: Candle = direction === "buy" ? bar(after(2), px(0.0006), px(0.0008), px(0.0002), px(0.0007)) : bar(after(2), px(0.0006), px(0.0002), px(0.0008), px(0.0007));
      // ...but closing against the trade means targets are not counted on the entry candle itself.
      const inTrade = status([wait, tag]);
      expect(inTrade.state).toBe("in_trade");
      expect(inTrade.label).toBe("In trade — active");
      expect(inTrade.entryHitAt).toBe(tag.time);
      const merged = mergeLiveCandlesIntoSnapshot(snap, [wait, tag], live);
      expect(merged.markers.find((m) => m.label === "Entry filled")).toBeTruthy();

      const tp1 = wick(after(3), px(0.003));
      const tp1Candle: Candle = direction === "buy" ? { ...tp1, low: px(0.0012), high: px(0.0031), close: px(0.0029), open: px(0.0012) } : { ...tp1, high: px(0.0012), low: px(0.0031), close: px(0.0029), open: px(0.0012) };
      const s1 = status([wait, tag, tp1Candle]);
      expect(s1.state).toBe("tp1_hit");
      expect(s1.label).toBe("TP1 hit — runner active");
      expect(s1.tp1HitAt).toBe(tp1Candle.time);

      const tp2Candle: Candle = direction === "buy" ? bar(after(4), px(0.003), px(0.0062), px(0.0029), px(0.006)) : bar(after(4), px(0.003), px(0.0029), px(0.0062), px(0.006));
      const s2 = mergeLiveCandlesIntoSnapshot(snap, [wait, tag, tp1Candle, tp2Candle], live);
      expect(s2.tradeStatus!.state).toBe("tp2_hit");
      expect(s2.tradeStatus!.label).toBe("TP2 DOL hit");
      expect(s2.tradeStatus!.outcomeAt).toBe(tp2Candle.time);
      expect(s2.tradeStatus!.outcomePrice).toBeCloseTo(px(0.006), 8);
      const labels = s2.markers.filter((m) => m.role === "outcome").map((m) => m.label);
      expect(labels).toEqual(["Entry filled", "TP1 hit", "TP2 DOL hit"]);
    });

    it("reports sl_hit after entry and conservatively treats SL + target on one candle as a stop (" + direction + ")", () => {
      const snap = buySnapshot(direction);
      const tag: Candle = direction === "buy" ? bar(after(1), px(0.0006), px(0.0008), px(0.0002), px(0.0007)) : bar(after(1), px(0.0006), px(0.0002), px(0.0008), px(0.0007));
      const slCandle: Candle = direction === "buy" ? bar(after(2), px(0.0004), px(0.0005), px(-0.0011), px(-0.0008)) : bar(after(2), px(0.0004), px(-0.0011), px(0.0005), px(-0.0008));
      const m = mergeLiveCandlesIntoSnapshot(snap, [tag, slCandle], live);
      expect(m.tradeStatus!.state).toBe("sl_hit");
      expect(m.tradeStatus!.label).toBe("SL hit");
      expect(m.tradeStatus!.outcomeAt).toBe(slCandle.time);
      expect(m.tradeStatus!.outcomePrice).toBeCloseTo(px(-0.001), 8);
      expect(m.markers.filter((x) => x.role === "outcome").map((x) => x.label)).toEqual(["Entry filled", "SL hit"]);

      // Candle that spans both the stop and TP1 after entry: stop first.
      const wild: Candle = direction === "buy" ? bar(after(2), px(0.002), px(0.0035), px(-0.0012), px(0.001)) : bar(after(2), px(0.002), px(-0.0012), px(0.0035), px(0.001));
      expect(mergeLiveCandlesIntoSnapshot(snap, [tag, wild], live).tradeStatus!.state).toBe("sl_hit");
    });

    it("invalidates when the SL level trades before the entry zone is tagged cleanly (" + direction + ")", () => {
      const snap = buySnapshot(direction);
      const plan = {
        direction,
        entryLow: snap.levels.find((l) => l.key === "entry_low")!.price,
        entryHigh: snap.levels.find((l) => l.key === "entry_high")!.price,
        stop: snap.levels.find((l) => l.key === "sl")!.price,
        partial: snap.levels.find((l) => l.key === "partial")!.price,
        dol: snap.levels.find((l) => l.key === "runner")!.price,
      };
      const crash: Candle = direction === "buy" ? bar(after(1), px(0.002), px(0.002), px(-0.0012), px(-0.001)) : bar(after(1), px(0.002), px(-0.0012), px(0.002), px(-0.001));
      const p = computeTradeProgress("EUR/USD", plan, [crash]);
      expect(p.status.state).toBe("invalidated");
      expect(p.status.outcomeAt).toBe(crash.time);
      expect(p.events.map((e) => e.kind)).toEqual(["invalidated"]);
      expect(mergeLiveCandlesIntoSnapshot(snap, [crash], live).tradeStatus!.state).toBe("invalidated");
    });
  }

  it("extends the entry FVG box until price tags it", () => {
    const snap = buySnapshot();
    const tag = bar(after(3), 1.0806, 1.0808, 1.0802, 1.0807);
    const m = mergeLiveCandlesIntoSnapshot(snap, [flat(after(1), 1.082), flat(after(2), 1.082), tag, flat(after(4), 1.0809)], live);
    expect(m.zones.find((z) => z.key === "entry_fvg")!.endTime).toBe(tag.time);
    const waiting = mergeLiveCandlesIntoSnapshot(snap, [flat(after(1), 1.082), flat(after(2), 1.082)], live);
    expect(waiting.zones.find((z) => z.key === "entry_fvg")!.endTime).toBe(T0 + after(2) * 60);
  });
});
