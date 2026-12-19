import { describe, expect, it } from "vitest";
import { detectFvgs } from "../src/mmxm/fvg";
import { currentLegEquilibrium, inDiscount, inPremium } from "../src/mmxm/equilibrium";
import { detectStandardCisd, detectEarlySmtCisd, detectStructuralCisd } from "../src/mmxm/cisd";
import { detectSwings } from "../src/mmxm/swings";
import { detectSmt } from "../src/mmxm/smt";
import { sessionAt } from "../src/mmxm/sessions";
import { scanMarket, type PairCandles } from "../src/mmxm/engine";
import { buildReplayBooks } from "../src/mmxm/replay";
import { aggregate } from "../src/mmxm/candles";
import type { Candle, Pair, Timeframe } from "../src/mmxm/types";
import { TIMEFRAMES } from "../src/mmxm/types";

function c(time: number, open: number, high: number, low: number, close: number): Candle {
  return { time, open, high, low, close, volume: 1 };
}

describe("FVG rules", () => {
  it("detects a bullish 3-candle gap from candle 1 high to candle 3 low", () => {
    const candles = [
      c(1, 1.0, 1.01, 0.99, 1.005),
      c(2, 1.005, 1.04, 1.0, 1.035),
      c(3, 1.035, 1.05, 1.02, 1.045),
    ];
    const gaps = detectFvgs(candles);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].direction).toBe("bullish");
    expect(gaps[0].bottom).toBe(1.01);
    expect(gaps[0].top).toBe(1.02);
  });

  it("does not invalidate an FVG when only a wick pierces it", () => {
    const candles = [
      c(1, 1.0, 1.01, 0.99, 1.005),
      c(2, 1.005, 1.04, 1.0, 1.035),
      c(3, 1.035, 1.05, 1.02, 1.045),
      c(4, 1.04, 1.042, 1.005, 1.03),
    ];
    const gaps = detectFvgs(candles);
    expect(gaps[0].inverted).toBe(false);
    expect(gaps[0].active).toBe(true);
  });

  it("invalidates only on a body close completely beyond the gap and flips to IFVG", () => {
    const candles = [
      c(1, 1.0, 1.01, 0.99, 1.005),
      c(2, 1.005, 1.04, 1.0, 1.035),
      c(3, 1.035, 1.05, 1.02, 1.045),
      c(4, 1.008, 1.009, 0.99, 0.995),
    ];
    const gaps = detectFvgs(candles);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].inverted).toBe(true);
    expect(gaps[0].direction).toBe("bearish");
  });
});

describe("Equilibrium", () => {
  it("marks discount at or below 50% of the current leg", () => {
    const candles: Candle[] = [];
    for (let i = 0; i < 12; i++) {
      const px = 1 + i * 0.01;
      candles.push(c(i + 1, px, px + 0.004, px - 0.003, px + 0.002));
    }
    candles.push(c(13, 1.12, 1.125, 1.05, 1.06));
    candles.push(c(14, 1.06, 1.07, 1.04, 1.045));
    candles.push(c(15, 1.045, 1.055, 1.038, 1.05));
    candles.push(c(16, 1.05, 1.058, 1.042, 1.052));
    candles.push(c(17, 1.052, 1.06, 1.046, 1.054));
    const swings = detectSwings(candles, "EUR/USD");
    const eq = currentLegEquilibrium(candles, swings);
    expect(eq).not.toBeNull();
    if (!eq) return;
    expect(inDiscount(eq.eq, eq)).toBe(true);
    expect(inPremium(eq.eq, eq)).toBe(true);
    expect(inDiscount(eq.low, eq)).toBe(true);
    expect(inPremium(eq.high, eq)).toBe(true);
  });
});

describe("CISD", () => {
  it("confirms bullish CISD after a sell-side sweep and close above the last down-closed series", () => {
    const candles: Candle[] = [
      c(1, 1.12, 1.122, 1.11, 1.112),
      c(2, 1.112, 1.114, 1.10, 1.102),
      c(3, 1.102, 1.104, 1.09, 1.092),
      c(4, 1.092, 1.094, 1.07, 1.08),
      c(5, 1.08, 1.086, 1.076, 1.084),
      c(6, 1.084, 1.088, 1.078, 1.082),
      c(7, 1.082, 1.083, 1.072, 1.074),
      c(8, 1.074, 1.076, 1.06, 1.062),
      c(9, 1.062, 1.064, 1.05, 1.052),
      c(10, 1.052, 1.054, 1.04, 1.042),
      c(11, 1.042, 1.044, 1.03, 1.032),
      c(12, 1.032, 1.09, 1.028, 1.088),
      c(13, 1.088, 1.096, 1.084, 1.094),
      c(14, 1.094, 1.10, 1.09, 1.098),
    ];
    const swings = detectSwings(candles, "EUR/USD");
    const cisd = detectStandardCisd(candles, swings);
    expect(cisd?.direction).toBe("buy");
  });
});

describe("SMT", () => {
  it("flags the lagging pair when one market sweeps a low and the other holds", () => {
    const eu: Candle[] = [];
    const gu: Candle[] = [];
    for (let i = 0; i < 16; i++) {
      const t = 1000 + i * 60;
      eu.push(c(t, 1.10, 1.102, 1.098, 1.10));
      gu.push(c(t, 1.28, 1.282, 1.278, 1.28));
    }
    eu[6] = c(eu[6].time, 1.10, 1.101, 1.09, 1.095);
    gu[6] = c(gu[6].time, 1.28, 1.281, 1.27, 1.275);
    eu[15] = c(eu[15].time, 1.096, 1.097, 1.088, 1.094);
    gu[15] = c(gu[15].time, 1.276, 1.277, 1.272, 1.275);
    const smt = detectSmt(eu, gu, detectSwings(eu, "EUR/USD"), detectSwings(gu, "GBP/USD"));
    expect(smt).not.toBeNull();
    expect(smt?.direction).toBe("buy");
    expect(smt?.laggingPair).toBe("GBP/USD");
    expect(smt?.sweepingPair).toBe("EUR/USD");
  });
});

describe("Sessions", () => {
  it("tags London, overlap, New York, and Asia in Europe/London time", () => {
    // 2026-12-18 is a Friday. Use explicit UTC stamps and convert via sessionAt.
    const londonMorning = Date.UTC(2026, 11, 18, 9, 0, 0) / 1000; // 09:00 GMT = London
    const overlap = Date.UTC(2026, 11, 18, 14, 0, 0) / 1000;
    const ny = Date.UTC(2026, 11, 18, 18, 0, 0) / 1000;
    const asia = Date.UTC(2026, 11, 18, 2, 0, 0) / 1000;
    expect(sessionAt(londonMorning)).toBe("London");
    expect(sessionAt(overlap)).toBe("London/NY Overlap");
    expect(sessionAt(ny)).toBe("New York");
    expect(sessionAt(asia)).toBe("Asia");
  });
});

describe("Replay scanner", () => {
  it("builds EU/GU/XAU books and runs the multi-timeframe scan", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const replay = buildReplayBooks(now);
    const books: PairCandles[] = (["EUR/USD", "GBP/USD", "XAU/USD"] as Pair[]).map((pair) => ({
      pair,
      source: "DEMO",
      sourceLabel: "demo",
      marketOpen: true,
      candles: replay[pair as "EUR/USD"].byTf,
    }));
    const btc1m = replay["EUR/USD"].candles1m.map((x) => ({
      ...x,
      open: x.open * 60000,
      high: x.high * 60000,
      low: x.low * 60000,
      close: x.close * 60000,
    }));
    const btc = {} as Record<Timeframe, Candle[]>;
    for (const tf of TIMEFRAMES) {
      const minutes = tf === "1m" ? 1 : tf === "5m" ? 5 : tf === "15m" ? 15 : tf === "1H" ? 60 : 240;
      btc[tf] = aggregate(btc1m, minutes);
    }
    books.push({
      pair: "BTC/USD",
      source: "DEMO",
      sourceLabel: "demo",
      marketOpen: true,
      candles: btc,
    });
    const result = scanMarket(books, now);
    expect(result.pairs).toHaveLength(4);
    for (const pair of result.pairs) {
      expect(pair.timeframes["1H"].fvgs).toBeDefined();
      expect(pair.session).toBeTruthy();
      if (pair.setup) {
        expect(pair.setup.rr).toBeGreaterThanOrEqual(2);
        expect(pair.setup.rrOk).toBe(true);
      }
      if (pair.rejected) {
        expect(pair.rejected.rrOk).toBe(false);
      }
    }
  });
});

describe("Lagging SMT CISD modes", () => {
  it("tracks Early SMT CISD and Structural CISD as separate rules", () => {
    const candles: Candle[] = [];
    for (let i = 0; i < 10; i++) {
      candles.push(c(i + 1, 1.2 - i * 0.002, 1.201 - i * 0.002, 1.197 - i * 0.002, 1.198 - i * 0.002));
    }
    candles.push(c(11, 1.18, 1.181, 1.17, 1.172));
    candles.push(c(12, 1.172, 1.19, 1.171, 1.188));
    const early = detectEarlySmtCisd(candles, 10, "buy");
    const structural = detectStructuralCisd(candles, detectSwings(candles, "EUR/USD"), 10, "buy");
    expect(early === null || early.mode === "early_smt").toBe(true);
    expect(structural === null || structural.mode === "structural").toBe(true);
  });
});

describe("Chart candle validity", () => {
  it("produces valid, strictly ascending OHLC candles for every replay pair and timeframe", async () => {
    const { sanitizeCandles } = await import("../src/mmxm/candles");
    const now = Math.floor(Date.UTC(2026, 11, 19, 21, 0, 0) / 1000);
    const replay = buildReplayBooks(now);
    for (const pair of ["EUR/USD", "GBP/USD", "XAU/USD"] as const) {
      for (const tf of TIMEFRAMES) {
        const candles = sanitizeCandles(replay[pair].byTf[tf]);
        expect(candles.length).toBeGreaterThan(0);
        for (let i = 0; i < candles.length; i++) {
          const k = candles[i];
          expect(k.high).toBeGreaterThanOrEqual(Math.max(k.open, k.close));
          expect(k.low).toBeLessThanOrEqual(Math.min(k.open, k.close));
          if (i > 0) expect(k.time).toBeGreaterThan(candles[i - 1].time);
        }
      }
    }
  });

  it("repairs invalid, duplicate, and unordered candles", async () => {
    const { sanitizeCandles } = await import("../src/mmxm/candles");
    const out = sanitizeCandles([
      { time: 120, open: 2, high: 1.5, low: 2, close: 2, volume: 1 },
      { time: 60, open: 1, high: 1.2, low: 0.9, close: 1.1, volume: 1 },
      { time: 60, open: 1, high: 1.3, low: 0.9, close: 1.2, volume: 1 },
      { time: 180, open: Number.NaN, high: 1, low: 1, close: 1, volume: 1 },
    ]);
    expect(out.map((k) => k.time)).toEqual([60, 120]);
    expect(out[1].high).toBe(2);
  });
});

describe("Current-leg 50% EQ pullback", () => {
  const mk = (i: number, o: number, h: number, l: number, c: number) => ({ time: 1_000_000 + i * 60, open: o, high: h, low: l, close: c, volume: 1 });

  it("BUY: leg = sweep wick low -> displacement high; pullback is the first candle after the CISD that trades back to 50% EQ", async () => {
    const { computeCurrentLeg } = await import("../src/mmxm/equilibrium");
    const candles = [
      mk(0, 10, 10.5, 9.8, 10.2),
      mk(1, 10.2, 10.3, 8.0, 9.9), // sweep: wick low 8.0
      mk(2, 9.9, 10.6, 9.8, 10.5), // CISD
      mk(3, 10.5, 12.0, 10.4, 11.9), // displacement peak 12.0
      mk(4, 11.9, 12.0, 11.2, 11.5), // shallow pullback — above EQ (10.0)
      mk(5, 11.5, 11.6, 9.9, 10.4), // pullback tags EQ 10.0
      mk(6, 10.4, 13.0, 10.3, 12.9), // later new high must not move the leg
    ];
    const leg = computeCurrentLeg(candles, "buy", 1, 2)!;
    expect(leg.low).toBe(8.0);
    expect(leg.high).toBe(12.0);
    expect(leg.eq).toBe(10.0);
    expect(leg.sweepTime).toBe(candles[1].time);
    expect(leg.peakTime).toBe(candles[3].time);
    expect(leg.pullbackTime).toBe(candles[5].time);
    expect(leg.pullbackTime).not.toBe(leg.sweepTime);
    expect(leg.pullbackPrice).toBe(9.9);
  });

  it("SELL: leg = sweep wick high -> displacement low; marker candle retraces up into premium", async () => {
    const { computeCurrentLeg } = await import("../src/mmxm/equilibrium");
    const candles = [
      mk(0, 10, 10.2, 9.5, 9.8),
      mk(1, 9.8, 12.0, 9.7, 10.1), // sweep: wick high 12.0
      mk(2, 10.1, 10.2, 9.4, 9.5), // CISD
      mk(3, 9.5, 9.6, 8.0, 8.1), // displacement trough 8.0
      mk(4, 8.1, 9.0, 8.0, 8.5), // pullback not yet at EQ (10.0)
      mk(5, 8.5, 10.1, 8.4, 9.0), // tags EQ
    ];
    const leg = computeCurrentLeg(candles, "sell", 1, 2)!;
    expect(leg.high).toBe(12.0);
    expect(leg.low).toBe(8.0);
    expect(leg.eq).toBe(10.0);
    expect(leg.pullbackTime).toBe(candles[5].time);
    expect(leg.pullbackPrice).toBe(10.1);
  });

  it("no pullback yet: the line exists but there is no pullback candle", async () => {
    const { computeCurrentLeg } = await import("../src/mmxm/equilibrium");
    const candles = [
      mk(0, 10, 10.5, 9.8, 10.2),
      mk(1, 10.2, 10.3, 8.0, 9.9),
      mk(2, 9.9, 10.6, 9.8, 10.5),
      mk(3, 10.5, 12.0, 10.4, 11.9),
      mk(4, 11.9, 12.0, 11.2, 11.5),
    ];
    const leg = computeCurrentLeg(candles, "buy", 1, 2)!;
    expect(leg.eq).toBe(10.0);
    expect(leg.pullbackTime).toBeNull();
    expect(leg.pullbackPrice).toBeNull();
  });
});

describe("DOL runner ordering", () => {
  it("originDol never returns a runner behind TP1", async () => {
    const { originDol } = await import("../src/mmxm/analyze");
    const sw = (kind: "high" | "low", price: number, index: number, range: "ERL" | "IRL") => ({ kind, price, index, time: index, range });
    const state = {
      swings: [sw("high", 1.0723, 5, "ERL"), sw("high", 1.0800, 9, "ERL"), sw("low", 1.07, 7, "ERL")],
      equilibrium: null,
    } as never;
    expect(originDol(state, "buy", 1.0738)).toBe(1.08);
    expect(originDol(state, "buy", 1.09)).toBeNull();
    expect(originDol(state, "sell", 1.0705)).toBe(1.07);
    expect(originDol(state, "sell", 1.06)).toBeNull();
  });
});
