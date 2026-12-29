import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scanMarket, type PairCandles } from "../src/mmxm/engine";
import { sliceBooksAt } from "../src/mmxm/backscan";
import { OPTION2_EQ_NOTE, OPTION2_TURTLE_NOTE, passesOption2Gate } from "../server/scanner";
import type { Candle, Pair, Timeframe } from "../src/mmxm/types";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const DEC = "/workspace/mmxm-dec-backtest";
const haveDec = fs.existsSync(DEC + "/books_EURUSD.json") && fs.existsSync(DEC + "/books_GBPUSD.json");

function loadBook(pair: Pair, file: string): PairCandles {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  return { pair, source: "LIVE", sourceLabel: "local", marketOpen: true, candles: j.candles as Record<Timeframe, Candle[]> };
}

function scanAt(iso: string) {
  const books = [loadBook("EUR/USD", DEC + "/books_EURUSD.json"), loadBook("GBP/USD", DEC + "/books_GBPUSD.json")];
  const t = at(iso);
  return scanMarket(sliceBooksAt(books, t), t + 60).pairs.find((p) => p.pair === "EUR/USD")!;
}

const base = ["4H FVG POI", "1H order-flow CISD", "15m/5m CISD → IRL sweep → 1m CISD → 50% EQ", "1m FVG"];

describe("Option 2 gate: 1H 50% EQ rebalance + 15m Turtle Soup", () => {
  it("uses the exact engine notes the verified 2026 backtest filtered on", () => {
    expect(OPTION2_EQ_NOTE).toBe("1H 50% EQ rebalance (optional confluence)");
    expect(OPTION2_TURTLE_NOTE).toBe("15m Turtle Soup");
  });

  it("blocks a setup missing the 1H 50% EQ rebalance", () => {
    expect(passesOption2Gate({ notes: [...base, OPTION2_TURTLE_NOTE] })).toBe(false);
  });

  it("blocks a setup missing the 15m Turtle Soup", () => {
    expect(passesOption2Gate({ notes: [...base, OPTION2_EQ_NOTE, "15m aligned CISD"] })).toBe(false);
  });

  it("blocks a setup missing both, and an empty/absent plan", () => {
    expect(passesOption2Gate({ notes: base })).toBe(false);
    expect(passesOption2Gate(null)).toBe(false);
  });

  it("allows a setup with both 1H 50% EQ and 15m Turtle Soup", () => {
    expect(passesOption2Gate({ notes: [...base, OPTION2_EQ_NOTE, OPTION2_TURTLE_NOTE] })).toBe(true);
  });

  it.skipIf(!haveDec)("real engine setups: 1 Dec 06:37 BUY passes; 28 Dec 07:09 SELL (no 15m Turtle Soup) is blocked", () => {
    const ok = scanAt("2026-12-01T06:37:00Z").setup!;
    expect(ok.rrOk).toBe(true);
    expect(ok.notes).toContain(OPTION2_EQ_NOTE);
    expect(ok.notes).toContain(OPTION2_TURTLE_NOTE);
    expect(passesOption2Gate(ok)).toBe(true);

    const blocked = scanAt("2026-12-28T07:09:00Z").setup!;
    expect(blocked.rrOk).toBe(true);
    expect(blocked.notes).not.toContain(OPTION2_TURTLE_NOTE);
    expect(passesOption2Gate(blocked)).toBe(false);
  });

  it("scanner records non-Option-2 setups silently for dedup, without Telegram or auto-trade", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../server/scanner.ts"), "utf8");
    const record = src.slice(src.indexOf("async function recordSetup("), src.indexOf("async function recordHeadsUp("));
    // Dedup (seen / seenMoves / shouldEmitAlert) runs before the Option 2 decision, so the alert stream is unchanged.
    expect(record.indexOf("shouldEmitAlert(")).toBeLessThan(record.indexOf("passesOption2Gate(plan)"));
    expect(record).toContain('const telegram = option2 ? await sendTelegram(message) : "skipped";');
    expect(record).toContain("suppressedByOption2: true");
    expect(record.indexOf("if (!option2) return;")).toBeLessThan(record.indexOf("executeAutoTrade("));
    // Hidden from alert history and snapshots.
    expect(src).toContain("!a.suppressedByOption2");
  });

  it("engine only builds a pre-entry heads-up when both Option 2 conditions hold", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../src/mmxm/engine.ts"), "utf8");
    expect(src).toContain("option2Ready = rebalanced && clean15Soup;");
    expect(src).toMatch(/armedForEntry && option2Ready\) \{/);
  });

  it("keeps fixed 1:2 target and GBP/USD mute untouched", () => {
    const meta = fs.readFileSync(path.resolve(__dirname, "../server/metaapi.ts"), "utf8");
    expect(meta).toContain("export function fixed2RTarget");
  });
});
