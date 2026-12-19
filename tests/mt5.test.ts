import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { scanMarket, type PairCandles } from "../src/mmxm/engine";
import { buildReplayBooks } from "../src/mmxm/replay";
import { buildAlertSnapshot, mergeLiveCandlesIntoSnapshot } from "../src/mmxm/snapshot";
import type { AlertRecord, Candle, DashboardState, Pair, PairScan, TradePlan } from "../src/mmxm/types";
import { buildMt5Markup, handleMarkupRequest, normalizeSymbol, serializeMt5, type Mt5Context } from "../server/mt5";

const now = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;
const replay = buildReplayBooks(now);
const REPLAY_PAIRS: Pair[] = ["EUR/USD", "GBP/USD", "XAU/USD"];
const books: PairCandles[] = REPLAY_PAIRS.map((pair) => ({
  pair,
  source: "LIVE",
  sourceLabel: "test",
  marketOpen: true,
  candles: replay[pair as "EUR/USD"].byTf,
}));
const { pairs } = scanMarket(books, now);
const hit = pairs.find((p) => p.setup && p.setup.trigger)!;
const plan = hit.setup as TradePlan;
const candles1m = (books.find((b) => b.pair === plan.pair)!.candles["1m"] ?? []) as Candle[];

function stateWith(scans: PairScan[]): DashboardState {
  return {
    generatedAt: now,
    londonTime: "Fri 18 Dec 16:00",
    session: "London/NY Overlap",
    scanning: false,
    lastScanAt: now,
    oandaConfigured: true,
    telegramConfigured: true,
    demoBanner: null,
    pairs: scans,
    signals: [],
    alerts: [],
  };
}

function alertFor(p: TradePlan, extra: Partial<AlertRecord> = {}): AlertRecord {
  const snapshot = buildAlertSnapshot(p, candles1m, now)!;
  return {
    id: p.id,
    createdAt: now - 600,
    pair: p.pair,
    direction: p.direction,
    grade: p.grade,
    cisdMode: p.cisdMode,
    session: p.session,
    message: "m",
    telegram: "sent",
    setup: p,
    snapshot,
    ...extra,
  };
}

function ctxOf(scan: PairScan, alerts: AlertRecord[], marketOpen = true): Mt5Context {
  const live = { ...scan, marketOpen, source: "LIVE" as const };
  return {
    state: stateWith([live]),
    alerts,
    liveSnapshot: (id) => {
      const a = alerts.find((x) => x.id === id);
      return a?.snapshot ? mergeLiveCandlesIntoSnapshot(a.snapshot, candles1m, { isLiveAlert: true, marketOpen, nowSec: now }) : null;
    },
    candles1m: () => candles1m,
    nowSec: now,
  };
}

const lineOf = (text: string, tag: string) => text.split("\n").filter((l) => l.startsWith(tag + "|"));

describe("normalizeSymbol", () => {
  const cases: [string, Pair | null][] = [
    ["EURUSD", "EUR/USD"], ["EUR/USD", "EUR/USD"], ["EURUSD.m", "EUR/USD"], ["EURUSDpro", "EUR/USD"],
    ["EURUSDc", "EUR/USD"], ["EURUSD.raw", "EUR/USD"], ["EURUSD_i", "EUR/USD"],
    ["GBPUSD", "GBP/USD"], ["GBP/USD", "GBP/USD"], ["GBPUSD.m", "GBP/USD"], ["GBPUSDpro", "GBP/USD"],
    ["XAUUSD", "XAU/USD"], ["XAU/USD", "XAU/USD"], ["GOLD", "XAU/USD"], ["GOLD.m", "XAU/USD"], ["XAUUSD.raw", "XAU/USD"], ["Gold", "XAU/USD"],
    ["BTCUSD", "BTC/USD"], ["BTC/USD", "BTC/USD"], ["XBTUSD", "BTC/USD"], ["BTCUSDT", "BTC/USD"], ["BTCUSD.m", "BTC/USD"],
    ["USDJPY", null], ["EURGBP", null], ["", null], ["NAS100", null],
  ];
  for (const [raw, want] of cases) it(JSON.stringify(raw) + " -> " + want, () => expect(normalizeSymbol(raw)).toBe(want));
});

describe("handleMarkupRequest", () => {
  const ctx = ctxOf(hit, []);

  it("unknown symbol or missing symbol -> 400 (json and mt5 formats)", () => {
    const j = handleMarkupRequest({ symbol: "USDJPY" }, ctx);
    expect(j.status).toBe(400);
    expect(JSON.parse(j.body).error).toMatch(/Unknown symbol/);
    const t = handleMarkupRequest({ symbol: "USDJPY", format: "mt5" }, ctx);
    expect(t.status).toBe(400);
    expect(t.body.startsWith("ERR|")).toBe(true);
    expect(handleMarkupRequest({}, ctx).status).toBe(400);
  });

  it("broker variants resolve to the dashboard pair", () => {
    const pairOf = (symbol: string, c: Mt5Context) => JSON.parse(handleMarkupRequest({ symbol }, c).body).pair;
    for (const [sym, want] of [["GOLD", "XAU/USD"], ["XAUUSD.raw", "XAU/USD"], ["BTCUSDT", "BTC/USD"], ["GBPUSDpro", "GBP/USD"], ["EURUSD.m", "EUR/USD"]] as const) {
      expect(pairOf(sym, ctx)).toBe(want);
    }
  });

  it("watching/context-only state: no alert, no setup -> META only with 1H context", () => {
    const quiet = { ...hit, setup: null, rejected: null } as PairScan;
    const c = ctxOf(quiet, []);
    const res = handleMarkupRequest({ pair: plan.pair, format: "mt5" }, c);
    expect(res.status).toBe(200);
    expect(res.contentType).toMatch(/text\/plain/);
    const lines = res.body.trim().split("\n");
    expect(lines[0]).toBe("MMXM|1");
    const meta = lineOf(res.body, "META")[0].split("|");
    expect(meta[1]).toBe(plan.pair);
    expect(meta[2]).toBe("context");
    expect(meta.length).toBeGreaterThanOrEqual(10);
    expect(lineOf(res.body, "SETUP")).toHaveLength(0);
    const json = JSON.parse(handleMarkupRequest({ pair: plan.pair, format: "json" }, c).body);
    expect(json.source).toBe("context");
    expect(json.setup).toBeNull();
    expect(json.markers).toEqual([]);
  });

  it("current live setup (no stored alert) is served as 'setup' with zones, markers and levels", () => {
    const res = handleMarkupRequest({ symbol: plan.pair.replace("/", "") + ".m", format: "mt5" }, ctx);
    expect(res.status).toBe(200);
    expect(lineOf(res.body, "META")[0].split("|")[2]).toBe("setup");
    const s = lineOf(res.body, "SETUP")[0].split("|");
    expect(s).toHaveLength(20);
    expect(decodeURIComponent(s[1])).toBe(plan.id);
    expect(s[2]).toBe(plan.direction);
    expect(s[3]).toBe(plan.grade);
    expect(s[7]).toBe("setup_active");
    expect(Number(s[9])).toBeCloseTo(plan.entryLow, 5);
    expect(Number(s[10])).toBeCloseTo(plan.entryHigh, 5);
    expect(Number(s[11])).toBeCloseTo(plan.stop, 5);
    expect(Number(s[12])).toBeCloseTo(plan.partial, 5);
    expect(Number(s[13])).toBeCloseTo(plan.dol, 5);
    expect(lineOf(res.body, "ZONE").length).toBeGreaterThanOrEqual(1);
    expect(lineOf(res.body, "ZONE")[0].split("|")).toHaveLength(7);
    const markers = lineOf(res.body, "MARKER").map((l) => l.split("|"));
    expect(markers.length).toBeGreaterThanOrEqual(4);
    for (const m of markers) {
      expect(m).toHaveLength(8);
      expect(["above", "below"]).toContain(m[6]);
    }
    expect(markers.map((m) => m[2])).toEqual(expect.arrayContaining(["sweep", "cisd", "displacement", "alert"]));
  });

  it("rejected plan is tagged 'watching'", () => {
    const watching = { ...hit, setup: null, rejected: { ...plan, rrOk: false, rejectedReason: "RR below 1:2 | too tight" } } as PairScan;
    const res = handleMarkupRequest({ symbol: "EURUSD", format: "mt5" }, ctxOf(watching, []).nowSec ? { ...ctxOf(watching, []), state: stateWith([{ ...watching, pair: "EUR/USD" }]) } : ctx);
    const meta = lineOf(res.body, "META")[0].split("|");
    expect(meta[2]).toBe("watching");
    expect(lineOf(res.body, "SETUP")[0].split("|")[7]).toBe("watching");
    expect(lineOf(res.body, "NOTE")[0]).not.toMatch(/\|.*\|/);
  });

  it("newest real alert wins, merged live (tradeStatus + format round trip), JSON and pipe formats agree", () => {
    const test = alertFor({ ...plan, id: "test-old" } as TradePlan, { telegram: "test", testKind: "oanda-history", createdAt: now - 10 });
    const real = alertFor(plan);
    const c = ctxOf(hit, [real, test]);
    const j = JSON.parse(handleMarkupRequest({ pair: plan.pair, format: "json" }, c).body);
    expect(j.source).toBe("alert");
    expect(j.alertId).toBe(plan.id);
    expect(j.setup.tradeStatus).toBeTruthy();
    expect(j.setup.entryLow).toBe(plan.entryLow);
    const t = handleMarkupRequest({ pair: plan.pair, format: "mt5" }, c).body;
    expect(lineOf(t, "META")[0].split("|")[2]).toBe("alert");
    expect(lineOf(t, "META")[0].split("|")[15]).toBe(encodeURIComponent(plan.id));
    expect(lineOf(t, "MARKER")).toHaveLength(j.markers.length);
    expect(lineOf(t, "ZONE")).toHaveLength(j.zones.length);
    // no pipes or stray newlines inside any record
    for (const l of t.trim().split("\n")) expect(l).toMatch(/^(MMXM|META|SETUP|ZONE|MARKER|NOTE)\|/);
    // default format is JSON
    expect(handleMarkupRequest({ pair: plan.pair }, c).contentType).toMatch(/json/);
    // explicit ?alert= can inspect a test alert
    expect(JSON.parse(handleMarkupRequest({ pair: plan.pair, alert: "test-old" }, c).body).alertId).toBe("test-old");
  });

  it("alerts older than 24h fall back to the live setup; demo feed never draws levels", () => {
    const stale = alertFor(plan, { createdAt: now - 30 * 3600 });
    expect(buildMt5Markup(plan.pair, ctxOf(hit, [stale])).source).toBe("setup");
    const demo = { ...ctxOf(hit, [alertFor(plan)]) };
    demo.state = stateWith([{ ...hit, source: "DEMO" } as PairScan]);
    const m = buildMt5Markup(plan.pair, demo);
    expect(m.source).toBe("demo");
    expect(m.setup).toBeNull();
    expect(serializeMt5(m)).not.toMatch(/\nSETUP\|/);
  });
});

describe("MMXM_Dashboard_Markup.mq5", () => {
  const src = fs.readFileSync("mt5/MMXM_Dashboard_Markup.mq5", "utf8");
  it("is a read-only EA: declares itself read-only, uses WebRequest + timer, never trades", () => {
    expect(src).toMatch(/#property strict/);
    expect(src).toMatch(/#property description "MMXM Dashboard Live Visual Markup \(Read-Only - No Trading\)"/);
    expect(src).toMatch(/WebRequest\("GET"/);
    expect(src).toMatch(/EventSetTimer/);
    expect(src).not.toMatch(/Order(Send|Check|Calc)|PositionOpen|PositionClose|PositionModify|CTrade|Trade\.mqh|trade\/Trade/i);
    for (const input of ["DashboardUrl", "PollSeconds", "PairOverride", "BrokerOffsetOverrideHours", "ShowHudPanel", "ShowZones", "ShowMarkers"]) {
      expect(src).toContain(input);
    }
    expect(src).toContain('#define PFX "MMXM_"');
    expect(src).toMatch(/OnDeinit[\s\S]*ClearAll\(false\)/);
    expect(src).toContain("4060");
    expect(/[^\x00-\x7f]/.test(src)).toBe(false);
  });
});
