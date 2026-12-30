import { beforeEach, describe, expect, it } from "vitest";
import {
  DAILY_STOP_MESSAGE,
  formatAutoTradeResult,
  formatIdea1Outcome,
  formatSimpleAlert,
  formatSimpleHeadsUp,
} from "../src/mmxm/telegramFormat";
import { cetDay, dailyStopActive, mergePoolBars } from "../src/mmxm/idea1";
import { __resetIdea1, __setIdea1Deps, decideIdea1, idea1Message, simulateOption2Fixed2R, type Idea1Record } from "../server/idea1Live";
import {
  __resetAutoTradeState,
  __setAutoTradeDeps,
  executeAutoTrade,
  executeIdea1Trade,
  setAutoTradeEnabled,
} from "../server/metaapi";
import type { Candle, TradePlan } from "../src/mmxm/types";

describe("simplified Telegram format", () => {
  it("Option 2 alert is exactly Method, Entry, TP, RR, SL", () => {
    expect(
      formatSimpleAlert({ pair: "EUR/USD", direction: "sell", method: "option2", entry: 1.1742, tp: 1.1715, sl: 1.17528, rr: 2 }),
    ).toBe(["EUR/USD SELL", "Method: Option 2 (1H EQ + 15m soup)", "Entry: 1.17420", "TP: 1.17150", "RR: 1:2", "SL: 1.17528"].join("\n"));
  });
  it("Idea 1 shows the actual RR to the DOL to 1 decimal and the auto-placed line", () => {
    const text = formatSimpleAlert({
      pair: "EUR/USD",
      direction: "buy",
      method: "idea1",
      entry: 1.16801,
      tp: 1.17219,
      sl: 1.16721,
      rr: 5.225,
      autoPlaced: true,
    });
    expect(text).toBe(
      ["EUR/USD BUY", "Method: Idea 1 (session open)", "Entry: 1.16801", "TP: 1.17219", "RR: 1:5.2", "SL: 1.16721", "Auto-placed on demo"].join("\n"),
    );
  });
  it("heads-up, daily stop and results are one line", () => {
    expect(formatSimpleHeadsUp({ pair: "EUR/USD", direction: "sell", method: "option2" })).toBe("Heads-up: EUR/USD SELL setup forming (Option 2)");
    expect(DAILY_STOP_MESSAGE).toBe("Daily stop hit, no more trades today");
    expect(formatIdea1Outcome({ direction: "sell", status: "loss", r: -1 })).toBe("Idea 1 result: EUR/USD SELL LOSS -1R");
    expect(formatAutoTradeResult({ status: "placed", pair: "EUR/USD", direction: "sell", reason: "", action: "limit", volume: 1, entry: 1.1 }).split("\n")).toHaveLength(1);
    expect(formatAutoTradeResult({ status: "skipped", pair: "EUR/USD", direction: "buy", reason: "x" }).split("\n")).toHaveLength(1);
  });
});

const cand = (over: Partial<Idea1Record> = {}): Idea1Record => ({
  id: "idea1|5m|buy|1|2",
  tf: "5m",
  win: "lon",
  day: "2026-12-30",
  direction: "buy",
  confirmT: 1000,
  winEndT: 5000,
  curClose: 1.1,
  sweepExtreme: 1.099,
  sweptPool: "asia_l",
  entry: 1.1005,
  stop: 1.0997,
  stopDist: 0.0008,
  dol: 1.1035,
  rr: 3.75,
  alertedAt: 1000,
  message: "",
  telegram: "sent",
  status: "pending",
  fillT: null,
  exitT: null,
  r: null,
  ...over,
});

describe("Idea 1 portfolio rules", () => {
  beforeEach(() => __resetIdea1(0));
  it("blocks a second active Idea 1 alert", () => {
    expect(decideIdea1(cand({ id: "new" }), [cand({ status: "open" })], [], 2000, false).reason).toBe("max 1 active");
    expect(decideIdea1(cand({ id: "new" }), [cand({ status: "pending" })], [], 2000, false).take).toBe(false);
  });
  it("allows Idea 1 while an Option 2 trade is open (1 active per method)", () => {
    expect(decideIdea1(cand({ id: "new" }), [], [], 2000, true).take).toBe(true);
  });
  it("max 2 per UTC day, expired unfilled alerts not counted", () => {
    const a = cand({ id: "a", status: "loss" });
    const b = cand({ id: "b", status: "win" });
    expect(decideIdea1(cand({ id: "c" }), [a, b], [], 2000, false).reason).toBe("max 2 per day");
    expect(decideIdea1(cand({ id: "c" }), [a, cand({ id: "b", status: "expired" })], [], 2000, false).take).toBe(true);
  });
  it("1-loss daily stop uses the CET day and only losses closed before now", () => {
    const noon = Date.UTC(2026, 11, 30, 12) / 1000;
    expect(dailyStopActive([{ exitT: noon - 3600 }], noon)).toBe(true);
    expect(dailyStopActive([{ exitT: noon + 3600 }], noon)).toBe(false);
    // 23:30 UTC on 29 Dec is already 30 Dec in Prague (CET = UTC+1).
    const late = Date.UTC(2026, 11, 29, 23, 30) / 1000;
    expect(cetDay(late)).toBe("2026-12-30");
    expect(decideIdea1(cand({ id: "n" }), [], [{ exitT: noon - 60 }], noon, false).reason).toBe("daily stop");
  });
  it("message uses the DOL target and 1-decimal RR", () => {
    expect(idea1Message(cand())).toContain("TP: 1.10350\nRR: 1:3.8\nSL: 1.09970");
  });
  it("pool bars use 1m where available and older 5m before that", () => {
    const m1: Candle[] = [{ time: 6000, open: 1, high: 1, low: 1, close: 1, volume: 0 }];
    const m5: Candle[] = [
      { time: 5400, open: 1, high: 1, low: 1, close: 1, volume: 0 },
      { time: 5700, open: 1, high: 1, low: 1, close: 1, volume: 0 },
      { time: 6000, open: 1, high: 1, low: 1, close: 1, volume: 0 },
    ];
    expect(mergePoolBars(m1, m5).map((c) => c.time)).toEqual([5400, 5700, 6000]);
  });
});

describe("Option 2 outcome at fixed 1:2", () => {
  const plan = { direction: "buy", entry: 1.1, stop: 1.099, dol: 1.105 } as TradePlan;
  const bar = (time: number, high: number, low: number): Candle => ({ time, open: low, high, low, close: high, volume: 0 });
  it("win when 2R trades before SL", () => {
    const s = simulateOption2Fixed2R(plan, 0, [bar(60, 1.1001, 1.0999), bar(120, 1.1021, 1.1005)], 600);
    expect(s.status).toBe("win");
  });
  it("loss when SL trades first, even if the DOL is further", () => {
    const s = simulateOption2Fixed2R(plan, 0, [bar(60, 1.1001, 1.0999), bar(120, 1.1005, 1.0989)], 600);
    expect(s.status).toBe("loss");
  });
  it("expires unfilled after 30 minutes", () => {
    const s = simulateOption2Fixed2R(plan, 0, [bar(60, 1.1015, 1.1005)], 3600);
    expect(s.status).toBe("expired");
  });
});

function mockMetaApi(opts: { info?: Record<string, unknown>; positions?: any[]; orders?: any[]; bid?: number; ask?: number } = {}) {
  const calls: { url: string; method: string; body: any }[] = [];
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetch = async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.includes("mt-provisioning-api")) return json({ region: "london" });
    if (url.endsWith("/account-information"))
      return json({ type: "ACCOUNT_TRADE_MODE_DEMO", server: "Demo", balance: 100000, equity: 100000, tradeAllowed: true, ...(opts.info ?? {}) });
    if (url.endsWith("/symbols")) return json(["EURUSD"]);
    if (url.endsWith("/positions")) return json(opts.positions ?? []);
    if (url.endsWith("/orders")) return json(opts.orders ?? []);
    if (url.endsWith("/specification"))
      return json({ symbol: "EURUSD", tickSize: 0.00001, contractSize: 100000, minVolume: 0.01, maxVolume: 100, volumeStep: 0.01, digits: 5, profitCurrency: "USD", allowedExpirationModes: ["SYMBOL_EXPIRATION_SPECIFIED"] });
    if (url.endsWith("/current-price")) return json({ bid: opts.bid ?? 1.1012, ask: opts.ask ?? 1.1013 });
    if (url.endsWith("/trade")) return json({ numericCode: 10009, stringCode: "TRADE_RETCODE_DONE", orderId: "777" });
    return json({});
  };
  return { calls, fetch };
}
const trades = (calls: { url: string; method: string; body: any }[]) => calls.filter((c) => c.url.endsWith("/trade") && c.method === "POST");
const req = { id: "idea1|5m|buy|1|2", direction: "buy" as const, entry: 1.1005, stop: 1.0997, dol: 1.1035 };

describe("Idea 1 demo auto-placement", () => {
  beforeEach(() => {
    process.env.METAAPI_TOKEN = "t";
    process.env.METAAPI_ACCOUNT_ID = "a";
    process.env.METAAPI_REGION = "london";
    delete process.env.METAAPI_DEMO_ONLY;
    __resetAutoTradeState({ clearDisk: true });
    setAutoTradeEnabled(true);
  });

  it("places a tagged OTE limit with the alert SL, the full DOL TP, 1% risk and 30-min expiry", async () => {
    const m = mockMetaApi();
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    const res = await executeIdea1Trade(req);
    expect(res?.status).toBe("placed");
    expect(res?.method).toBe("idea1");
    const body = trades(m.calls)[0].body;
    expect(body.actionType).toBe("ORDER_TYPE_BUY_LIMIT");
    expect(body.openPrice).toBe(1.1005);
    expect(body.stopLoss).toBe(1.0997);
    expect(body.takeProfit).toBe(1.1035);
    expect(body.comment).toBe("MMXM idea1");
    expect(body.magic).toBe(770001);
    expect(body.expiration.type).toBe("ORDER_TIME_SPECIFIED");
    const mins = (Date.parse(body.expiration.time) - Date.now()) / 60000;
    expect(mins).toBeGreaterThan(28);
    expect(mins).toBeLessThanOrEqual(30.1);
    // 1% of 100000 = 1000 USD risk over 8 pips = 12.5 lots
    expect(body.volume).toBe(12.5);
  });

  it("refuses a real account (demo-only lock)", async () => {
    const m = mockMetaApi({ info: { type: "ACCOUNT_TRADE_MODE_REAL", server: "Live" } });
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    const res = await executeIdea1Trade(req);
    expect(res?.status).toBe("refused");
    expect(trades(m.calls)).toHaveLength(0);
  });

  it("does nothing when the kill switch is OFF", async () => {
    const m = mockMetaApi();
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    setAutoTradeEnabled(false);
    expect(await executeIdea1Trade(req)).toBeNull();
    expect(m.calls).toHaveLength(0);
  });

  it("an open EUR/USD position blocks Idea 1, but a pending Option 2 limit does not", async () => {
    let m = mockMetaApi({ positions: [{ symbol: "EURUSD", comment: "MMXM demo auto" }] });
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    expect((await executeIdea1Trade(req))?.reason).toBe("already have an open EUR/USD position");
    m = mockMetaApi({ orders: [{ symbol: "EURUSD", comment: "MMXM demo auto" }] });
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    expect((await executeIdea1Trade(req))?.status).toBe("placed");
  });

  it("Idea 1 limit expires at the session window end", async () => {
    const m = mockMetaApi();
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    const end = Math.floor(Date.now() / 1000) + 50 * 60;
    expect((await executeIdea1Trade({ ...req, expiresAtSec: end }))?.status).toBe("placed");
    const body = trades(m.calls)[0].body;
    expect(Math.abs(Date.parse(body.expiration.time) / 1000 - end)).toBeLessThan(2);
  });

  it("Option 2 is blocked by an open Idea 1 position but not by a pending Idea 1 limit", async () => {
    const plan = {
      id: "p", pair: "EUR/USD", direction: "sell", grade: "A+", cisdMode: "standard", session: "London",
      entryLow: 1.1012, entryHigh: 1.1014, entry: 1.1013, stop: 1.1019, partial: 1.1005, dol: 1.0995, rr: 3, rrOk: true,
    } as unknown as TradePlan;
    let m = mockMetaApi({ positions: [{ symbol: "EURUSD", comment: "MMXM idea1", magic: 770001 }], bid: 1.1012, ask: 1.1013 });
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    const a = await executeAutoTrade(plan);
    expect(a?.reason).toBe("already have active position/order");
    m = mockMetaApi({ orders: [{ symbol: "EURUSD", comment: "MMXM idea1", magic: 770001 }], bid: 1.1012, ask: 1.1013 });
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    expect((await executeAutoTrade(plan))?.reason).not.toBe("already have active position/order");
    m = mockMetaApi({ positions: [{ symbol: "EURUSD", comment: "MMXM demo auto" }], bid: 1.1012, ask: 1.1013 });
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    expect((await executeAutoTrade(plan))?.reason).toBe("already have active position/order");
  });

  it("skips when price is already through the OTE limit", async () => {
    const m = mockMetaApi({ bid: 1.1003, ask: 1.1004 });
    __setAutoTradeDeps({ fetch: m.fetch, telegram: async () => undefined });
    expect((await executeIdea1Trade(req))?.status).toBe("skipped");
    expect(trades(m.calls)).toHaveLength(0);
  });
});

void __setIdea1Deps;
