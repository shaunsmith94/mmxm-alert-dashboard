import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TradePlan } from "../src/mmxm/types";
import {
  __resetAutoTradeState,
  __setAutoTradeDeps,
  calculateLotSize,
  decideEntry,
  executeAutoTrade,
  fixed2RTarget,
  getAutoTradeStatus,
  isDemoAccount,
  pickEurusdSymbol,
  setAutoTradeEnabled,
  testAutoTradeConnection,
} from "../server/metaapi";

const ACCOUNT = "acc-123";
const TOKEN = "secret-token-should-never-leak";

interface MockOpts {
  info?: Record<string, unknown>;
  symbols?: string[];
  positions?: { symbol: string }[];
  orders?: { symbol: string }[];
  bid?: number;
  ask?: number;
  spec?: Record<string, unknown>;
  tradeResponse?: Record<string, unknown>;
}

interface Call {
  url: string;
  method: string;
  body: any;
}

function mockMetaApi(opts: MockOpts = {}): { calls: Call[]; fetch: (url: string, init?: RequestInit) => Promise<Response> } {
  const calls: Call[] = [];
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  const fetch = async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.includes("mt-provisioning-api")) return json({ _id: ACCOUNT, region: "london" });
    if (url.endsWith("/account-information")) {
      return json({
        type: "ACCOUNT_TRADE_MODE_DEMO",
        server: "ICMarketsSC-Demo",
        broker: "IC Markets",
        currency: "USD",
        balance: 100000,
        equity: 100000,
        tradeAllowed: true,
        ...(opts.info ?? {}),
      });
    }
    if (url.endsWith("/symbols")) return json(opts.symbols ?? ["EURUSD", "GBPUSD", "USDJPY"]);
    if (url.endsWith("/positions")) return json(opts.positions ?? []);
    if (url.endsWith("/orders")) return json(opts.orders ?? []);
    if (url.endsWith("/specification")) {
      return json({
        symbol: "EURUSD",
        tickSize: 0.00001,
        contractSize: 100000,
        minVolume: 0.01,
        maxVolume: 100,
        volumeStep: 0.01,
        digits: 5,
        profitCurrency: "USD",
        allowedExpirationModes: ["SYMBOL_EXPIRATION_GTC", "SYMBOL_EXPIRATION_SPECIFIED"],
        ...(opts.spec ?? {}),
      });
    }
    if (url.endsWith("/current-price")) return json({ symbol: "EURUSD", bid: opts.bid ?? 1.06908, ask: opts.ask ?? 1.06909 });
    if (url.endsWith("/trade") && method === "POST") {
      return json(opts.tradeResponse ?? { numericCode: 10009, stringCode: "TRADE_RETCODE_DONE", orderId: "555" });
    }
    return json({ error: "unexpected " + url }, 404);
  };
  return { calls, fetch };
}

/** Today's EUR/USD short: ideal 1.06906–1.06910, SL 1.06964, acceptable down to 1.06885. */
function sellPlan(overrides: Partial<TradePlan> = {}): TradePlan {
  return {
    id: "plan-sell-1",
    pair: "EUR/USD",
    direction: "sell",
    grade: "A+",
    cisdMode: "standard",
    session: "London",
    entryLow: 1.06906,
    entryHigh: 1.0691,
    entry: 1.06908,
    stop: 1.06964,
    partial: 1.06867,
    dol: 1.06727,
    rr: 3.26,
    rrOk: true,
    rejectedReason: null,
    triggerTime: 0,
    notes: [],
    acceptableEntryLow: 1.06885,
    acceptableEntryHigh: 1.0691,
    doNotChasePrice: 1.06885,
    target2R: 1.06796,
    ...overrides,
  } as TradePlan;
}

/** BUY mirror: ideal 1.10000–1.10004, SL 1.09950, acceptable up to 1.10030. */
function buyPlan(overrides: Partial<TradePlan> = {}): TradePlan {
  return {
    ...sellPlan(),
    id: "plan-buy-1",
    direction: "buy",
    entryLow: 1.1,
    entryHigh: 1.10004,
    entry: 1.10002,
    stop: 1.0995,
    partial: 1.1015,
    dol: 1.103,
    acceptableEntryLow: 1.1,
    acceptableEntryHigh: 1.1003,
    doNotChasePrice: 1.1003,
    target2R: 1.10106,
    ...overrides,
  } as TradePlan;
}

const telegram = vi.fn(async () => "sent");

beforeEach(() => {
  process.env.METAAPI_TOKEN = TOKEN;
  process.env.METAAPI_ACCOUNT_ID = ACCOUNT;
  delete process.env.METAAPI_REGION;
  process.env.AUTO_TRADE_ENABLED = "true";
  delete process.env.AUTO_TRADE_RISK_PCT;
  delete process.env.AUTO_TRADE_MAX_LIMIT_MIN;
  delete process.env.METAAPI_DEMO_ONLY;
  __resetAutoTradeState({ clearDisk: true });
  telegram.mockClear();
  __setAutoTradeDeps({ telegram });
});

afterEach(() => {
  delete process.env.METAAPI_TOKEN;
  delete process.env.METAAPI_ACCOUNT_ID;
  delete process.env.AUTO_TRADE_ENABLED;
  __resetAutoTradeState({ clearDisk: true });
});

const tradeCalls = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/trade"));

describe("demo-only lock", () => {
  it("rejects live accounts and accepts demo accounts", () => {
    expect(isDemoAccount({ type: "ACCOUNT_TRADE_MODE_REAL", server: "ICMarketsSC-Live" })).toBe(false);
    expect(isDemoAccount({ type: "ACCOUNT_TRADE_MODE_REAL", server: "Broker-Demo" })).toBe(false);
    expect(isDemoAccount({ type: "ACCOUNT_TRADE_MODE_CONTEST", server: "Broker-Live" })).toBe(false);
    expect(isDemoAccount({ type: "ACCOUNT_TRADE_MODE_DEMO", server: "Anything" })).toBe(true);
    expect(isDemoAccount({ server: "Pepperstone-Demo" })).toBe(true);
    expect(isDemoAccount({ server: "OANDA-Practice" })).toBe(true);
  });

  it("refuses to place an order on a live/real account", async () => {
    const m = mockMetaApi({ info: { type: "ACCOUNT_TRADE_MODE_REAL", server: "ICMarketsSC-Live01" } });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    expect(res?.status).toBe("refused");
    expect(res?.reason).toMatch(/demo-only lock/);
    expect(tradeCalls(m.calls)).toHaveLength(0);
    expect(telegram).toHaveBeenCalledWith(expect.stringContaining("Demo auto-trade refused"));
  });

  it("places on a demo account", async () => {
    const m = mockMetaApi();
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    expect(res?.status).toBe("placed");
    expect(tradeCalls(m.calls)).toHaveLength(1);
    // Region auto-resolved via provisioning API.
    expect(m.calls.some((c) => c.url.includes("mt-provisioning-api"))).toBe(true);
    expect(m.calls.some((c) => c.url.startsWith("https://mt-client-api-v1.london.agiliumtrade.ai/"))).toBe(true);
  });
});

describe("lot sizing", () => {
  const spec = { tickSize: 0.00001, tickValue: 1, minVolume: 0.01, maxVolume: 100, volumeStep: 0.01 };
  it("$100k balance, 5.0 pip SL → 20.00 lots", () => {
    const r = calculateLotSize({ balance: 100000, equity: 100000, riskPct: 1, entry: 1.1, stop: 1.1005, ...spec });
    expect(r.volume).toBe(20);
  });
  it("$50k balance, 5.6 pip SL → 8.92 lots floored to 0.01 step", () => {
    const r = calculateLotSize({ balance: 50000, equity: 50000, riskPct: 1, entry: 1.06908, stop: 1.06964, ...spec });
    expect(r.raw).toBeCloseTo(8.92857, 4);
    expect(r.volume).toBe(8.92);
  });
  it("uses the lower of balance and equity and never rounds up", () => {
    const r = calculateLotSize({ balance: 100000, equity: 50000, riskPct: 1, entry: 1.06908, stop: 1.06964, ...spec });
    expect(r.volume).toBe(8.92);
  });
  it("refuses when broker minimum volume would exceed the risk budget", () => {
    const r = calculateLotSize({ balance: 10, equity: 10, riskPct: 1, entry: 1.1, stop: 1.1005, ...spec });
    expect(r.volume).toBeNull();
  });

  it("sends the sized volume on the order (contract size derived tick value)", async () => {
    const m = mockMetaApi({ info: { balance: 50000, equity: 50000 }, bid: 1.06908, ask: 1.0691 });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    expect(res?.status).toBe("placed");
    expect(tradeCalls(m.calls)[0].body.volume).toBe(8.92);
  });
});

describe("guards", () => {
  it("maps broker EURUSD symbols", () => {
    expect(pickEurusdSymbol(["GBPUSD", "EURUSDm"])).toBe("EURUSDm");
    expect(pickEurusdSymbol(["EURUSD.a", "EURUSD"])).toBe("EURUSD");
    expect(pickEurusdSymbol(["EURUSDJPY"])).toBeNull();
  });

  it("skips when an EURUSD position is open", async () => {
    const m = mockMetaApi({ positions: [{ symbol: "EURUSD" }] });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    expect(res?.status).toBe("skipped");
    expect(res?.reason).toBe("already have active position/order");
    expect(tradeCalls(m.calls)).toHaveLength(0);
  });

  it("skips when an EURUSD pending order exists (broker suffix)", async () => {
    const m = mockMetaApi({ symbols: ["EURUSD.a", "GBPUSD"], orders: [{ symbol: "EURUSD.a" }] });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    expect(res?.reason).toBe("already have active position/order");
    expect(tradeCalls(m.calls)).toHaveLength(0);
  });

  it("never trades GBP/USD, test alerts or heads-ups", async () => {
    const m = mockMetaApi();
    __setAutoTradeDeps({ fetch: m.fetch });
    expect(await executeAutoTrade(sellPlan({ pair: "GBP/USD" }))).toBeNull();
    expect(await executeAutoTrade(sellPlan(), { isTest: true })).toBeNull();
    expect(await executeAutoTrade(sellPlan(), { isHeadsUp: true })).toBeNull();
    expect(m.calls).toHaveLength(0);
  });

  it("kill switch OFF suppresses all orders", async () => {
    const m = mockMetaApi();
    __setAutoTradeDeps({ fetch: m.fetch });
    setAutoTradeEnabled(false);
    const res = await executeAutoTrade(sellPlan());
    expect(res?.status).toBe("skipped");
    expect(res?.reason).toMatch(/kill switch is OFF/);
    expect(m.calls).toHaveLength(0);
    expect(telegram).not.toHaveBeenCalled();
    setAutoTradeEnabled(true);
    expect((await executeAutoTrade(sellPlan()))?.status).toBe("placed");
  });

  it("does nothing when MetaApi keys are not configured", async () => {
    delete process.env.METAAPI_TOKEN;
    const m = mockMetaApi();
    __setAutoTradeDeps({ fetch: m.fetch });
    expect(await executeAutoTrade(sellPlan())).toBeNull();
    expect(m.calls).toHaveLength(0);
    const status = await getAutoTradeStatus();
    expect(status.configured).toBe(false);
    expect(JSON.stringify(status)).not.toContain(TOKEN);
  });
});

describe("entry decision and orders", () => {
  it("market order when SELL bid is inside the acceptable range, fixed 1:2 TP from fill", async () => {
    const m = mockMetaApi({ bid: 1.069, ask: 1.06902 });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    const body = tradeCalls(m.calls)[0].body;
    expect(body.actionType).toBe("ORDER_TYPE_SELL");
    expect(body.stopLoss).toBe(1.06964);
    expect(body.takeProfit).toBe(fixed2RTarget("sell", 1.069, 1.06964));
    expect(body.takeProfit).toBe(1.06772);
    expect(body.openPrice).toBeUndefined();
    expect(res?.status).toBe("placed");
    expect(telegram).toHaveBeenCalledWith(expect.stringContaining("Auto-placed on demo"));
  });

  it("market order when BUY ask is inside the acceptable range", async () => {
    const m = mockMetaApi({ bid: 1.10008, ask: 1.1001 });
    __setAutoTradeDeps({ fetch: m.fetch });
    await executeAutoTrade(buyPlan());
    const body = tradeCalls(m.calls)[0].body;
    expect(body.actionType).toBe("ORDER_TYPE_BUY");
    expect(body.stopLoss).toBe(1.0995);
    expect(body.takeProfit).toBe(1.1013);
  });

  it("SELL limit with 30m expiry when price is still below the zone awaiting pullback up", async () => {
    const before = Date.now();
    const m = mockMetaApi({ bid: 1.0693, ask: 1.06932 });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    const body = tradeCalls(m.calls)[0].body;
    expect(res?.action).toBe("limit");
    expect(body.actionType).toBe("ORDER_TYPE_SELL_LIMIT");
    expect(body.openPrice).toBe(1.06908);
    expect(body.stopLoss).toBe(1.06964);
    expect(body.takeProfit).toBe(1.06796);
    expect(body.expiration.type).toBe("ORDER_TIME_SPECIFIED");
    const exp = Date.parse(body.expiration.time);
    expect(exp).toBeGreaterThanOrEqual(before + 30 * 60_000 - 1000);
    expect(exp).toBeLessThanOrEqual(Date.now() + 30 * 60_000 + 1000);
  });

  it("BUY limit when price is still above the zone awaiting pullback down", async () => {
    const m = mockMetaApi({ bid: 1.1004, ask: 1.10042 });
    __setAutoTradeDeps({ fetch: m.fetch });
    await executeAutoTrade(buyPlan());
    const body = tradeCalls(m.calls)[0].body;
    expect(body.actionType).toBe("ORDER_TYPE_BUY_LIMIT");
    expect(body.openPrice).toBe(1.10002);
    expect(body.takeProfit).toBe(1.10106);
  });

  it("skips when SELL price moved past doNotChasePrice", async () => {
    const m = mockMetaApi({ bid: 1.0687, ask: 1.06872 });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    expect(res?.status).toBe("skipped");
    expect(res?.reason).toBe("price moved past acceptable >=1:2 RR entry range");
    expect(tradeCalls(m.calls)).toHaveLength(0);
    expect(telegram).toHaveBeenCalledWith(expect.stringContaining("Demo auto-trade skipped"));
  });

  it("skips when BUY price already dropped below the acceptable range", async () => {
    const m = mockMetaApi({ bid: 1.0999, ask: 1.09992 });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(buyPlan());
    expect(res?.reason).toBe("price moved past acceptable >=1:2 RR entry range");
    expect(tradeCalls(m.calls)).toHaveLength(0);
  });

  it("skips when price is at/through the protected stop", () => {
    expect(decideEntry(sellPlan(), { bid: 1.06965, ask: 1.06967 }).kind).toBe("skip");
    expect(decideEntry(buyPlan(), { bid: 1.09948, ask: 1.0995 }).kind).toBe("skip");
  });

  it("logs broker rejections as failed", async () => {
    const m = mockMetaApi({ tradeResponse: { numericCode: 10019, stringCode: "TRADE_RETCODE_NO_MONEY", message: "No money" } });
    __setAutoTradeDeps({ fetch: m.fetch });
    const res = await executeAutoTrade(sellPlan());
    expect(res?.status).toBe("failed");
    const status = await getAutoTradeStatus();
    expect(status.recentExecutions[0].status).toBe("failed");
  });
});

describe("connection test", () => {
  it("is read-only and reports demo status and symbol mapping", async () => {
    const m = mockMetaApi({ symbols: ["EURUSD.a", "GBPUSD"] });
    __setAutoTradeDeps({ fetch: m.fetch });
    const r = await testAutoTradeConnection();
    expect(r.ok).toBe(true);
    expect(r.demoAllowed).toBe(true);
    expect(r.region).toBe("london");
    expect(r.accountSummary?.eurusdSymbol).toBe("EURUSD.a");
    expect(m.calls.every((c) => c.method === "GET")).toBe(true);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it("reports not connected without keys", async () => {
    delete process.env.METAAPI_ACCOUNT_ID;
    const r = await testAutoTradeConnection();
    expect(r.configured).toBe(false);
  });
});
