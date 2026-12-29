import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { computeEntryRange, formatHeadsUp, formatPlan, scanMarket, type PairCandles } from "../src/mmxm/engine";
import { sliceBooksAt } from "../src/mmxm/backscan";
import { buildReplayBooks } from "../src/mmxm/replay";
import { headsUpKey, headsUpMoveKey, moveKey, passesOption2Gate, shouldEmitAlert, shouldEmitHeadsUp, type HeadsUpRecord } from "../server/scanner";
import type { AlertRecord, Candle, HeadsUp, Pair, Timeframe, TradePlan } from "../src/mmxm/types";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function loadBook(pair: Pair, file: string): PairCandles {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  return { pair, source: "LIVE", sourceLabel: "local", marketOpen: true, candles: j.candles as Record<Timeframe, Candle[]> };
}

const DEC = "/workspace/mmxm-dec-backtest";
const haveDec = fs.existsSync(DEC + "/books_EURUSD.json") && fs.existsSync(DEC + "/books_GBPUSD.json");

function decBooks(): PairCandles[] {
  return [loadBook("EUR/USD", DEC + "/books_EURUSD.json"), loadBook("GBP/USD", DEC + "/books_GBPUSD.json")];
}

function scanAt(books: PairCandles[], iso: string, pair: Pair) {
  const t = at(iso);
  const sliced = sliceBooksAt(books, t);
  const scan = scanMarket(sliced, t + 60).pairs.find((p) => p.pair === pair)!;
  return { scan, candles1m: sliced.find((b) => b.pair === pair)!.candles["1m"], nowSec: t + 60 };
}

function huRecord(h: HeadsUp, createdAt: number): HeadsUpRecord {
  return {
    id: h.id,
    key: headsUpKey(h),
    moveKey: headsUpMoveKey(h),
    createdAt,
    pair: h.pair,
    direction: h.direction,
    irlSweepTime: h.irlSweepTime,
    telegram: "sent",
    message: "",
  };
}

function alertOf(plan: TradePlan, createdAt: number): AlertRecord {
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
  };
}

describe("Acceptable entry range and 1:2 target", () => {
  // 28 Dec 07:09 EUR/USD SELL: entry 1.06906–1.06910, SL 1.06964, partial 1.06867, DOL 1.06727
  const sell = {
    direction: "sell" as const,
    entryLow: 1.06906,
    entryHigh: 1.0691,
    entry: 1.06908,
    stop: 1.06964,
    partial: 1.06867,
    dol: 1.06727,
  };
  const buy = {
    direction: "buy" as const,
    entryLow: 1.0891,
    entryHigh: 1.0893,
    entry: 1.0892,
    stop: 1.0887,
    partial: 1.0905,
    dol: 1.0925,
  };

  const rr = (dir: "buy" | "sell", entry: number, stop: number, target: number) =>
    dir === "buy" ? (target - entry) / (entry - stop) : (entry - target) / (stop - entry);

  it("SELL: extends the range down to the 1:2 limit, never past Partial TP1, never above SL", () => {
    const r = computeEntryRange(sell);
    expect(r.limit1to2).toBeCloseTo((sell.dol + 2 * sell.stop) / 3, 10);
    expect(r.acceptableEntryHigh).toBeCloseTo(sell.entryHigh, 10);
    expect(r.acceptableEntryLow).toBeCloseTo(Math.min(sell.entryLow, Math.max(r.limit1to2, sell.partial)), 10);
    expect(r.doNotChasePrice).toBeCloseTo(r.acceptableEntryLow, 10);
    expect(r.acceptableEntryLow).toBeLessThanOrEqual(sell.entryLow);
    expect(r.acceptableEntryLow).toBeGreaterThanOrEqual(sell.partial - 1e-12);
    expect(r.acceptableEntryLow).toBeLessThan(sell.stop);
    expect(rr("sell", r.doNotChasePrice, sell.stop, sell.dol)).toBeGreaterThanOrEqual(2 - 1e-9);
    expect(r.target2R).toBeCloseTo(sell.entry - 2 * (sell.stop - sell.entry), 10);
    expect(rr("sell", sell.entry, sell.stop, r.target2R)).toBeCloseTo(2, 9);
  });

  it("BUY: extends the range up to the 1:2 limit, never past Partial TP1, never below SL", () => {
    const r = computeEntryRange(buy);
    expect(r.limit1to2).toBeCloseTo((buy.dol + 2 * buy.stop) / 3, 10);
    expect(r.acceptableEntryLow).toBeCloseTo(buy.entryLow, 10);
    expect(r.acceptableEntryHigh).toBeCloseTo(Math.max(buy.entryHigh, Math.min(r.limit1to2, buy.partial)), 10);
    expect(r.doNotChasePrice).toBeCloseTo(r.acceptableEntryHigh, 10);
    expect(r.acceptableEntryHigh).toBeGreaterThanOrEqual(buy.entryHigh);
    expect(r.acceptableEntryHigh).toBeLessThanOrEqual(buy.partial + 1e-12);
    expect(r.acceptableEntryHigh).toBeGreaterThan(buy.stop);
    expect(rr("buy", r.doNotChasePrice, buy.stop, buy.dol)).toBeGreaterThanOrEqual(2 - 1e-9);
    expect(r.target2R).toBeCloseTo(buy.entry + 2 * (buy.entry - buy.stop), 10);
    expect(rr("buy", buy.entry, buy.stop, r.target2R)).toBeCloseTo(2, 9);
  });

  it("caps the chase at Partial TP1 when the 1:2 limit lies beyond it", () => {
    // DOL only ~2.2R away, so the 1:2 limit sits below Partial TP1 for this SELL.
    const tight = { ...sell, partial: 1.0690, dol: 1.0670 };
    const r = computeEntryRange(tight);
    expect(r.limit1to2).toBeLessThan(tight.partial);
    expect(r.acceptableEntryLow).toBeCloseTo(tight.partial, 10);
  });

  it("never shrinks the range inside the ideal 1m FVG zone", () => {
    // 1:2 limit is worse than the zone edge is not possible here; force limit beyond partial and beyond zone.
    const r = computeEntryRange({ ...buy, dol: 1.0896 });
    expect(r.acceptableEntryHigh).toBeGreaterThanOrEqual(buy.entryHigh);
  });

  it("formatPlan shows ideal entry, acceptable range, SL, then TP (1:2 Target) as the main target", () => {
    const plan: TradePlan = {
      id: "x",
      pair: "EUR/USD",
      grade: "A+",
      cisdMode: "standard",
      session: "London",
      ...sell,
      rr: 3.26,
      partialRr: 0.74,
      rrOk: true,
      rejectedReason: null,
      triggerTime: 0,
      notes: [],
    };
    const lines = formatPlan(plan).split("\n");
    expect(lines[0]).toBe("MMXM SELL A+ | EUR/USD");
    const iIdeal = lines.findIndex((l) => l.startsWith("Ideal Entry (1m FVG): 1.06906 – 1.06910"));
    const iAcc = lines.findIndex((l) => l.startsWith("Acceptable Entry (≥1:2 RR): 1.06885 – 1.06910 (don't chase past 1.06885)"));
    const iSl = lines.indexOf("Protected SL: 1.06964");
    const iTp = lines.indexOf("TP (1:2 Target): 1.06796");
    const iPartial = lines.indexOf("Partial TP (context): 1.06867");
    const iDol = lines.indexOf("DOL Runner (context): 1.06727");
    expect(iIdeal).toBeGreaterThan(0);
    expect(iAcc).toBe(iIdeal + 1);
    expect(iSl).toBe(iAcc + 1);
    expect(iTp).toBe(iSl + 1);
    expect(iPartial).toBe(iTp + 1);
    expect(iDol).toBe(iPartial + 1);
    expect(lines.some((l) => l.startsWith("Entry: "))).toBe(false);
  });
});

describe("Pre-entry heads-up", () => {
  it.skipIf(!haveDec)("detects the armed stage before the 1m entry (1 Dec EUR/USD BUY 06:37, Option 2 setup)", () => {
    const books = decBooks();
    const before = scanAt(books, "2026-12-01T06:24:00Z", "EUR/USD");
    expect(before.scan.setup).toBeNull();
    expect(before.scan.headsUp).toBeTruthy();
    const h = before.scan.headsUp!;
    expect(h.pair).toBe("EUR/USD");
    expect(h.direction).toBe("buy");
    expect(h.session).toBe("Asia");
    expect(h.irlSweepTime).toBeLessThanOrEqual(before.nowSec);

    const entry = scanAt(books, "2026-12-01T06:37:00Z", "EUR/USD");
    expect(entry.scan.setup?.rrOk).toBe(true);
    // The entry has both Option 2 conditions, but the live gate suppresses it because it is Asia.
    expect(passesOption2Gate(entry.scan.setup!)).toBe(false);
    expect(passesOption2Gate({ ...entry.scan.setup!, session: "London" })).toBe(true);
    // Full 1m setup on this scan: no heads-up alongside it.
    expect(entry.scan.headsUp ?? null).toBeNull();
    // Same 1H move, so the earlier heads-up is tied to the later trade alert.
    expect(headsUpMoveKey(h)).toBe(moveKey(entry.scan.setup!));
  });

  it.skipIf(!haveDec)("Option 2: no heads-up before the 28 Dec EUR/USD SELLs (07:09 and 01:14) that lack 15m Turtle Soup", () => {
    const books = decBooks();
    for (const [beforeIso, entryIso] of [
      ["2026-12-28T07:00:00Z", "2026-12-28T07:09:00Z"],
      ["2026-12-28T01:10:00Z", "2026-12-28T01:14:00Z"],
    ]) {
      const entry = scanAt(books, entryIso, "EUR/USD");
      expect(entry.scan.setup?.rrOk).toBe(true);
      expect(passesOption2Gate(entry.scan.setup!)).toBe(false);
      const before = scanAt(books, beforeIso, "EUR/USD");
      expect(before.scan.setup).toBeNull();
      expect(before.scan.headsUp ?? null).toBeNull();
    }
  });

  it.skipIf(!haveDec)("suppresses the heads-up on the entry bar (1 Dec EUR/USD BUY 06:37)", () => {
    const books = decBooks();
    const before = scanAt(books, "2026-12-01T06:30:00Z", "EUR/USD");
    expect(before.scan.setup).toBeNull();
    expect(before.scan.headsUp?.direction).toBe("buy");
    const entry = scanAt(books, "2026-12-01T06:37:00Z", "EUR/USD");
    expect(entry.scan.setup?.rrOk).toBe(true);
    expect(entry.scan.headsUp ?? null).toBeNull();
  });

  it("formats the heads-up so it is clearly not an entry", () => {
    const h: HeadsUp = {
      id: "headsup|EUR/USD|sell|1|2|3",
      pair: "EUR/USD",
      direction: "sell",
      session: "London",
      biasNote: "1H order-flow CISD",
      h1SweepTime: 1,
      h1CisdTime: 2,
      dol: 1.06727,
      irlSweepLevel: 1.06938,
      irlSweepPrice: 1.06955,
      irlSweepTime: 3,
      price: 1.0693,
    };
    const msg = formatHeadsUp(h);
    expect(msg.split("\n")[0]).toBe("👀 MMXM HEADS-UP | EUR/USD SELL");
    expect(msg).toContain("Session: London");
    expect(msg).toContain("1H bias: SELL (1H order-flow CISD)");
    expect(msg).toContain("DOL target: 1.06727");
    expect(msg).toContain("IRL sweep: 1.06938");
    expect(msg).toContain("Waiting for 1m CISD + 50% EQ pullback into 1m FVG — do not enter yet");
    expect(msg).toContain("https://mmxm-alert-dashboard.onrender.com");
    expect(msg).not.toContain("Protected SL");
  });

  const base: HeadsUp = {
    id: "headsup|EUR/USD|sell|100|200|300",
    pair: "EUR/USD",
    direction: "sell",
    session: "London",
    biasNote: "1H order-flow CISD",
    h1SweepTime: 100,
    h1CisdTime: 200,
    dol: 1.06727,
    irlSweepLevel: 1.06938,
    irlSweepPrice: 1.06955,
    irlSweepTime: 300,
    price: 1.0693,
  };
  const T = at("2026-12-28T07:00:00Z");

  it("fires once, then suppresses the same heads-up and the same 1H move", () => {
    expect(shouldEmitHeadsUp(base, [], [], T, [], null)).toEqual({ ok: true });
    const sent = [huRecord(base, T)];
    expect(shouldEmitHeadsUp(base, sent, [], T + 60, [], null)).toEqual({ ok: false, reason: "already_sent" });
    const laterSweep = { ...base, id: "headsup|EUR/USD|sell|100|200|900", irlSweepTime: 900 };
    expect(shouldEmitHeadsUp(laterSweep, sent, [], T + 120, [], null)).toEqual({ ok: false, reason: "same_move" });
  });

  it("applies a 45-minute cooldown per pair + direction across different 1H moves", () => {
    const sent = [huRecord(base, T)];
    const otherMove = { ...base, id: "headsup|EUR/USD|sell|500|600|700", h1SweepTime: 500, h1CisdTime: 600, irlSweepTime: 700 };
    expect(shouldEmitHeadsUp(otherMove, sent, [], T + 30 * 60, [], null)).toEqual({ ok: false, reason: "cooldown" });
    expect(shouldEmitHeadsUp(otherMove, sent, [], T + 46 * 60, [], null)).toEqual({ ok: true });
    const otherPair = { ...otherMove, id: "g", pair: "GBP/USD" as const };
    expect(shouldEmitHeadsUp(otherPair, sent, [], T + 60, [], null)).toEqual({ ok: true });
  });

  it("is suppressed when the full 1m setup is on the same scan", () => {
    const plan = { rrOk: true } as TradePlan;
    expect(shouldEmitHeadsUp(base, [], [], T, [], plan)).toEqual({ ok: false, reason: "full_setup" });
  });

  it.skipIf(!haveDec)("is suppressed while an earlier real trade on the same pair + direction is unresolved", () => {
    const books = decBooks();
    const entry = scanAt(books, "2026-12-28T01:14:00Z", "EUR/USD");
    const plan = entry.scan.setup!;
    // 28 Dec 01:52 heads-up passes the Option 2 gate (the old 01:24 heads-up led to a non-Option-2 setup).
    const later = scanAt(books, "2026-12-28T01:52:00Z", "EUR/USD");
    expect(later.scan.headsUp).toBeTruthy();
    // Different 1H move key, so only the active-trade rule can block it. Evaluated at 01:24 (as before),
    // while the 01:14 trade is still unresolved.
    const h: HeadsUp = { ...later.scan.headsUp!, h1SweepTime: 11, h1CisdTime: 12 };
    const at0124 = scanAt(books, "2026-12-28T01:24:00Z", "EUR/USD");
    expect(shouldEmitHeadsUp(h, [], [alertOf(plan, entry.nowSec)], at0124.nowSec, at0124.candles1m, null)).toEqual({
      ok: false,
      reason: "active_setup",
    });
  });

  it.skipIf(!haveDec)("is suppressed after the real trade alert for the same 1H move already went out", () => {
    const books = decBooks();
    const entry = scanAt(books, "2026-12-28T07:09:00Z", "EUR/USD");
    const plan = entry.scan.setup!;
    // 28 Dec 07:47 heads-up passes the Option 2 gate (the old 07:40 heads-up is no longer produced).
    const after = scanAt(books, "2026-12-28T07:47:00Z", "EUR/USD");
    expect(after.scan.headsUp).toBeTruthy();
    const h = after.scan.headsUp!;
    expect(headsUpMoveKey(h)).toBe(moveKey(plan));
    const res = shouldEmitHeadsUp(h, [], [alertOf(plan, entry.nowSec)], after.nowSec, after.candles1m, null);
    expect(res.ok).toBe(false);
    expect(["entry_already_alerted", "active_setup"]).toContain(res.reason);
  });

  it.skipIf(!haveDec)("a heads-up never blocks the real 1m entry alert that follows", () => {
    const books = decBooks();
    const before = scanAt(books, "2026-12-01T06:24:00Z", "EUR/USD");
    const h = before.scan.headsUp!;
    const sentHeadsUp = huRecord(h, before.nowSec);
    expect(sentHeadsUp.pair).toBe("EUR/USD");
    const entry = scanAt(books, "2026-12-01T06:37:00Z", "EUR/USD");
    // Heads-ups live in their own store and are never passed as alerts, so the real alert is free to send.
    expect(shouldEmitAlert(entry.scan.setup!, [], entry.nowSec, entry.candles1m)).toEqual({ ok: true });
  });
});

describe("heads-up stays off replay data path sanity", () => {
  it("replay books scan without throwing and never attach a heads-up next to a setup", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const replay = buildReplayBooks(nowSec);
    const books: PairCandles[] = (Object.keys(replay) as Pair[]).map((pair) => ({
      pair,
      source: "DEMO",
      sourceLabel: "Replay / Demo Data",
      marketOpen: false,
      candles: replay[pair].byTf,
    }));
    for (const s of scanMarket(books, nowSec).pairs) {
      if (s.setup || s.rejected) expect(s.headsUp ?? null).toBeNull();
    }
  });
});
