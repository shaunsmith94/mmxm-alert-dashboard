import { describe, expect, it } from "vitest";
import { shouldEmitAlert } from "../server/scanner";
import { findBlockingActiveSetup, isSetupUnresolved, sameDolLevel } from "../src/mmxm/dedup";
import type { AlertRecord, Candle, TradePlan } from "../src/mmxm/types";

// 18 Dec 2026 07:28 GMT
const T0 = Math.floor(Date.parse("2026-12-18T07:28:00Z") / 1000);

function bar(time: number, open: number, high: number, low: number, close: number): Candle {
  return { time, open, high, low, close, volume: 100 };
}

/** EUR/USD SELL plan modelled on 18 Dec 07:28: SL 1.07307, DOL 1.06839. */
function sellPlan(over: Partial<TradePlan> = {}, h1SweepTime = 1000, h1CisdTime = 2000): TradePlan {
  return {
    id: "EUR/USD|sell|standard|" + (over.triggerTime ?? T0),
    pair: "EUR/USD",
    direction: "sell",
    grade: "A+",
    cisdMode: "standard",
    session: "London",
    entryLow: 1.0716,
    entryHigh: 1.0719,
    entry: 1.07171,
    stop: 1.07307,
    partial: 1.0709,
    dol: 1.06839,
    rr: 2.46,
    rrOk: true,
    rejectedReason: null,
    triggerTime: T0,
    notes: ["1H order-flow CISD"],
    trigger: {
      timeframe: "1m",
      sweep: { time: T0 - 600, price: 1.0725, level: 1.0724, kind: "high", erl: true },
      deliverySeries: null,
      cisd: { time: T0, close: 1.0716, level: 1.0718, mode: "standard" },
      protectedSwing: 1.0725,
      smt: null,
      fvg: null,
      htf: {
        bias: "sell",
        h1SweepTime,
        h1SweepPrice: 1.0735,
        h1CisdTime,
        h1CisdLevel: 1.0722,
        eqHigh: 1.074,
        eqLow: 1.0684,
        eq: 1.0712,
        zone: "premium",
        dealingPrice: 1.0718,
        m15Note: null,
        eqSource: "1H",
        eqTouchTime: T0 - 300,
      },
    } as unknown as TradePlan["trigger"],
    ...over,
  };
}

function alertOf(plan: TradePlan, createdAt: number, extra: Partial<AlertRecord> = {}): AlertRecord {
  return {
    id: plan.id,
    createdAt,
    pair: plan.pair,
    direction: plan.direction,
    grade: plan.grade,
    cisdMode: plan.cisdMode,
    session: plan.session,
    message: "",
    telegram: "sent",
    setup: plan,
    ...extra,
  };
}

/** Price drifts between SL 1.07307 and DOL 1.06839 — trade stays open. */
function openPath(from: number, minutes: number): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i <= minutes; i++) {
    const t = from + i * 60;
    out.push(bar(t, 1.0715, 1.0721, 1.0705, 1.0712));
  }
  return out;
}

describe("Active-setup / same-DOL dedup (18 Dec duplicate case)", () => {
  const first = sellPlan();
  const existing = [alertOf(first, T0)];
  // 45 minutes later, 08:13: the 08:00 1H bar changed the 1H model anchors/label.
  const later = T0 + 45 * 60;
  const second = sellPlan(
    { id: "EUR/USD|sell|standard|" + later, triggerTime: later, stop: 1.07307, dol: 1.06839, notes: ["1H ERL sweep + CISD"] },
    3000,
    3600,
  );

  it("suppresses a second SELL 45m later with a changed 1H label while the first is still open", () => {
    const candles = openPath(T0, 60);
    expect(shouldEmitAlert(second, existing, later, candles)).toEqual({ ok: false, reason: "active_setup" });
  });

  it("suppresses when the second targets the same DOL within 2 pips", () => {
    const candles = openPath(T0, 60);
    const near = { ...second, dol: 1.06839 + 0.00015 };
    expect(sameDolLevel(first.dol, near.dol)).toBe(true);
    expect(shouldEmitAlert(near, existing, later, candles)).toEqual({ ok: false, reason: "active_setup" });
  });

  it("still suppresses after Partial TP1 if DOL TP2 and SL are untouched", () => {
    const candles = openPath(T0, 60);
    candles[10] = bar(T0 + 600, 1.0712, 1.0713, 1.0708, 1.0709); // tags partial 1.0709 only
    expect(isSetupUnresolved(first, candles, T0, later)).toBe(true);
    expect(shouldEmitAlert(second, existing, later, candles)).toEqual({ ok: false, reason: "active_setup" });
  });

  it("still suppresses while the earlier limit is unfilled and not invalidated", () => {
    const candles: Candle[] = [];
    for (let i = 0; i <= 60; i++) candles.push(bar(T0 + i * 60, 1.0705, 1.0712, 1.0700, 1.0706)); // never reaches entry 1.0716–1.0719, never SL
    expect(isSetupUnresolved(first, candles, T0, later)).toBe(true);
    expect(shouldEmitAlert(second, existing, later, candles)).toEqual({ ok: false, reason: "active_setup" });
  });

  it("allows a fresh move once the earlier setup hit DOL TP2", () => {
    const candles = openPath(T0, 60);
    candles[20] = bar(T0 + 1200, 1.0695, 1.0696, 1.06835, 1.0685); // DOL 1.06839 traded
    expect(isSetupUnresolved(first, candles, T0, later)).toBe(false);
    expect(shouldEmitAlert(second, existing, later, candles)).toEqual({ ok: true });
  });

  it("allows a fresh move once the earlier setup hit SL", () => {
    const candles = openPath(T0, 60);
    candles[15] = bar(T0 + 900, 1.0718, 1.0731, 1.0717, 1.0729); // SL 1.07307 traded
    expect(isSetupUnresolved(first, candles, T0, later)).toBe(false);
    expect(shouldEmitAlert(second, existing, later, candles)).toEqual({ ok: true });
  });

  it("treats an unfilled limit whose SL traded first as resolved (invalidated)", () => {
    const candles: Candle[] = [];
    for (let i = 0; i <= 60; i++) candles.push(bar(T0 + i * 60, 1.0725, 1.0728, 1.0722, 1.0726)); // above entry zone, below SL
    candles[5] = bar(T0 + 300, 1.0726, 1.0732, 1.0725, 1.0730); // SL before any entry
    expect(isSetupUnresolved(first, candles, T0, later)).toBe(false);
  });

  it("does not block the opposite direction or the other pair", () => {
    const candles = openPath(T0, 60);
    const buy = { ...second, id: "EUR/USD|buy|x", direction: "buy" as const, stop: 1.0690, dol: 1.0740 };
    expect(shouldEmitAlert(buy, existing, later, candles)).toEqual({ ok: true });
    const gbp = { ...second, id: "GBP/USD|sell|x", pair: "GBP/USD" as const };
    expect(shouldEmitAlert(gbp, existing, later, candles)).toEqual({ ok: true });
  });

  it("ignores test alerts as active setups", () => {
    const candles = openPath(T0, 60);
    const testAlert = alertOf({ ...first, id: "test-plan" }, T0, { id: "test-123", telegram: "test" });
    expect(shouldEmitAlert(second, [testAlert], later, candles)).toEqual({ ok: true });
  });

  it("keeps the 45m cooldown and same-1H-model guards", () => {
    const candles = openPath(T0, 60);
    candles[20] = bar(T0 + 1200, 1.0695, 1.0696, 1.06835, 1.0685); // first resolved
    const soon = T0 + 30 * 60;
    expect(shouldEmitAlert(second, existing, soon, candles)).toEqual({ ok: false, reason: "cooldown" });
    const sameModel = sellPlan({ id: "EUR/USD|sell|other", triggerTime: later });
    expect(shouldEmitAlert(sameModel, existing, later, candles)).toEqual({ ok: false, reason: "same_1h_model" });
  });

  it("blocks stacked same-DOL BUYs (01 Dec GBP/USD) while an earlier one is open", () => {
    const t = Math.floor(Date.parse("2026-12-01T01:44:00Z") / 1000);
    const mk = (id: string, trig: number, sweep: number): TradePlan => ({
      ...sellPlan(),
      id,
      pair: "GBP/USD",
      direction: "buy",
      entryLow: 1.3044,
      entryHigh: 1.3048,
      entry: 1.3046,
      stop: 1.3041,
      partial: 1.3056,
      dol: 1.30924,
      triggerTime: trig,
      trigger: { ...sellPlan().trigger!, htf: { ...sellPlan().trigger!.htf, bias: "buy", h1SweepTime: sweep, h1CisdTime: sweep + 3600 } },
    });
    const a1 = mk("g1", t, 100);
    const a2 = mk("g2", t + 6 * 3600 + 10 * 60, 200);
    const a3 = mk("g3", t + 8 * 3600 + 20 * 60, 300);
    const candles: Candle[] = [];
    for (let i = 0; i <= 9 * 60; i++) candles.push(bar(t + i * 60, 1.305, 1.306, 1.3045, 1.3052));
    const prior = [alertOf(a1, t)];
    expect(shouldEmitAlert(a2, prior, a2.triggerTime, candles)).toEqual({ ok: false, reason: "active_setup" });
    prior.push(alertOf(a2, a2.triggerTime));
    // a2 was suppressed, so only a1 is recorded; a3 is still blocked by a1.
    expect(findBlockingActiveSetup(a3, prior.map((a) => ({ ...a, test: false })), candles, a3.triggerTime).blockingAlertId).toBe("g1");
  });
});
