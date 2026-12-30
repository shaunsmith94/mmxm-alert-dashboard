/**
 * Live shared portfolio for Option 2 and Idea 1 on EUR/USD (see src/mmxm/portfolio.ts).
 * Tracks simulated orders on OANDA 1m candles with the backtest rules, and cancels pending demo
 * orders when the rules say so. Demo orders only ever go through metaapi's guarded functions.
 */
import fs from "node:fs";
import path from "node:path";
import { Portfolio, utcDayOf, type PfOrder } from "../src/mmxm/portfolio";
import { decideEntry, fixed2RTarget } from "./metaapi";
import type { AlertRecord, Candle, TradePlan } from "../src/mmxm/types";

const DATA_DIR = path.resolve(process.cwd(), "data");
const FILE = path.join(DATA_DIR, "portfolio.json");
const SPREAD = 0.00005;

interface Stored {
  orders: PfOrder[];
  processedUntil: number | null;
  stopSentDays: string[];
  startedAt: number | null;
}

let stored: Stored = { orders: [], processedUntil: null, stopSentDays: [], startedAt: null };
let loaded = false;
let persist = true;

export function __resetPortfolio(startedAt: number | null = null, persistDisk = false): void {
  stored = { orders: [], processedUntil: null, stopSentDays: [], startedAt };
  loaded = true;
  persist = persistDisk;
}

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    if (!fs.existsSync(FILE)) return;
    const p = JSON.parse(fs.readFileSync(FILE, "utf8")) as Stored;
    stored = { orders: p.orders ?? [], processedUntil: p.processedUntil ?? null, stopSentDays: p.stopSentDays ?? [], startedAt: p.startedAt ?? null };
  } catch {
    stored = { orders: [], processedUntil: null, stopSentDays: [], startedAt: null };
  }
}

export function savePortfolio(): void {
  if (!persist) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    stored.orders = stored.orders.slice(-400);
    stored.stopSentDays = stored.stopSentDays.slice(-30);
    fs.writeFileSync(FILE + ".tmp", JSON.stringify(stored));
    fs.renameSync(FILE + ".tmp", FILE);
  } catch (err) {
    console.error("portfolio save failed", err);
  }
}

export function portfolioState(): Stored {
  load();
  return stored;
}

export function portfolioOrders(): PfOrder[] {
  load();
  return stored.orders;
}

/** Process closed 1m bars opened before `untilSec` (events at exactly untilSec are placed afterwards). */
export function advancePortfolio(m1: readonly Candle[], untilSec: number): void {
  load();
  if (stored.startedAt === null) stored.startedAt = untilSec;
  const from = stored.processedUntil ?? untilSec - 6 * 3600;
  const pf = new Portfolio(stored.orders);
  for (const b of m1) {
    if (b.time < from) continue;
    if (b.time >= untilSec) break;
    pf.bar([b], 0);
  }
  const last = [...m1].reverse().find((b) => b.time < untilSec);
  if (last) stored.processedUntil = Math.max(from, last.time + 60);
}

export function portfolioGate(method: "option2" | "idea1", nowSec: number): { ok: boolean; reason: string } {
  load();
  const pf = new Portfolio(stored.orders);
  if (pf.position()) return { ok: false, reason: "position open" };
  if (method === "option2" && stored.orders.some((o) => o.status === "pending" && o.method === "option2")) return { ok: false, reason: "Option 2 order pending" };
  if (pf.dailyStopHit(nowSec)) return { ok: false, reason: "daily stop" };
  if (method === "idea1") {
    const day = utcDayOf(nowSec);
    if (stored.orders.filter((o) => o.method === "idea1" && o.day === day && o.filled).length >= 2) return { ok: false, reason: "max 2 per day" };
  }
  return { ok: true, reason: "ok" };
}

export interface Option2OrderSpec {
  action: "market" | "limit";
  entry: number;
  stop: number;
  tp: number;
}

/** Same entry decision as the demo auto-trade: market inside the >=1:2 range, otherwise limit at plan.entry. */
export function option2OrderSpec(plan: TradePlan, m1: readonly Candle[], nowSec: number): Option2OrderSpec | null {
  const last = [...m1].reverse().find((b) => b.time + 60 <= nowSec);
  if (!last) return null;
  const d = decideEntry(plan, { bid: last.close, ask: last.close + SPREAD });
  if (d.kind === "skip") return null;
  const buy = plan.direction === "buy";
  const stop = Number(plan.stop.toFixed(5));
  const entry = Number((d.kind === "market" ? d.price : plan.entry).toFixed(5));
  const tp =
    d.kind === "market"
      ? fixed2RTarget(plan.direction, entry, plan.stop)
      : Number((buy ? entry + 2 * Math.abs(entry - stop) : entry - 2 * Math.abs(entry - stop)).toFixed(5));
  if (buy ? !(stop < entry && entry < tp) : !(tp < entry && entry < stop)) return null;
  return { action: d.kind, entry, stop, tp };
}

export function recordPortfolioOrder(o: {
  id: string;
  method: "option2" | "idea1";
  direction: "buy" | "sell";
  action: "market" | "limit";
  placed: number;
  alertT?: number;
  day?: string;
  entry: number;
  stop: number;
  tp: number;
  rr: number;
  winEndT?: number;
  prio?: number;
  brokerOrderId?: string | null;
}, m1: readonly Candle[]): PfOrder | null {
  load();
  const pf = new Portfolio(stored.orders);
  const r = pf.place(
    {
      id: o.id,
      method: o.method,
      direction: o.direction,
      action: o.action,
      placed: o.placed,
      alertT: o.alertT,
      day: o.day ?? utcDayOf(o.placed),
      entry: o.entry,
      stop: o.stop,
      tp: o.tp,
      rr: o.rr,
      winEndT: o.winEndT,
      prio: o.prio ?? (o.method === "option2" ? 0 : 2),
      brokerOrderId: o.brokerOrderId ?? null,
    },
    m1,
  );
  // Catch up bars printed between the signal close and this scan.
  if (r.order) {
    const pf = new Portfolio(stored.orders);
    for (const b of m1) {
      if (b.time < o.placed) continue;
      if (stored.processedUntil !== null && b.time + 60 > stored.processedUntil) break;
      pf.bar([b], 0);
    }
  }
  savePortfolio();
  return r.order;
}

/** Pending demo orders the rules have cancelled and that have not yet been cancelled at the broker. */
export function brokerCancelsPending(): PfOrder[] {
  load();
  return stored.orders.filter((o) => o.status.startsWith("cancelled") && o.brokerOrderId && !o.brokerCancelled);
}
