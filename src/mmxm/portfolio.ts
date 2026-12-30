/**
 * Shared EUR/USD portfolio rules for Option 2 and Idea 1 ("Match backtest", Shaun 30 Dec 9:20 PM).
 *
 * - One open EUR/USD position at a time, checked at fill. Pending limits of both methods may coexist.
 *   When one order fills, the other method's pending order is cancelled. While a position is open,
 *   new setups from either method are skipped. Option 2 keeps its own one-pending-order rule.
 * - Idea 1 limits live until the session window end (10:30 / 15:30 UTC). Option 2 limits live 30 minutes.
 * - The 1-loss CET daily stop halts both methods: no new alerts or orders, and pending orders are cancelled.
 * - Only filled trades count as wins or losses. Max 2 filled Idea 1 trades per UTC day.
 *
 * Pure functions: the live scanner and the parity replay both use them.
 */
import type { Candle } from "./types";

export const PF_SPREAD = 0.00005;
export const PF_OPTION2_EXPIRY_SEC = 30 * 60;
export const PF_IDEA1_MAX_PER_DAY = 2;

export type PfMethod = "option2" | "idea1";
export type PfStatus =
  | "pending"
  | "open"
  | "closed"
  | "expired"
  | "cancelled: other filled"
  | "cancelled: SL/TP before fill"
  | "cancelled: daily stop"
  | "cancelled: position open";

export interface PfOrder {
  id: string;
  method: PfMethod;
  direction: "buy" | "sell";
  action: "market" | "limit";
  /** Unix sec the order is placed (candle close of the signal). */
  placed: number;
  /** Option 2 alert candle open (market orders fill on the next bar). */
  alertT?: number;
  /** UTC day used for the Idea 1 daily count. */
  day: string;
  entry: number;
  stop: number;
  tp: number;
  rr: number;
  expiryT: number;
  status: PfStatus;
  filled: boolean;
  fillT: number | null;
  exitT: number | null;
  R: number | null;
  cancelT?: number;
  /** Demo order id, when auto-trade placed one. */
  brokerOrderId?: string | null;
  brokerCancelled?: boolean;
  /** Tie priority when two orders fill on the same bar: Option 2 0, Idea 1 15m 1, Idea 1 5m 2. */
  prio?: number;
}

export function cetDayOf(sec: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(sec * 1000),
  );
}

export function utcDayOf(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 10);
}

export class Portfolio {
  orders: PfOrder[] = [];

  constructor(orders: PfOrder[] = []) {
    this.orders = orders;
  }

  private pending(): PfOrder[] {
    return this.orders.filter((o) => o.status === "pending");
  }

  position(): PfOrder | null {
    return this.orders.find((o) => o.status === "open") ?? null;
  }

  dailyStopHit(t: number): boolean {
    const d = cetDayOf(t);
    return this.orders.some(
      (o) => o.filled && o.status === "closed" && o.R !== null && o.R < 0 && o.exitT !== null && o.exitT <= t && cetDayOf(o.exitT) === d,
    );
  }

  private cancel(o: PfOrder, t: number, why: PfStatus): void {
    o.status = why;
    o.cancelT = t;
  }

  /** Returns true when the position closed on this bar. */
  private manage(o: PfOrder, b: Candle, first: boolean): boolean {
    const buy = o.direction === "buy";
    let sl: boolean;
    let win: boolean;
    if (o.method === "idea1") {
      sl = buy ? b.low <= o.stop : b.high + PF_SPREAD >= o.stop;
      win = buy ? b.high >= o.tp : b.low + PF_SPREAD <= o.tp;
    } else {
      sl = buy ? b.low <= o.stop : b.high + PF_SPREAD >= o.stop;
      win = first && o.action === "limit" ? false : buy ? b.high >= o.tp : b.low + PF_SPREAD <= o.tp;
    }
    if (sl || win) {
      o.exitT = b.time + 60;
      o.R = sl ? -1 : o.method === "idea1" ? o.rr : 2;
      o.status = "closed";
      return true;
    }
    return false;
  }

  private fill(o: PfOrder, b: Candle, t: number): void {
    o.filled = true;
    o.fillT = t;
    o.status = "open";
    for (const p of this.pending()) if (p !== o) this.cancel(p, t, "cancelled: other filled");
    if (this.manage(o, b, true)) {
      /* closed on the fill bar */
    }
  }

  private processBar(b: Candle): void {
    const pos = this.position();
    if (pos && b.time > (pos.fillT ?? Infinity)) this.manage(pos, b, false);
    if (this.pending().length && this.dailyStopHit(b.time + 60)) {
      for (const p of this.pending()) this.cancel(p, b.time + 60, "cancelled: daily stop");
    }
    const fills: PfOrder[] = [];
    for (const o of this.pending()) {
      if (b.time < o.placed) continue;
      const buy = o.direction === "buy";
      if (b.time >= o.expiryT) {
        this.cancel(o, o.expiryT, "expired");
        continue;
      }
      if (o.method === "idea1") {
        const cx = buy ? b.low <= o.stop || b.high >= o.tp : b.high + PF_SPREAD >= o.stop || b.low + PF_SPREAD <= o.tp;
        if (cx) {
          this.cancel(o, b.time + 60, "cancelled: SL/TP before fill");
          continue;
        }
      }
      const hit = buy ? b.low + PF_SPREAD <= o.entry : b.high >= o.entry;
      if (hit) fills.push(o);
    }
    if (fills.length) {
      fills.sort((a, c) => (a.prio ?? (a.method === "option2" ? 0 : 2)) - (c.prio ?? (c.method === "option2" ? 0 : 2)) || a.placed - c.placed);
      if (this.position()) {
        for (const o of fills) this.cancel(o, b.time, "cancelled: position open");
      } else {
        this.fill(fills[0], b, b.time);
        for (const o of fills.slice(1)) this.cancel(o, b.time, "cancelled: other filled");
      }
    }
    for (const o of this.pending()) if (b.time + 60 >= o.expiryT) this.cancel(o, o.expiryT, "expired");
  }

  /** Process the closed 1m bar that opens at m1[k]. */
  bar(m1: readonly Candle[], k: number): void {
    this.processBar(m1[k]);
  }

  /** Decide and, if allowed, add a new order placed at its `placed` time. */
  place(c: Omit<PfOrder, "status" | "filled" | "fillT" | "exitT" | "R" | "expiryT"> & { winEndT?: number }, m1: readonly Candle[]): { order: PfOrder | null; reason: string } {
    const t = c.placed;
    if (this.orders.some((o) => o.id === c.id)) return { order: null, reason: "already placed" };
    if (this.position()) return { order: null, reason: "position open" };
    if (c.method === "option2" && this.pending().some((p) => p.method === "option2")) return { order: null, reason: "Option 2 order pending" };
    if (this.dailyStopHit(t)) return { order: null, reason: "daily stop" };
    if (c.method === "idea1") {
      const cnt = this.orders.filter((o) => o.method === "idea1" && o.day === c.day && o.filled).length;
      if (cnt >= PF_IDEA1_MAX_PER_DAY) return { order: null, reason: "max 2 per day" };
    }
    const { winEndT, ...rest } = c;
    const expiryT = c.method === "idea1" ? Math.max(winEndT ?? t, t) : t + PF_OPTION2_EXPIRY_SEC;
    const o: PfOrder = { ...rest, expiryT, status: "pending", filled: false, fillT: null, exitT: null, R: null };
    this.orders.push(o);
    if (c.method === "option2" && c.action === "market") {
      const k = m1.findIndex((b) => b.time === c.alertT);
      const bar = k >= 0 ? m1[k + 1] : undefined;
      if (!bar) {
        // Market order fills on the next bar; if it is not printed yet, treat as filled at placement.
        o.filled = true;
        o.fillT = t;
        o.status = "open";
        for (const p of this.pending()) if (p !== o) this.cancel(p, t, "cancelled: other filled");
      } else {
        this.fill(o, bar, t);
      }
    }
    return { order: o, reason: "ok" };
  }
}
