import fs from "node:fs";
import path from "node:path";
import type { TradePlan } from "../src/mmxm/types";
import { computeEntryRange } from "../src/mmxm/engine";
import { sendTelegram } from "./telegram";
import { formatAutoTradeResult } from "../src/mmxm/telegramFormat";
import { ALERT_ENABLED_PAIRS } from "../src/mmxm/types";

/**
 * MetaApi MT5 DEMO auto-execution (opt-in).
 *
 * Inactive unless METAAPI_TOKEN and METAAPI_ACCOUNT_ID are set, and it never places an order unless
 * the kill switch is ON (AUTO_TRADE_ENABLED="true" at boot, or toggled on from the dashboard).
 * Hard rails: demo-only lock, EUR/USD only (GBP/USD is muted and kept for SMT only), no test or
 * heads-up alerts, max 1 active EURUSD position/order, 1% risk sized DOWN to the broker volume step,
 * fixed 1:2 TP, 30-minute limit expiry.
 */

const DATA_DIR = path.resolve(process.cwd(), "data");
const LOG_FILE = path.join(DATA_DIR, "autotrade.json");
const MAX_LOG = 100;
const PROVISIONING_URL = "https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai";

/** Pairs whose trade alerts may be auto-executed. GBP/USD is muted (SMT confirmation only). */
export const AUTO_TRADE_PAIRS: readonly string[] = ALERT_ENABLED_PAIRS;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AutoTradeConfig {
  token: string | null;
  accountId: string | null;
  region: string | null;
  enabledAtBoot: boolean;
  riskPct: number;
  limitExpiryMin: number;
  demoOnly: boolean;
}

export interface AutoTradeContext {
  /** True for replay/test alerts — never auto-traded. */
  isTest?: boolean;
  /** True for pre-entry heads-up alerts — never auto-traded. */
  isHeadsUp?: boolean;
  alertId?: string;
}

export type AutoTradeStatus = "placed" | "skipped" | "failed" | "refused";

export interface AutoTradeLogEntry {
  at: string;
  alertId: string | null;
  pair: string;
  direction: string;
  action: "market" | "limit" | "none";
  symbol: string | null;
  volume: number | null;
  entry: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  status: AutoTradeStatus;
  reason: string;
  orderId?: string | null;
  /** Which method placed it. Absent on older Option 2 entries. */
  method?: "option2" | "idea1";
}

export interface AccountSummary {
  type: string | null;
  server: string | null;
  broker: string | null;
  currency: string | null;
  balance: number | null;
  equity: number | null;
  isDemo: boolean;
  tradeAllowed: boolean | null;
  eurusdSymbol: string | null;
  checkedAt: string;
}

interface StoredState {
  /** Runtime kill-switch override (null = use AUTO_TRADE_ENABLED). */
  enabledOverride: boolean | null;
  executions: AutoTradeLogEntry[];
}

let stored: StoredState = { enabledOverride: null, executions: [] };
let loaded = false;
let accountCache: AccountSummary | null = null;
let regionCache: string | null = null;
let chain: Promise<unknown> = Promise.resolve();

let fetchImpl: FetchLike = (url, init) => fetch(url, init);
let telegramImpl: (text: string) => Promise<unknown> = (text) => sendTelegram(text);

/** Test hooks. */
export function __setAutoTradeDeps(deps: { fetch?: FetchLike; telegram?: (text: string) => Promise<unknown> }): void {
  if (deps.fetch) fetchImpl = deps.fetch;
  if (deps.telegram) telegramImpl = deps.telegram;
}

export function __resetAutoTradeState(opts: { clearDisk?: boolean } = {}): void {
  stored = { enabledOverride: null, executions: [] };
  loaded = true;
  accountCache = null;
  regionCache = null;
  chain = Promise.resolve();
  if (opts.clearDisk) {
    try {
      fs.rmSync(LOG_FILE, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getAutoTradeConfig(env: NodeJS.ProcessEnv = process.env): AutoTradeConfig {
  return {
    token: env.METAAPI_TOKEN?.trim() || null,
    accountId: env.METAAPI_ACCOUNT_ID?.trim() || null,
    region: env.METAAPI_REGION?.trim() || null,
    enabledAtBoot: String(env.AUTO_TRADE_ENABLED ?? "false").trim().toLowerCase() === "true",
    riskPct: num(env.AUTO_TRADE_RISK_PCT, 1),
    limitExpiryMin: num(env.AUTO_TRADE_MAX_LIMIT_MIN, 30),
    demoOnly: String(env.METAAPI_DEMO_ONLY ?? "true").trim().toLowerCase() !== "false",
  };
}

export function isConfigured(cfg = getAutoTradeConfig()): boolean {
  return Boolean(cfg.token && cfg.accountId);
}

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")) as Partial<StoredState>;
    stored = {
      enabledOverride: typeof parsed.enabledOverride === "boolean" ? parsed.enabledOverride : null,
      executions: Array.isArray(parsed.executions) ? parsed.executions.slice(-MAX_LOG) : [],
    };
  } catch {
    stored = { enabledOverride: null, executions: [] };
  }
}

function save(): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    stored.executions = stored.executions.slice(-MAX_LOG);
    fs.writeFileSync(LOG_FILE, JSON.stringify(stored, null, 2));
  } catch (err) {
    console.warn("autotrade log save failed", err);
  }
}

export function isAutoTradeEnabled(): boolean {
  load();
  const cfg = getAutoTradeConfig();
  return stored.enabledOverride ?? cfg.enabledAtBoot;
}

export function setAutoTradeEnabled(enabled: boolean): boolean {
  load();
  stored.enabledOverride = enabled;
  save();
  console.log(`Demo auto-trade kill switch ${enabled ? "ON" : "OFF"}`);
  return isAutoTradeEnabled();
}

// ---------- MetaApi REST ----------

class MetaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function metaGet<T>(url: string, token: string): Promise<T> {
  const res = await fetchImpl(url, { headers: { "auth-token": token, Accept: "application/json" } });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new MetaApiError(`MetaApi GET failed (${res.status})${body ? ": " + body.slice(0, 200) : ""}`, res.status);
  }
  return (await res.json()) as T;
}

async function resolveRegion(cfg: AutoTradeConfig): Promise<string> {
  if (cfg.region) return cfg.region;
  if (regionCache) return regionCache;
  const account = await metaGet<{ region?: string }>(
    `${PROVISIONING_URL}/users/current/accounts/${encodeURIComponent(cfg.accountId!)}`,
    cfg.token!,
  );
  regionCache = account.region || "new-york";
  return regionCache;
}

async function clientBase(cfg: AutoTradeConfig): Promise<string> {
  const region = await resolveRegion(cfg);
  return `https://mt-client-api-v1.${region}.agiliumtrade.ai/users/current/accounts/${encodeURIComponent(cfg.accountId!)}`;
}

interface MetaAccountInfo {
  type?: string;
  server?: string;
  broker?: string;
  currency?: string;
  balance?: number;
  equity?: number;
  tradeAllowed?: boolean;
  accountCurrencyExchangeRate?: number;
}

interface MetaSymbolSpec {
  symbol: string;
  tickSize: number;
  contractSize?: number;
  tickValue?: number;
  lossTickValue?: number;
  minVolume: number;
  maxVolume: number;
  volumeStep: number;
  digits?: number;
  profitCurrency?: string;
  allowedExpirationModes?: string[];
}

interface MetaPrice {
  symbol: string;
  bid: number;
  ask: number;
}

interface MetaPositionOrOrder {
  id?: string;
  symbol?: string;
  comment?: string;
  magic?: number;
}

/** Demo check: type contains DEMO, or the server name looks like demo/practice/trial. REAL type is never demo. */
export function isDemoAccount(info: { type?: string | null; server?: string | null }): boolean {
  const type = String(info.type ?? "").toUpperCase();
  if (type.includes("REAL")) return false;
  if (type.includes("DEMO")) return true;
  return /demo|practice|trial/i.test(String(info.server ?? ""));
}

/** Broker symbol for EUR/USD: EURUSD, EURUSDm, EURUSD.a, EURUSD-ECN, etc. Prefers the plain name. */
export function pickEurusdSymbol(symbols: readonly string[]): string | null {
  const matches = symbols.filter((s) => {
    const u = s.toUpperCase();
    if (!u.startsWith("EURUSD")) return false;
    const rest = u.slice(6);
    // Plain EURUSD, broker suffix after a separator (EURUSD.a, EURUSD-ECN), or a short letter suffix (EURUSDm).
    return rest === "" || /^[^A-Z]/.test(rest) || /^(M|C|I|PRO|ECN|RAW|MICRO)$/.test(rest);
  });
  if (!matches.length) return null;
  const exact = matches.find((s) => s.toUpperCase() === "EURUSD");
  if (exact) return exact;
  return matches.slice().sort((a, b) => a.length - b.length)[0];
}

export const IDEA1_COMMENT = "MMXM idea1";
export const IDEA1_MAGIC = 770001;

export function isIdea1Tagged(p: { comment?: string; magic?: number }): boolean {
  return p.magic === IDEA1_MAGIC || String(p.comment ?? "").startsWith(IDEA1_COMMENT);
}

function sameSymbolFamily(symbol: string | undefined, brokerSymbol: string): boolean {
  if (!symbol) return false;
  if (symbol === brokerSymbol) return true;
  return /^EURUSD/i.test(symbol) && pickEurusdSymbol([symbol]) !== null;
}

function decimalsOf(step: number): number {
  const s = String(step);
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
}

/**
 * 1% (riskPct) lot size, floored to volumeStep so risk never exceeds the target.
 * Returns null when even the broker minimum volume would exceed the risk budget.
 */
export function calculateLotSize(args: {
  balance: number;
  equity: number;
  riskPct: number;
  entry: number;
  stop: number;
  tickSize: number;
  tickValue: number;
  minVolume: number;
  maxVolume: number;
  volumeStep: number;
}): { volume: number | null; raw: number; riskMoney: number; reason?: string } {
  const riskMoney = Math.min(args.balance, args.equity) * (args.riskPct / 100);
  const distance = Math.abs(args.entry - args.stop);
  if (!(distance > 0) || !(args.tickSize > 0) || !(args.tickValue > 0) || !(riskMoney > 0)) {
    return { volume: null, raw: 0, riskMoney, reason: "invalid stop distance or symbol specification" };
  }
  const lossPerLot = (distance / args.tickSize) * args.tickValue;
  const raw = riskMoney / lossPerLot;
  const step = args.volumeStep > 0 ? args.volumeStep : 0.01;
  let volume = Math.floor(raw / step + 1e-9) * step;
  volume = Number(volume.toFixed(decimalsOf(step)));
  if (volume < args.minVolume) {
    return { volume: null, raw, riskMoney, reason: `calculated volume ${raw.toFixed(3)} is below broker minimum ${args.minVolume}` };
  }
  if (volume > args.maxVolume) volume = args.maxVolume;
  return { volume, raw, riskMoney };
}

/** Tick value (account currency, per lot) — uses broker tickValue when present, else contractSize × tickSize for USD-quoted pairs. */
export function resolveTickValue(spec: MetaSymbolSpec, account: MetaAccountInfo): number | null {
  if (typeof spec.lossTickValue === "number" && spec.lossTickValue > 0) return spec.lossTickValue;
  if (typeof spec.tickValue === "number" && spec.tickValue > 0) return spec.tickValue;
  const contract = spec.contractSize;
  if (!(typeof contract === "number" && contract > 0) || !(spec.tickSize > 0)) return null;
  const quoteValue = contract * spec.tickSize; // in profit (quote) currency
  const profitCcy = (spec.profitCurrency || "USD").toUpperCase();
  const acctCcy = (account.currency || "USD").toUpperCase();
  if (profitCcy === acctCcy) return quoteValue;
  // accountCurrencyExchangeRate = account currency → USD. Only safe when profit currency is USD.
  if (profitCcy === "USD" && typeof account.accountCurrencyExchangeRate === "number" && account.accountCurrencyExchangeRate > 0) {
    return quoteValue / account.accountCurrencyExchangeRate;
  }
  return null;
}

export type EntryDecision =
  | { kind: "market"; price: number }
  | { kind: "limit"; price: number }
  | { kind: "skip"; reason: string };

/**
 * Decide market / limit / skip from the live quote.
 * BUY uses ask, SELL uses bid.
 * - inside the acceptable (>=1:2) entry range → market
 * - on the stop side of the ideal zone, still short of the zone (awaiting pullback) → limit at plan.entry
 * - beyond doNotChasePrice on the target side (worse than the >=1:2 boundary) → skip
 * - at/through the protected SL → skip
 */
export function decideEntry(
  plan: Pick<TradePlan, "direction" | "entryLow" | "entryHigh" | "entry" | "stop"> &
    Partial<Pick<TradePlan, "acceptableEntryLow" | "acceptableEntryHigh" | "doNotChasePrice" | "partial" | "dol">>,
  quote: { bid: number; ask: number },
): EntryDecision {
  const buy = plan.direction === "buy";
  const range =
    plan.acceptableEntryLow !== undefined && plan.acceptableEntryHigh !== undefined && plan.doNotChasePrice !== undefined
      ? {
          acceptableEntryLow: plan.acceptableEntryLow,
          acceptableEntryHigh: plan.acceptableEntryHigh,
          doNotChasePrice: plan.doNotChasePrice,
        }
      : computeEntryRange({
          direction: plan.direction,
          entryLow: plan.entryLow,
          entryHigh: plan.entryHigh,
          entry: plan.entry,
          stop: plan.stop,
          partial: plan.partial ?? plan.dol ?? plan.entry,
          dol: plan.dol ?? plan.entry,
        });
  const price = buy ? quote.ask : quote.bid;
  if (!Number.isFinite(price)) return { kind: "skip", reason: "no live quote" };
  const eps = 1e-9;
  if (buy ? price <= plan.stop + eps : price >= plan.stop - eps) {
    return { kind: "skip", reason: "price already at/through the protected stop" };
  }
  if (price >= range.acceptableEntryLow - eps && price <= range.acceptableEntryHigh + eps) {
    return { kind: "market", price };
  }
  if (buy) {
    // Above the acceptable top: pullback down into the zone has not happened yet → buy limit.
    if (price > range.acceptableEntryHigh) return { kind: "limit", price: plan.entry };
    // Below the acceptable bottom (target side): already ran away from entry.
    return { kind: "skip", reason: "price moved past acceptable >=1:2 RR entry range" };
  }
  // SELL: above the acceptable top (stop side) → awaiting pullback up → sell limit.
  if (price > range.acceptableEntryHigh) return { kind: "limit", price: plan.entry };
  // Below doNotChasePrice (target side) → chased away.
  return { kind: "skip", reason: "price moved past acceptable >=1:2 RR entry range" };
}

export function fixed2RTarget(direction: "buy" | "sell", entry: number, stop: number, digits = 5): number {
  const tp = direction === "buy" ? entry + 2 * (entry - stop) : entry - 2 * (stop - entry);
  return Number(tp.toFixed(digits));
}

function roundPrice(p: number, digits = 5): number {
  return Number(p.toFixed(digits));
}

// ---------- logging ----------

async function record(entry: AutoTradeLogEntry, notify: boolean): Promise<AutoTradeLogEntry> {
  load();
  stored.executions = [...stored.executions, entry].slice(-MAX_LOG);
  save();
  const tag = `${entry.pair} ${entry.direction.toUpperCase()}`;
  console.log(`[autotrade] ${entry.status.toUpperCase()} ${tag} ${entry.action} — ${entry.reason}`);
  if (notify) {
    const text = formatAutoTradeResult(entry);
    try {
      await telegramImpl(text);
    } catch (err) {
      console.warn("autotrade telegram failed", err);
    }
  }
  return entry;
}

function baseEntry(plan: TradePlan, alertId: string | null): AutoTradeLogEntry {
  return {
    at: new Date().toISOString(),
    alertId,
    pair: plan.pair,
    direction: plan.direction,
    action: "none",
    symbol: null,
    volume: null,
    entry: null,
    stopLoss: plan.stop ?? null,
    takeProfit: null,
    status: "skipped",
    reason: "",
  };
}

// ---------- main ----------

async function executeInner(plan: TradePlan, ctx: AutoTradeContext): Promise<AutoTradeLogEntry | null> {
  const cfg = getAutoTradeConfig();
  const alertId = ctx.alertId ?? plan.id ?? null;

  // Never act on tests, heads-ups, muted pairs, or RR-rejected plans. Silent (no log spam).
  if (ctx.isTest || ctx.isHeadsUp) return null;
  if (!AUTO_TRADE_PAIRS.includes(plan.pair)) return null;
  if (plan.rrOk === false) return null;

  // Not connected yet: stay completely quiet so the dashboard behaves as before.
  if (!isConfigured(cfg)) return null;

  const enabled = isAutoTradeEnabled();
  if (!enabled) {
    return record({ ...baseEntry(plan, alertId), reason: "auto-trade kill switch is OFF" }, false);
  }

  const token = cfg.token!;
  try {
    const base = await clientBase(cfg);
    const info = await metaGet<MetaAccountInfo>(`${base}/account-information`, token);
    const demo = isDemoAccount(info);
    accountCache = {
      type: info.type ?? null,
      server: info.server ?? null,
      broker: info.broker ?? null,
      currency: info.currency ?? null,
      balance: info.balance ?? null,
      equity: info.equity ?? null,
      isDemo: demo,
      tradeAllowed: info.tradeAllowed ?? null,
      eurusdSymbol: accountCache?.eurusdSymbol ?? null,
      checkedAt: new Date().toISOString(),
    };

    if (cfg.demoOnly && !demo) {
      return record(
        {
          ...baseEntry(plan, alertId),
          status: "refused",
          reason: `account is not a demo account (type ${info.type ?? "?"}, server ${info.server ?? "?"}) — demo-only lock`,
        },
        true,
      );
    }
    if (info.tradeAllowed === false) {
      return record({ ...baseEntry(plan, alertId), reason: "trading not allowed on this MT5 account (investor password?)" }, true);
    }

    const symbols = await metaGet<string[]>(`${base}/symbols`, token);
    const symbol = pickEurusdSymbol(Array.isArray(symbols) ? symbols : []);
    if (!symbol) {
      return record({ ...baseEntry(plan, alertId), reason: "EURUSD symbol not found on broker" }, true);
    }
    if (accountCache) accountCache.eurusdSymbol = symbol;

    const [positions, orders] = await Promise.all([
      metaGet<MetaPositionOrOrder[]>(`${base}/positions`, token),
      metaGet<MetaPositionOrOrder[]>(`${base}/orders`, token),
    ]);
    // Max 1 active Option 2 trade. Idea 1 orders (comment "MMXM idea1") do not count, so each method
    // may hold one EUR/USD trade (at most 2 in total). Everything else is unchanged.
    const notIdea1 = (p: MetaPositionOrOrder) => !isIdea1Tagged(p);
    // One open EUR/USD position at a time across both methods. A pending Idea 1 limit does not block
    // Option 2 (pending limits of both methods may coexist); any other pending EURUSD order does.
    const busy =
      (Array.isArray(positions) && positions.some((p) => sameSymbolFamily(p.symbol, symbol))) ||
      (Array.isArray(orders) && orders.some((o) => sameSymbolFamily(o.symbol, symbol) && notIdea1(o)));
    if (busy) {
      return record({ ...baseEntry(plan, alertId), symbol, reason: "already have active position/order" }, true);
    }

    const sym = encodeURIComponent(symbol);
    const [spec, quote] = await Promise.all([
      metaGet<MetaSymbolSpec>(`${base}/symbols/${sym}/specification`, token),
      metaGet<MetaPrice>(`${base}/symbols/${sym}/current-price`, token),
    ]);
    const digits = spec.digits ?? 5;

    const decision = decideEntry(plan, quote);
    if (decision.kind === "skip") {
      return record({ ...baseEntry(plan, alertId), symbol, reason: decision.reason }, true);
    }

    const entryPrice = decision.kind === "market" ? decision.price : plan.entry;
    const stopLoss = roundPrice(plan.stop, digits);
    const takeProfit = fixed2RTarget(plan.direction, entryPrice, plan.stop, digits);
    const buy = plan.direction === "buy";
    if (buy ? !(stopLoss < entryPrice && entryPrice < takeProfit) : !(takeProfit < entryPrice && entryPrice < stopLoss)) {
      return record({ ...baseEntry(plan, alertId), symbol, reason: "invalid SL/TP geometry for entry" }, true);
    }

    const tickValue = resolveTickValue(spec, info);
    if (tickValue === null) {
      return record({ ...baseEntry(plan, alertId), symbol, reason: "cannot determine tick value for lot sizing" }, true);
    }
    const sizing = calculateLotSize({
      balance: Number(info.balance),
      equity: Number(info.equity ?? info.balance),
      riskPct: cfg.riskPct,
      entry: entryPrice,
      stop: stopLoss,
      tickSize: spec.tickSize,
      tickValue,
      minVolume: spec.minVolume,
      maxVolume: spec.maxVolume,
      volumeStep: spec.volumeStep,
    });
    if (sizing.volume === null) {
      return record({ ...baseEntry(plan, alertId), symbol, reason: sizing.reason ?? "lot size unavailable" }, true);
    }

    const trade: Record<string, unknown> = {
      actionType:
        decision.kind === "market"
          ? buy
            ? "ORDER_TYPE_BUY"
            : "ORDER_TYPE_SELL"
          : buy
            ? "ORDER_TYPE_BUY_LIMIT"
            : "ORDER_TYPE_SELL_LIMIT",
      symbol,
      volume: sizing.volume,
      stopLoss,
      takeProfit,
      comment: "MMXM demo auto",
    };
    if (decision.kind === "limit") {
      trade.openPrice = roundPrice(plan.entry, digits);
      const modes = spec.allowedExpirationModes;
      if (!modes || modes.includes("SYMBOL_EXPIRATION_SPECIFIED")) {
        trade.expiration = {
          type: "ORDER_TIME_SPECIFIED",
          time: new Date(Date.now() + cfg.limitExpiryMin * 60_000).toISOString(),
        };
      }
    }

    // Re-check the kill switch right before sending, in case it was flipped during the lookups.
    if (!isAutoTradeEnabled()) {
      return record({ ...baseEntry(plan, alertId), symbol, reason: "auto-trade kill switch is OFF" }, false);
    }

    const res = await fetchImpl(`${base}/trade`, {
      method: "POST",
      headers: { "auth-token": token, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(trade),
    });
    const body = (await res.json().catch(() => ({}))) as { numericCode?: number; stringCode?: string; message?: string; orderId?: string };
    const okCodes = new Set([0, 10008, 10009, 10010, 10025]);
    const ok = res.ok && (body.numericCode === undefined || okCodes.has(body.numericCode));
    return record(
      {
        ...baseEntry(plan, alertId),
        action: decision.kind,
        symbol,
        volume: sizing.volume,
        entry: roundPrice(entryPrice, digits),
        stopLoss,
        takeProfit,
        status: ok ? "placed" : "failed",
        reason: ok
          ? `${decision.kind} order accepted${body.stringCode ? " (" + body.stringCode + ")" : ""}`
          : `broker rejected order: ${body.stringCode ?? res.status} ${body.message ?? ""}`.trim(),
        orderId: body.orderId ?? null,
      },
      true,
    );
  } catch (err) {
    return record(
      { ...baseEntry(plan, alertId), status: "failed", reason: err instanceof Error ? err.message : "MetaApi error" },
      true,
    );
  }
}


export interface Idea1OrderRequest {
  id: string;
  direction: "buy" | "sell";
  /** 0.618 OTE limit price. */
  entry: number;
  stop: number;
  /** Full DOL target. */
  dol: number;
  /** Pending-order expiry: the Idea 1 session window end (Unix sec). */
  expiresAtSec?: number;
}

/**
 * Idea 1 demo auto-placement. Same rails as Option 2: configured check, kill switch, demo-only lock,
 * EUR/USD only, 1% risk sized down to the volume step, 30-minute limit expiry.
 * Differences: always a limit at the OTE entry, TP at the full DOL, tagged comment/magic "MMXM idea1",
 * and max 1 active Idea 1 trade (Option 2 trades do not block it).
 * Quiet (returns null) when MetaApi is not configured or the kill switch is OFF.
 */
async function executeIdea1Inner(req: Idea1OrderRequest): Promise<AutoTradeLogEntry | null> {
  const cfg = getAutoTradeConfig();
  if (!isConfigured(cfg)) return null;
  const base0: AutoTradeLogEntry = {
    at: new Date().toISOString(),
    alertId: req.id,
    pair: "EUR/USD",
    direction: req.direction,
    action: "none",
    symbol: null,
    volume: null,
    entry: req.entry,
    stopLoss: req.stop,
    takeProfit: req.dol,
    status: "skipped",
    reason: "",
    method: "idea1",
  };
  if (!isAutoTradeEnabled()) return null;
  const token = cfg.token!;
  try {
    const base = await clientBase(cfg);
    const info = await metaGet<MetaAccountInfo>(`${base}/account-information`, token);
    if (cfg.demoOnly && !isDemoAccount(info)) {
      return record({ ...base0, status: "refused", reason: `account is not a demo account (type ${info.type ?? "?"}, server ${info.server ?? "?"}) — demo-only lock` }, true);
    }
    if (info.tradeAllowed === false) {
      return record({ ...base0, reason: "trading not allowed on this MT5 account (investor password?)" }, true);
    }
    const symbols = await metaGet<string[]>(`${base}/symbols`, token);
    const symbol = pickEurusdSymbol(Array.isArray(symbols) ? symbols : []);
    if (!symbol) return record({ ...base0, reason: "EURUSD symbol not found on broker" }, true);

    const [positions, orders] = await Promise.all([
      metaGet<MetaPositionOrOrder[]>(`${base}/positions`, token),
      metaGet<MetaPositionOrOrder[]>(`${base}/orders`, token),
    ]);
    // One open EUR/USD position at a time across both methods. Pending Option 2 limits may coexist.
    const idea1Busy = Array.isArray(positions) && positions.some((p) => sameSymbolFamily(p.symbol, symbol));
    if (idea1Busy) return record({ ...base0, symbol, reason: "already have an open EUR/USD position" }, true);

    const sym = encodeURIComponent(symbol);
    const [spec, quote] = await Promise.all([
      metaGet<MetaSymbolSpec>(`${base}/symbols/${sym}/specification`, token),
      metaGet<MetaPrice>(`${base}/symbols/${sym}/current-price`, token),
    ]);
    const digits = spec.digits ?? 5;
    const buy = req.direction === "buy";
    const entryPrice = roundPrice(req.entry, digits);
    const stopLoss = roundPrice(req.stop, digits);
    const takeProfit = roundPrice(req.dol, digits);
    // A limit must rest on the pullback side: buy limit below the ask, sell limit above the bid.
    if (buy ? !(entryPrice < quote.ask) : !(entryPrice > quote.bid)) {
      return record({ ...base0, symbol, reason: "price already at or through the OTE limit" }, true);
    }
    if (buy ? !(stopLoss < entryPrice && entryPrice < takeProfit) : !(takeProfit < entryPrice && entryPrice < stopLoss)) {
      return record({ ...base0, symbol, reason: "invalid SL/TP geometry for entry" }, true);
    }
    const tickValue = resolveTickValue(spec, info);
    if (tickValue === null) return record({ ...base0, symbol, reason: "cannot determine tick value for lot sizing" }, true);
    const sizing = calculateLotSize({
      balance: Number(info.balance),
      equity: Number(info.equity ?? info.balance),
      riskPct: cfg.riskPct,
      entry: entryPrice,
      stop: stopLoss,
      tickSize: spec.tickSize,
      tickValue,
      minVolume: spec.minVolume,
      maxVolume: spec.maxVolume,
      volumeStep: spec.volumeStep,
    });
    if (sizing.volume === null) return record({ ...base0, symbol, reason: sizing.reason ?? "lot size unavailable" }, true);

    const trade: Record<string, unknown> = {
      actionType: buy ? "ORDER_TYPE_BUY_LIMIT" : "ORDER_TYPE_SELL_LIMIT",
      symbol,
      volume: sizing.volume,
      openPrice: entryPrice,
      stopLoss,
      takeProfit,
      comment: IDEA1_COMMENT,
      magic: IDEA1_MAGIC,
    };
    const modes = spec.allowedExpirationModes;
    if (!modes || modes.includes("SYMBOL_EXPIRATION_SPECIFIED")) {
      const endMs = req.expiresAtSec ? req.expiresAtSec * 1000 : Date.now() + cfg.limitExpiryMin * 60_000;
      trade.expiration = { type: "ORDER_TIME_SPECIFIED", time: new Date(endMs).toISOString() };
    }
    if (!isAutoTradeEnabled()) return null;
    const res = await fetchImpl(`${base}/trade`, {
      method: "POST",
      headers: { "auth-token": token, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(trade),
    });
    const body = (await res.json().catch(() => ({}))) as { numericCode?: number; stringCode?: string; message?: string; orderId?: string };
    const okCodes = new Set([0, 10008, 10009, 10010, 10025]);
    const ok = res.ok && (body.numericCode === undefined || okCodes.has(body.numericCode));
    return record(
      {
        ...base0,
        action: "limit",
        symbol,
        volume: sizing.volume,
        entry: entryPrice,
        stopLoss,
        takeProfit,
        status: ok ? "placed" : "failed",
        reason: ok
          ? `limit order accepted${body.stringCode ? " (" + body.stringCode + ")" : ""}`
          : `broker rejected order: ${body.stringCode ?? res.status} ${body.message ?? ""}`.trim(),
        orderId: body.orderId ?? null,
      },
      true,
    );
  } catch (err) {
    return record({ ...base0, status: "failed", reason: err instanceof Error ? err.message : "MetaApi error" }, true);
  }
}

/** Serialized on the same chain as Option 2 so the two never race on the account. Never throws. */
export function executeIdea1Trade(req: Idea1OrderRequest): Promise<AutoTradeLogEntry | null> {
  const run = chain.then(() => executeIdea1Inner(req)).catch((err) => {
    console.error("idea1 autotrade failed", err);
    return null;
  });
  chain = run;
  return run;
}

/** Called by the scanner right after a real trade alert is recorded. Serialized; never throws. */
export function executeAutoTrade(plan: TradePlan, ctx: AutoTradeContext = {}): Promise<AutoTradeLogEntry | null> {
  const run = chain.then(() => executeInner(plan, ctx)).catch((err) => {
    console.error("autotrade failed", err);
    return null;
  });
  chain = run;
  return run;
}

export async function getAutoTradeStatus(): Promise<{
  configured: boolean;
  enabled: boolean;
  demoOnly: boolean;
  riskPct: number;
  limitExpiryMin: number;
  pairs: readonly string[];
  accountSummary: AccountSummary | null;
  recentExecutions: AutoTradeLogEntry[];
}> {
  load();
  const cfg = getAutoTradeConfig();
  return {
    configured: isConfigured(cfg),
    enabled: isAutoTradeEnabled(),
    demoOnly: cfg.demoOnly,
    riskPct: cfg.riskPct,
    limitExpiryMin: cfg.limitExpiryMin,
    pairs: AUTO_TRADE_PAIRS,
    accountSummary: accountCache,
    recentExecutions: stored.executions.slice(-20).reverse(),
  };
}

/** Read-only connection check: account info + demo lock + EURUSD symbol mapping. Never places an order. */
export async function testAutoTradeConnection(): Promise<{
  configured: boolean;
  ok: boolean;
  demoOnly: boolean;
  demoAllowed: boolean;
  region: string | null;
  accountSummary: AccountSummary | null;
  error: string | null;
}> {
  const cfg = getAutoTradeConfig();
  if (!isConfigured(cfg)) {
    return { configured: false, ok: false, demoOnly: cfg.demoOnly, demoAllowed: false, region: null, accountSummary: null, error: "Not connected (add MetaApi keys)" };
  }
  try {
    const region = await resolveRegion(cfg);
    const base = await clientBase(cfg);
    const info = await metaGet<MetaAccountInfo>(`${base}/account-information`, cfg.token!);
    let symbol: string | null = null;
    try {
      const symbols = await metaGet<string[]>(`${base}/symbols`, cfg.token!);
      symbol = pickEurusdSymbol(Array.isArray(symbols) ? symbols : []);
    } catch {
      symbol = null;
    }
    const demo = isDemoAccount(info);
    accountCache = {
      type: info.type ?? null,
      server: info.server ?? null,
      broker: info.broker ?? null,
      currency: info.currency ?? null,
      balance: info.balance ?? null,
      equity: info.equity ?? null,
      isDemo: demo,
      tradeAllowed: info.tradeAllowed ?? null,
      eurusdSymbol: symbol,
      checkedAt: new Date().toISOString(),
    };
    return {
      configured: true,
      ok: true,
      demoOnly: cfg.demoOnly,
      demoAllowed: demo || !cfg.demoOnly,
      region,
      accountSummary: accountCache,
      error: null,
    };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      demoOnly: cfg.demoOnly,
      demoAllowed: false,
      region: regionCache,
      accountSummary: accountCache,
      error: err instanceof Error ? err.message : "MetaApi connection failed",
    };
  }
}

/**
 * Cancel pending demo orders by id (portfolio rules: other method filled, or daily stop).
 * Same rails: configured, kill switch ON, demo-only lock. Returns ids cancelled or no longer pending.
 */
async function cancelInner(orderIds: string[], reason: string): Promise<string[]> {
  const cfg = getAutoTradeConfig();
  if (!isConfigured(cfg) || !isAutoTradeEnabled() || !orderIds.length) return [];
  const token = cfg.token!;
  const done: string[] = [];
  try {
    const base = await clientBase(cfg);
    const info = await metaGet<MetaAccountInfo>(base + "/account-information", token);
    if (cfg.demoOnly && !isDemoAccount(info)) return [];
    const open = await metaGet<MetaPositionOrOrder[]>(base + "/orders", token);
    const openIds = new Set((Array.isArray(open) ? open : []).map((o) => String(o.id ?? "")));
    for (const id of orderIds) {
      if (!openIds.has(String(id))) {
        done.push(id);
        continue;
      }
      const res = await fetchImpl(base + "/trade", {
        method: "POST",
        headers: { "auth-token": token, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ actionType: "ORDER_CANCEL", orderId: String(id) }),
      });
      const body = (await res.json().catch(() => ({}))) as { numericCode?: number };
      const ok = res.ok && (body.numericCode === undefined || [0, 10008, 10009, 10010].includes(body.numericCode));
      console.log("[autotrade] CANCEL " + id + " (" + reason + ") " + (ok ? "ok" : "failed"));
      if (ok) done.push(id);
    }
  } catch (err) {
    console.warn("autotrade cancel failed", err);
  }
  return done;
}

export function cancelDemoOrders(orderIds: string[], reason: string): Promise<string[]> {
  const run = chain.then(() => cancelInner(orderIds, reason)).catch(() => [] as string[]);
  chain = run;
  return run;
}
