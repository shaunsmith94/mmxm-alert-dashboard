import { describe, expect, it } from "vitest";
import { isChoppyWindow } from "../src/mmxm/analyze";
import { detectStandardCisd, findPostCisdIrlSweep } from "../src/mmxm/cisd";
import { h1SweepInto4hFvg, scanMarket, scanPair, type PairCandles } from "../src/mmxm/engine";
import { buildReplayBooks, buildReplaySellBook } from "../src/mmxm/replay";
import { detectSmt } from "../src/mmxm/smt";
import { buildAlertSnapshot } from "../src/mmxm/snapshot";
import { detectSwings } from "../src/mmxm/swings";
import { PAIRS, type AlertRecord, type Candle, type Pair, type TradePlan } from "../src/mmxm/types";
import { shouldEmitAlert } from "../server/scanner";

function bar(i: number, o: number, h: number, l: number, c: number, stepSec = 60): Candle {
  return { time: 1_700_000_000 + i * stepSec, open: o, high: h, low: l, close: c, volume: 100 };
}

function makeBook(pair: Pair, now: number): PairCandles {
  const replay = buildReplayBooks(now);
  return {
    pair,
    source: "LIVE",
    sourceLabel: "test",
    marketOpen: true,
    candles: structuredClone(replay[pair].byTf),
  };
}

describe("Strict pair scope (EUR/USD & GBP/USD only)", () => {
  it("only includes EUR/USD and GBP/USD in PAIRS and rejects BTC/XAU", () => {
    expect([...PAIRS]).toEqual(["EUR/USD", "GBP/USD"]);
    expect((PAIRS as readonly string[]).includes("BTC/USD")).toBe(false);
    expect((PAIRS as readonly string[]).includes("XAU/USD")).toBe(false);
  });
});

describe("Strict 4H FVG POI enforcement", () => {
  it("allows a setup without 4H FVG POI, and badges/boosts grade when the 4H FVG POI is present", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const withPoi = makeBook("EUR/USD", now);
    const base = scanPair(withPoi, null, now);
    expect(base.setup).not.toBeNull();
    expect(base.setup!.notes).toContain("4H FVG POI");

    const book = makeBook("EUR/USD", now);
    book.candles["4H"] = book.candles["4H"].map((c) => ({
      ...c,
      open: c.open + 0.05,
      high: c.high + 0.05,
      low: c.low + 0.05,
      close: c.close + 0.05,
    }));
    const scan = scanPair(book, null, now);
    expect(scan.setup).not.toBeNull();
    expect(scan.setup!.notes).not.toContain("4H FVG POI");
    expect(scan.setup!.grade).not.toBe("A++");
  });

  it("rejects 4H FVG when 1H sweep candle body closes completely beyond it", () => {
    const h4State = {
      fvgs: [
        {
          id: "bull-1",
          direction: "bullish",
          top: 1.1,
          bottom: 1.095,
          startIndex: 1,
          endIndex: 3,
          startTime: 1000,
          inverted: false,
          invertedIndex: null,
          invertedTime: null,
          active: true,
        },
      ],
    } as never;
    const validSweep: Candle = { time: 5000, open: 1.101, high: 1.101, low: 1.094, close: 1.097, volume: 10 };
    const invalidatedSweep: Candle = { time: 5000, open: 1.101, high: 1.101, low: 1.092, close: 1.093, volume: 10 };
    expect(h1SweepInto4hFvg(h4State, validSweep, "buy")).not.toBeNull();
    expect(h1SweepInto4hFvg(h4State, invalidatedSweep, "buy")).toBeNull();
  });
});

describe("Fresh ERL sweeps & clean CISD (no stale swings, no same-bar CISD)", () => {
  it("rejects same-bar sweep + CISD", () => {
    // Swing low at index 4 (1.0900). Index 9 sweeps 1.0890 AND closes above prior bearish series on the same bar.
    const candles: Candle[] = [
      bar(0, 1.095, 1.096, 1.094, 1.095),
      bar(1, 1.095, 1.095, 1.093, 1.093),
      bar(2, 1.093, 1.094, 1.092, 1.0925),
      bar(3, 1.0925, 1.093, 1.091, 1.0915),
      bar(4, 1.0915, 1.092, 1.090, 1.091), // swing low
      bar(5, 1.091, 1.093, 1.0908, 1.0925),
      bar(6, 1.0925, 1.094, 1.092, 1.0935),
      bar(7, 1.0935, 1.094, 1.0915, 1.092), // bearish series
      bar(8, 1.092, 1.0925, 1.0905, 1.091), // bearish series (high 1.094)
      bar(9, 1.091, 1.096, 1.089, 1.0955), // sweeps 1.090 AND closes above 1.094 on same bar!
    ];
    const swings = detectSwings(candles, "EUR/USD");
    const cisd = detectStandardCisd(candles, swings, false);
    expect(cisd).toBeNull();
  });

  it("rejects already-broken swings (requires fresh first break)", () => {
    // Swing low at index 4 (1.0900), broken early at index 7 (1.0895), then re-traded below at index 10.
    const candles: Candle[] = [
      bar(0, 1.095, 1.096, 1.094, 1.095),
      bar(1, 1.095, 1.095, 1.093, 1.093),
      bar(2, 1.093, 1.094, 1.092, 1.0925),
      bar(3, 1.0925, 1.093, 1.091, 1.0915),
      bar(4, 1.0915, 1.092, 1.090, 1.091), // swing low 1.090
      bar(5, 1.091, 1.093, 1.0908, 1.0925),
      bar(6, 1.0925, 1.094, 1.0915, 1.093),
      bar(7, 1.093, 1.093, 1.0895, 1.0905), // FIRST break of 1.090
      bar(8, 1.0905, 1.092, 1.0902, 1.0915),
      bar(9, 1.0915, 1.0918, 1.0904, 1.0906),
      bar(10, 1.0906, 1.091, 1.0898, 1.0902), // NOT a fresh break of 1.090 (nor below 1.0895)
      bar(11, 1.0902, 1.0935, 1.090, 1.0932),
    ];
    const swings = detectSwings(candles, "EUR/USD");
    const cisd = detectStandardCisd(candles, swings, true);
    // On requireErl=true, index 10 cannot claim to sweep 1.090 because 1.090 was already broken at index 7.
    if (cisd) expect(cisd.sweepIndex).not.toBe(10);
  });
});

describe("Strict 15m confirmation (NO 5m-only shortcut)", () => {
  it("blocks setup when 15m has neither aligned CISD nor 15m Turtle Soup even if 5m is aligned", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const book = makeBook("EUR/USD", now);
    expect(scanPair(book, null, now).setup).not.toBeNull();

    // Flatten 15m tail into a neutral gentle drift with no 15m CISD or 15m Turtle Soup (5m stays bullish)
    const m15 = book.candles["15m"];
    const base = m15[m15.length - 1].close;
    for (let i = m15.length - 200; i < m15.length; i++) {
      const p = base + (i - (m15.length - 200)) * 0.00001;
      m15[i] = { ...m15[i], open: p, high: p + 0.00002, low: p - 0.00002, close: p + 0.00001 };
    }
    const scan = scanPair(book, null, now);
    expect(scan.alignment["5m"]).toBe("buy");
    expect(scan.setup).toBeNull();
  });
});

describe("Strict sequence: CISD -> post-CISD IRL sweep -> 50% EQ rebalance", () => {
  it("FIRES when the IRL sweep is the 1m entry sweep after the 15m CISD, without a second swing after the 1m CISD", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const book = makeBook("EUR/USD", now);
    const m1 = book.candles["1m"];
    const peakBar = m1[m1.length - 4];
    const eqTouchBar = m1[m1.length - 1];
    // Remove the post-1m-CISD internal swing and its sweep. The earlier sweep after the 15m CISD still counts.
    book.candles["1m"] = [
      ...m1.slice(0, m1.length - 3),
      {
        ...eqTouchBar,
        time: peakBar.time + 60,
        open: peakBar.close,
        high: peakBar.close,
        low: eqTouchBar.low,
        close: eqTouchBar.close,
      },
    ];
    const scan = scanPair(book, null, now);
    expect(scan.setup).not.toBeNull();
    const trig = scan.setup!.trigger!;
    expect(trig.irlSweep).toBeTruthy();
    expect(trig.irlSweep!.time).toBeLessThanOrEqual(trig.cisd.time);
    expect(trig.leg?.pullbackTime).not.toBeNull();
    expect(trig.leg!.pullbackTime!).toBeGreaterThanOrEqual(trig.cisd.time);
  });

  it("BLOCKS when no internal liquidity was swept after the 15m/5m CISD", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const book = makeBook("EUR/USD", now);
    const delay = (bars: typeof book.candles["15m"]) => {
      const cisd0 = detectStandardCisd(bars, detectSwings(bars, "EUR/USD"), false)!;
      const level = cisd0.level;
      for (let i = cisd0.confirmIndex; i < bars.length - 1; i++) {
        const c = bars[i];
        const close = Math.min(c.close, level - 0.00005);
        bars[i] = { ...c, close, open: Math.min(c.open, close - 0.00001), low: Math.min(c.low, close) };
      }
      const last = bars[bars.length - 1];
      bars[bars.length - 1] = { ...last, close: level + 0.0002, high: Math.max(last.high, level + 0.0003), open: Math.min(last.open, level) };
    };
    delay(book.candles["15m"]);
    delay(book.candles["5m"]);
    const m1 = book.candles["1m"];
    const peakBar = m1[m1.length - 4];
    const eqTouchBar = m1[m1.length - 1];
    book.candles["1m"] = [
      ...m1.slice(0, m1.length - 3),
      {
        ...eqTouchBar,
        time: peakBar.time + 60,
        open: peakBar.close,
        high: peakBar.close,
        low: eqTouchBar.low,
        close: eqTouchBar.close,
      },
    ];
    const scan = scanPair(book, null, now);
    expect(scan.timeframes["15m"].cisd?.direction).toBe("buy");
    expect(scan.setup).toBeNull();
  });

  it("BLOCKS signal if CISD + post-CISD IRL sweep happened but price has NOT rebalanced to 50% EQ yet", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const book = makeBook("EUR/USD", now);
    const m1 = book.candles["1m"];
    const irlBar = m1[m1.length - 3];
    const lastBar = m1[m1.length - 1];
    // Sweep slightly below the IRL low, but stay ABOVE the current leg's 50% EQ (awaiting pullback)
    m1[m1.length - 1] = {
      ...lastBar,
      low: irlBar.low - 0.00002,
      close: irlBar.low + 0.00005,
    };
    const scan = scanPair(book, null, now);
    expect(scan.setup).toBeNull();
  });

  it("FIRES only when CISD -> post-CISD IRL sweep -> 50% EQ rebalance all occurred in chronological order, and marks it on snapshot", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const book = makeBook("EUR/USD", now);
    const scan = scanPair(book, null, now);
    expect(scan.setup).not.toBeNull();
    const trig = scan.setup!.trigger!;
    expect(trig.irlSweep).not.toBeNull();
    expect(trig.leg?.pullbackTime).not.toBeNull();
    // IRL sweep is allowed before the 1m CISD when it happened after the 15m/5m CISD.
    expect(trig.irlSweep!.time).toBeLessThanOrEqual(trig.leg!.pullbackTime!);
    expect(trig.cisd.time).toBeLessThanOrEqual(trig.leg!.pullbackTime!);
    const m15 = scan.timeframes["15m"];
    const anchorOpen = m15.cisd?.confirmTime ?? book.candles["15m"][m15.turtleSoup!.sweepIndex].time;
    expect(trig.irlSweep!.time).toBeGreaterThanOrEqual(anchorOpen);

    const snap = buildAlertSnapshot(scan.setup!, book.candles["1m"], now)!;
    expect(snap).not.toBeNull();
    expect(snap.markers.some((m) => m.role === "irl_sweep")).toBe(true);
    expect(snap.validations?.some((v) => v.key === "irl_sweep" && v.ok)).toBe(true);
  });

  it("enforces the same chronological sequence on SELL models", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const sell = buildReplaySellBook("EUR/USD", now);
    const book: PairCandles = {
      pair: "EUR/USD",
      source: "LIVE",
      sourceLabel: "test",
      marketOpen: true,
      candles: sell.byTf,
    };
    const scan = scanPair(book, null, now);
    expect(scan.setup).not.toBeNull();
    expect(scan.setup!.direction).toBe("sell");
    const trig = scan.setup!.trigger!;
    expect(trig.irlSweep).not.toBeNull();
    // IRL sweep is allowed before the 1m CISD when it happened after the 15m/5m CISD.
    expect(trig.irlSweep!.time).toBeLessThanOrEqual(trig.leg!.pullbackTime!);
    expect(trig.cisd.time).toBeLessThanOrEqual(trig.leg!.pullbackTime!);
    const m15 = scan.timeframes["15m"];
    const anchorOpen = m15.cisd?.confirmTime ?? book.candles["15m"][m15.turtleSoup!.sweepIndex].time;
    expect(trig.irlSweep!.time).toBeGreaterThanOrEqual(anchorOpen);
  });
});

describe("Honest grading & 1m iFVG accuracy", () => {
  it("does NOT label '1m iFVG' or inflate grade to A++ when entry gap is a regular FVG", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const replay = buildReplayBooks(now);
    const books: PairCandles[] = (["EUR/USD", "GBP/USD"] as Pair[]).map((pair) => ({
      pair,
      source: "LIVE",
      sourceLabel: "test",
      marketOpen: true,
      candles: replay[pair].byTf,
    }));
    const { pairs } = scanMarket(books, now);
    for (const p of pairs) {
      if (!p.setup) continue;
      if (!p.setup.trigger?.fvg.inverted) {
        expect(p.setup.notes).not.toContain("1m iFVG");
        expect(p.setup.grade).not.toBe("A++");
      }
    }
  });
});

describe("Per-move deduplication & cooldown", () => {
  it("blocks duplicate alerts on the same 1H model even across different CISD modes and enforces cooldown", () => {
    const basePlan: TradePlan = {
      id: "GBP/USD|buy|standard|1000|1.27610|1.27552",
      pair: "GBP/USD",
      direction: "buy",
      grade: "A+",
      cisdMode: "standard",
      session: "London",
      entryLow: 1.27606,
      entryHigh: 1.27614,
      entry: 1.2761,
      stop: 1.27552,
      partial: 1.27736,
      dol: 1.27803,
      rr: 2.16,
      rrOk: true,
      rejectedReason: null,
      triggerTime: 1000,
      notes: [],
      trigger: {
        timeframe: "1m",
        sweep: { time: 900, price: 1.2756, level: 1.2757, kind: "low", erl: true },
        deliverySeries: null,
        cisd: { time: 1000, close: 1.27614, level: 1.27602, mode: "standard" },
        protectedSwing: 1.2757,
        smt: null,
        fvg: { startTime: 960, middleTime: 1020, endTime: 1080, top: 1.27614, bottom: 1.27606, inverted: false, invertedTime: null },
        htf: {
          bias: "buy",
          h1SweepTime: 500,
          h1SweepPrice: 1.273,
          h1CisdTime: 800,
          h1CisdLevel: 1.2765,
          eqHigh: 1.278,
          eqLow: 1.274,
          eq: 1.276,
          zone: "discount",
          dealingPrice: 1.2758,
          m15Note: null,
          eqSource: "1H",
          eqTouchTime: 950,
        },
      },
    };
    const existing: AlertRecord[] = [
      {
        id: basePlan.id,
        createdAt: 1000,
        pair: "GBP/USD",
        direction: "buy",
        grade: "A+",
        cisdMode: "standard",
        session: "London",
        message: "test",
        telegram: "sent",
        setup: basePlan,
      },
    ];

    // Different CISD mode (early_smt) on the SAME 1H model -> blocked
    const secondMode: TradePlan = {
      ...basePlan,
      id: "GBP/USD|buy|early_smt|2080|1.27625|1.27584",
      cisdMode: "early_smt",
      triggerTime: 2080,
    };
    expect(shouldEmitAlert(secondMode, existing, 2080)).toEqual({ ok: false, reason: "same_1h_model" });

    // New 1H model, but only 15 minutes later -> blocked by cooldown
    const newModelTooSoon: TradePlan = {
      ...basePlan,
      id: "GBP/USD|buy|standard|1900|1.27650|1.27590",
      trigger: { ...basePlan.trigger!, htf: { ...basePlan.trigger!.htf, h1SweepTime: 1200, h1CisdTime: 1500 } },
    };
    expect(shouldEmitAlert(newModelTooSoon, existing, 1900)).toEqual({ ok: false, reason: "cooldown" });

    // New 1H model after cooldown -> allowed
    expect(shouldEmitAlert(newModelTooSoon, existing, 5000)).toEqual({ ok: true });
  });
});

describe("Working rolling-window chop filter", () => {
  it("flags choppy alternating sideways price action even when total chart has 200+ swings", () => {
    const candles: Candle[] = [];
    // 100 bars of trend first, then 20 bars of tight alternating sideways chop
    for (let i = 0; i < 100; i++) {
      const p = 1.07 + i * 0.0002;
      candles.push(bar(i, p, p + 0.0003, p - 0.0001, p + 0.0002));
    }
    const base = 1.09;
    for (let i = 0; i < 20; i++) {
      const up = i % 2 === 0;
      const o = up ? base - 0.0001 : base + 0.0001;
      const c = up ? base + 0.0001 : base - 0.0001;
      const h = base + (i % 4 === 0 ? 0.0005 : 0.00025);
      const l = base - (i % 4 === 2 ? 0.0005 : 0.00025);
      candles.push(bar(100 + i, o, h, l, c));
    }
    const swings = detectSwings(candles, "EUR/USD");
    expect(isChoppyWindow(candles, swings)).toBe(true);
  });
});

describe("Tightened EU <-> GU SMT", () => {
  it("rejects single-bar mismatch when the lagging pair sweeps on the very next bar", () => {
    const eu: Candle[] = [];
    const gu: Candle[] = [];
    for (let i = 0; i < 20; i++) {
      eu.push(bar(i, 1.1, 1.102, 1.098, 1.101, 300));
      gu.push(bar(i, 1.28, 1.282, 1.278, 1.281, 300));
    }
    // Matched swing low at index 6
    eu[6] = bar(6, 1.099, 1.1, 1.090, 1.095, 300);
    gu[6] = bar(6, 1.279, 1.28, 1.270, 1.275, 300);
    // EU sweeps on bar 15, GU sweeps on bar 16 -> NOT SMT!
    eu[15] = bar(15, 1.096, 1.097, 1.088, 1.094, 300);
    gu[16] = bar(16, 1.276, 1.277, 1.268, 1.274, 300);
    expect(detectSmt(eu, gu, detectSwings(eu, "EUR/USD"), detectSwings(gu, "GBP/USD"))).toBeNull();
  });

  it("expires stale SMTs older than 12 bars", () => {
    const eu: Candle[] = [];
    const gu: Candle[] = [];
    for (let i = 0; i < 35; i++) {
      eu.push(bar(i, 1.1, 1.102, 1.098, 1.101, 300));
      gu.push(bar(i, 1.28, 1.282, 1.278, 1.281, 300));
    }
    eu[6] = bar(6, 1.099, 1.1, 1.090, 1.095, 300);
    gu[6] = bar(6, 1.279, 1.28, 1.270, 1.275, 300);
    // EU swept 20 bars ago (bar 14 of 35) -> expired
    eu[14] = bar(14, 1.096, 1.097, 1.088, 1.094, 300);
    expect(detectSmt(eu, gu, detectSwings(eu, "EUR/USD"), detectSwings(gu, "GBP/USD"))).toBeNull();
  });

  it("exports findPostCisdIrlSweep and returns null when no internal swing is swept after CISD", () => {
    const candles = [
      bar(0, 1.1, 1.101, 1.099, 1.1),
      bar(1, 1.1, 1.1, 1.095, 1.097), // sweep low 1.095
      bar(2, 1.097, 1.103, 1.0965, 1.102), // CISD
      bar(3, 1.102, 1.105, 1.101, 1.104), // peak
      bar(4, 1.104, 1.104, 1.099, 1.100), // straight drop to EQ, no IRL sweep
    ];
    expect(findPostCisdIrlSweep(candles, detectSwings(candles, "EUR/USD"), "buy", 1, 2, 1.095)).toBeNull();
  });
});

describe("1H 50% EQ pullback-tap", () => {
  const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;

  it("PASSES when a post-1H-CISD pullback tapped 1H EQ even if live price has displaced above EQ (BUY)", () => {
    const book = makeBook("EUR/USD", now);
    const base = scanPair(book, null, now);
    expect(base.setup).not.toBeNull();
    expect(base.setup?.direction).toBe("buy");
    const eq = base.timeframes["1H"].equilibrium!.eq;
    const last = book.candles["1m"][book.candles["1m"].length - 1];
    last.close = eq + 0.0004;
    last.high = Math.max(last.high, last.close);
    const scan = scanPair(book, null, now);
    expect(scan.price).toBeGreaterThan(eq);
    expect(scan.setup).not.toBeNull();
    expect(scan.setup?.notes.some((n) => n.includes("1H 50% EQ rebalance"))).toBe(true);
  });

  it("PASSES when a post-1H-CISD pullback tapped 1H EQ even if live price has displaced below EQ (SELL)", () => {
    const sell = buildReplaySellBook("EUR/USD", now);
    const book: PairCandles = {
      pair: "EUR/USD",
      source: "LIVE",
      sourceLabel: "test",
      marketOpen: true,
      candles: structuredClone(sell.byTf),
    };
    const base = scanPair(book, null, now);
    expect(base.setup).not.toBeNull();
    expect(base.setup?.direction).toBe("sell");
    const eq = base.timeframes["1H"].equilibrium!.eq;
    const last = book.candles["1m"][book.candles["1m"].length - 1];
    last.close = eq - 0.0004;
    last.low = Math.min(last.low, last.close);
    const scan = scanPair(book, null, now);
    expect(scan.price).toBeLessThan(eq);
    expect(scan.setup).not.toBeNull();
    expect(scan.setup?.notes.some((n) => n.includes("1H 50% EQ rebalance"))).toBe(true);
  });

  it("does NOT block solely because no candle after the 1H CISD tapped 1H 50% EQ, if 1m CISD → IRL sweep → 50% EQ still holds", () => {
    const book = makeBook("EUR/USD", now);
    // Deepen the 1H sweep wick so 1H 50% EQ drops below the later pullback, without touching the 1m sequence.
    book.candles["1H"][118] = { ...book.candles["1H"][118], low: book.candles["1H"][118].low - 0.008 };
    const scan = scanPair(book, null, now);
    expect(scan.setup).not.toBeNull();
    expect(scan.setup?.notes.some((n) => n.includes("1H 50% EQ rebalance"))).toBe(false);
    expect(scan.setup?.notes).toContain("15m/5m CISD → IRL sweep → 1m CISD → 50% EQ");
    expect(scan.setup?.trigger?.irlSweep).toBeTruthy();
    expect(scan.setup?.trigger?.leg?.pullbackTime).not.toBeNull();
  });

  it("still blocks when no IRL sweep occurred after the 15m/5m CISD, even if 1H EQ is optional", () => {
    const now2 = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const book = makeBook("EUR/USD", now2);
    const delay = (bars: typeof book.candles["15m"]) => {
      const cisd0 = detectStandardCisd(bars, detectSwings(bars, "EUR/USD"), false)!;
      const level = cisd0.level;
      for (let i = cisd0.confirmIndex; i < bars.length - 1; i++) {
        const c = bars[i];
        const close = Math.min(c.close, level - 0.00005);
        bars[i] = { ...c, close, open: Math.min(c.open, close - 0.00001), low: Math.min(c.low, close) };
      }
      const last = bars[bars.length - 1];
      bars[bars.length - 1] = { ...last, close: level + 0.0002, high: Math.max(last.high, level + 0.0003), open: Math.min(last.open, level) };
    };
    delay(book.candles["15m"]);
    delay(book.candles["5m"]);
    const m1 = book.candles["1m"];
    const peakBar = m1[m1.length - 4];
    const eqTouchBar = m1[m1.length - 1];
    book.candles["1m"] = [
      ...m1.slice(0, m1.length - 3),
      {
        ...eqTouchBar,
        time: peakBar.time + 60,
        open: peakBar.close,
        high: peakBar.close,
        low: eqTouchBar.low,
        close: eqTouchBar.close,
      },
    ];
    expect(scanPair(book, null, now2).setup).toBeNull();
  });
});

describe("Minimum 1:2 RR is measured to DOL TP2", () => {
  const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;

  it("PASSES when DOL TP2 RR >= 2 even if Partial TP1 RR is under 2", () => {
    const book = makeBook("EUR/USD", now);
    book.candles["15m"][484] = { ...book.candles["15m"][484], high: 1.1017 };
    const scan = scanPair(book, null, now);
    expect(scan.setup).not.toBeNull();
    expect(scan.setup!.partialRr).toBeLessThan(2);
    expect(scan.setup!.rr).toBeGreaterThanOrEqual(2);
    expect(scan.setup!.rrOk).toBe(true);
    expect(scan.setup!.dol).toBeGreaterThan(scan.setup!.partial);
  });

  it("still reports Partial TP1 separately and gates on DOL TP2", () => {
    const book = makeBook("EUR/USD", now);
    const scan = scanPair(book, null, now);
    expect(scan.setup).not.toBeNull();
    const plan = scan.setup!;
    const risk = Math.abs(plan.entry - plan.stop);
    const dolRr = Math.abs(plan.dol - plan.entry) / risk;
    const partialRr = Math.abs(plan.partial - plan.entry) / risk;
    expect(plan.rr).toBeCloseTo(dolRr, 6);
    expect(plan.partialRr).toBeCloseTo(partialRr, 6);
  });
});

describe("1H model expiry is 16 hours", () => {
  it("keeps a 1H CISD valid at 16 bars and expires it after 16 bars", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const h1 = makeBook("EUR/USD", now).candles["1H"];
    const base = detectStandardCisd(h1, detectSwings(h1, "EUR/USD"), true, 16);
    expect(base).not.toBeNull();
    const confirm = base!.confirmIndex;
    const extend = (age: number) => {
      const copy = h1.slice();
      while (copy.length - 1 - confirm < age) {
        const last = copy[copy.length - 1];
        const px = last.close;
        copy.push({
          time: last.time + 3600,
          open: px,
          high: px + 0.0002,
          low: px - 0.0001,
          close: px + 0.00005,
          volume: 1,
        });
      }
      return copy;
    };
    const at16 = extend(16);
    expect(at16.length - 1 - confirm).toBe(16);
    const kept = detectStandardCisd(at16, detectSwings(at16, "EUR/USD"), true, 16);
    expect(kept?.confirmIndex).toBe(confirm);

    const at17 = extend(17);
    expect(at17.length - 1 - confirm).toBe(17);
    expect(detectStandardCisd(at17, detectSwings(at17, "EUR/USD"), true, 16)).toBeNull();

    const invalidated = extend(6);
    const sweepLow = invalidated[base!.sweepIndex].low;
    const last = invalidated[invalidated.length - 1];
    invalidated[invalidated.length - 1] = { ...last, close: sweepLow - 0.0002, low: sweepLow - 0.0003 };
    expect(detectStandardCisd(invalidated, detectSwings(invalidated, "EUR/USD"), true, 16)).toBeNull();
  });
});
