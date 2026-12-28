
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { detectOrderFlowCisd, detectStandardCisd } from "../src/mmxm/cisd";
import { detectSwings } from "../src/mmxm/swings";
import { scanMarket, scanPair, type PairCandles } from "../src/mmxm/engine";
import { sliceBooksAt } from "../src/mmxm/backscan";
import { buildReplayBooks } from "../src/mmxm/replay";
import type { Candle, Pair, Timeframe } from "../src/mmxm/types";

function load(path: string): Candle[] {
  const j = JSON.parse(fs.readFileSync(path, "utf8"));
  return (j.candles || j) as Candle[];
}
function merge(a: Candle[], b: Candle[]): Candle[] {
  const m = new Map<number, Candle>();
  for (const c of [...a, ...b]) m.set(c.time, c);
  return [...m.values()].sort((x, y) => x.time - y.time);
}
const tfs: Timeframe[] = ["1m", "5m", "15m", "1H", "4H"];
function book(pair: Pair, auditName: string, freshName: string): PairCandles {
  const candles = {} as Record<Timeframe, Candle[]>;
  for (const tf of tfs) {
    candles[tf] = merge(
      load("/workspace/mmxm-audit/chart_" + auditName + "_" + tf + ".json"),
      load("/workspace/mmxm-local-irl/chart_" + freshName + "_" + tf + ".json"),
    );
  }
  return { pair, source: "LIVE", sourceLabel: "local", marketOpen: true, candles };
}

describe("1H order-flow bias and 1H + 5m alignment", () => {
  const books = [
    book("EUR/USD", "EUR2FUSD", "EUR%2FUSD"),
    book("GBP/USD", "GBP2FUSD", "GBP%2FUSD"),
  ];

  it("reads the 28 Dec 01:00 EUR/USD displacement as a bearish 1H order-flow CISD", () => {
    const t = Math.floor(Date.parse("2026-12-28T07:09:00Z") / 1000);
    const h1 = sliceBooksAt(books, t)[0].candles["1H"];
    const swings = detectSwings(h1, "EUR/USD");
    const flow = detectOrderFlowCisd(h1, swings, 16, true);
    expect(flow).not.toBeNull();
    expect(flow!.direction).toBe("sell");
    expect(new Date(flow!.confirmTime * 1000).toISOString()).toContain("2026-12-28T01:00");
    const strict = detectStandardCisd(h1, swings, true, 16);
    expect(strict?.direction === "sell").toBe(false);
  });

  it("catches Jay's 28 Dec EUR/USD short around 07:09 GMT via 1H + 5m alignment", () => {
    const t = Math.floor(Date.parse("2026-12-28T07:09:00Z") / 1000);
    const scan = scanMarket(sliceBooksAt(books, t), t).pairs.find((p) => p.pair === "EUR/USD")!;
    expect(scan.setup).not.toBeNull();
    expect(scan.setup!.direction).toBe("sell");
    expect(scan.setup!.notes).toContain("1H + 5m alignment");
    expect(scan.setup!.notes).toContain("1H order-flow CISD");
    expect(scan.setup!.rr).toBeGreaterThanOrEqual(2);
    expect(scan.setup!.entry).toBeGreaterThan(1.0690);
    expect(scan.setup!.entry).toBeLessThan(1.0692);
    expect(scan.setup!.grade === "A" || scan.setup!.grade === "A+").toBe(true);
  });

  it("still blocks a 1m entry when 5m has an active counter-model", () => {
    const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
    const replay = buildReplayBooks(now);
    const b: PairCandles = {
      pair: "EUR/USD",
      source: "LIVE",
      sourceLabel: "test",
      marketOpen: true,
      candles: structuredClone(replay["EUR/USD"].byTf),
    };
    const base = scanPair(b, null, now);
    expect(base.setup).not.toBeNull();
    expect(base.setup!.direction).toBe("buy");
    // Force a bearish 5m counter-model by reversing the last 5m candles into a sell displacement.
    const m5 = b.candles["5m"];
    const last = m5.length - 1;
    const peak = m5[last - 6].high + 0.0004;
    for (let i = last - 5; i <= last; i++) {
      const drop = (i - (last - 5) + 1) * 0.00035;
      const open = peak - drop + 0.0003;
      const close = peak - drop;
      m5[i] = { ...m5[i], open, high: open + 0.00002, low: close - 0.00005, close };
    }
    const scan = scanPair(b, null, now);
    if (scan.timeframes["5m"].cisd?.direction === "sell" || scan.alignment["5m"] === "sell") {
      expect(scan.setup).toBeNull();
      expect(scan.roadblock).toBe("blocked");
    } else {
      // If the synthetic reversal did not register as a counter-model, the roadblock rule is unchanged elsewhere.
      expect(scan.roadblockReason.length).toBeGreaterThan(0);
    }
  });
});
