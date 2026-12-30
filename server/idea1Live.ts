/**
 * Idea 1 (session-open play) forward test, EUR/USD only, with demo auto-placement (Shaun, 30 Dec 8:53 PM).
 * Variant: 8p min SL / Lon+NY / OTE entry (0.618 limit) / full DOL (>= 2.5R).
 * Demo orders go through executeIdea1Trade, which applies the Option 2 safety rails.
 */
import fs from "node:fs";
import path from "node:path";
import {
  IDEA1_MAX_PER_DAY,
  cetDay,
  dailyStopActive,
  idea1Candidates,
  mergePoolBars,
  simulateIdea1,
  type Idea1Candidate,
  type Idea1Status,
} from "../src/mmxm/idea1";
import { formatIdea1Outcome, formatSimpleAlert, DAILY_STOP_MESSAGE } from "../src/mmxm/telegramFormat";
import type { AlertRecord, Candle, TradePlan } from "../src/mmxm/types";
import type { PairCandles } from "../src/mmxm/engine";
import { Portfolio } from "../src/mmxm/portfolio";

class PortfolioView extends Portfolio {
  constructor() {
    super(portfolioOrders());
  }
}
import { sendTelegram } from "./telegram";
import { cancelDemoOrders, executeIdea1Trade, type AutoTradeLogEntry } from "./metaapi";
import {
  advancePortfolio,
  brokerCancelsPending,
  portfolioGate,
  portfolioOrders,
  portfolioState,
  recordPortfolioOrder,
  savePortfolio,
} from "./portfolioLive";

const DATA_DIR = path.resolve(process.cwd(), "data");
const FILE = path.join(DATA_DIR, "idea1.json");
const MAX_RECORDS = 300;
/** A confirmation older than this at scan time is history, never alerted (restart safety). */
export const IDEA1_MAX_CONFIRM_AGE_SEC = 10 * 60;
/** Option 2 demo limit expiry, used to judge whether an Option 2 alert filled. */
export const OPTION2_LIMIT_EXPIRY_SEC = 30 * 60;

export interface Idea1Record extends Idea1Candidate {
  alertedAt: number;
  message: string;
  telegram: "sent" | "skipped" | "failed" | "pending";
  status: Idea1Status;
  fillT: number | null;
  exitT: number | null;
  r: number | null;
  outcomeSent?: boolean;
  autoTrade?: { status: string; reason: string; orderId?: string | null; volume?: number | null; at: string } | null;
}

interface Stored {
  records: Idea1Record[];
  stopSentDays: string[];
  startedAt: number | null;
}

let stored: Stored = { records: [], stopSentDays: [], startedAt: null };
let loaded = false;
let sendImpl: (text: string) => Promise<"sent" | "skipped" | "failed"> = (t) => sendTelegram(t);
let persist = true;
let placeImpl: (req: { id: string; direction: "buy" | "sell"; entry: number; stop: number; dol: number; expiresAtSec?: number }) => Promise<AutoTradeLogEntry | null> = (r) =>
  executeIdea1Trade(r);

export function __setIdea1Deps(deps: { send?: typeof sendImpl; persist?: boolean; place?: typeof placeImpl }): void {
  if (deps.send) sendImpl = deps.send;
  if (deps.persist !== undefined) persist = deps.persist;
  if (deps.place) placeImpl = deps.place;
}

export function __resetIdea1(startedAt: number | null = null): void {
  stored = { records: [], stopSentDays: [], startedAt };
  loaded = true;
}

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    if (fs.existsSync(FILE)) {
      const p = JSON.parse(fs.readFileSync(FILE, "utf8")) as Stored;
      stored = { records: p.records ?? [], stopSentDays: p.stopSentDays ?? [], startedAt: p.startedAt ?? null };
    }
  } catch {
    stored = { records: [], stopSentDays: [], startedAt: null };
  }
}

function save(): void {
  if (!persist) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    stored.records = stored.records.slice(-MAX_RECORDS);
    stored.stopSentDays = stored.stopSentDays.slice(-30);
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(stored));
    fs.renameSync(tmp, FILE);
  } catch (err) {
    console.error("idea1 save failed", err);
  }
}

export interface SimOutcome {
  status: "pending" | "open" | "win" | "loss" | "expired";
  fillT: number | null;
  exitT: number | null;
}

/**
 * Option 2 judged at its real traded target, fixed 1:2 from plan.entry (not the DOL the dedup uses).
 * Limit at plan.entry, 30-minute expiry; SL before TP on the same bar.
 */
export function simulateOption2Fixed2R(plan: TradePlan, alertSec: number, m1: readonly Candle[], nowSec: number): SimOutcome {
  const buy = plan.direction === "buy";
  const entry = plan.entry;
  const stop = plan.stop;
  const risk = Math.abs(entry - stop);
  const tp = buy ? entry + 2 * risk : entry - 2 * risk;
  const expiry = alertSec + OPTION2_LIMIT_EXPIRY_SEC;
  let filled = false;
  let fillT: number | null = null;
  for (const bar of m1) {
    if (bar.time + 60 <= alertSec) continue;
    if (bar.time + 60 > nowSec) break;
    if (!filled) {
      if (bar.time >= expiry) return { status: "expired", fillT: null, exitT: expiry };
      const hit = buy ? bar.low <= entry : bar.high >= entry;
      if (!hit) {
        const ranToStop = buy ? bar.low <= stop : bar.high >= stop;
        if (ranToStop) return { status: "expired", fillT: null, exitT: bar.time + 60 };
        continue;
      }
      filled = true;
      fillT = bar.time;
    }
    if (buy ? bar.low <= stop : bar.high >= stop) return { status: "loss", fillT, exitT: bar.time + 60 };
    if (buy ? bar.high >= tp : bar.low <= tp) return { status: "win", fillT, exitT: bar.time + 60 };
  }
  if (!filled && nowSec >= expiry) return { status: "expired", fillT: null, exitT: expiry };
  return { status: filled ? "open" : "pending", fillT, exitT: null };
}

function isTest(a: AlertRecord): boolean {
  return a.telegram === "test" || a.id.startsWith("test-") || Boolean(a.testKind);
}

export interface LossInfo {
  exitT: number;
}

/** Losses (Idea 1 + Option 2 at fixed 1:2) closed so far, for the CET daily stop. */
export function collectLosses(option2: AlertRecord[], idea1: Idea1Record[], m1: readonly Candle[], nowSec: number): LossInfo[] {
  const out: LossInfo[] = [];
  for (const r of idea1) if (r.status === "loss" && r.exitT !== null) out.push({ exitT: r.exitT });
  for (const a of option2) {
    if (isTest(a) || a.suppressedByOption2 || !a.setup || a.pair !== "EUR/USD") continue;
    const s = simulateOption2Fixed2R(a.setup, a.createdAt, m1, nowSec);
    if (s.status === "loss" && s.exitT !== null) out.push({ exitT: s.exitT });
  }
  return out;
}

function option2Open(option2: AlertRecord[], m1: readonly Candle[], nowSec: number): boolean {
  return option2.some((a) => {
    if (isTest(a) || a.suppressedByOption2 || !a.setup || a.pair !== "EUR/USD") return false;
    if (nowSec - a.createdAt > 3 * 86400) return false;
    return simulateOption2Fixed2R(a.setup, a.createdAt, m1, nowSec).status === "open";
  });
}

export interface Idea1Decision {
  candidate: Idea1Candidate;
  take: boolean;
  reason: string;
}

/**
 * Portfolio rules for one new Idea 1 candidate, mirroring the backtest as closely as live allows:
 * max 1 active (a pending or open Idea 1 alert, or an open Option 2 trade), max 2 Idea 1 alerts per
 * UTC day, and the 1-loss CET daily stop.
 */
export function decideIdea1(
  c: Idea1Candidate,
  records: Idea1Record[],
  losses: LossInfo[],
  nowSec: number,
  opt2Open: boolean,
): { take: boolean; reason: string } {
  if (records.some((r) => r.id === c.id)) return { take: false, reason: "already alerted" };
  if (records.some((r) => r.status === "pending" || r.status === "open")) return { take: false, reason: "max 1 active" };
  const dayCount = records.filter((r) => r.day === c.day && r.status !== "expired").length;
  if (dayCount >= IDEA1_MAX_PER_DAY) return { take: false, reason: "max 2 per day" };
  if (dailyStopActive(losses, nowSec)) return { take: false, reason: "daily stop" };
  return { take: true, reason: "ok" };
}

export function idea1Message(c: Idea1Candidate, autoPlaced = false): string {
  return formatSimpleAlert({
    pair: "EUR/USD",
    direction: c.direction,
    method: "idea1",
    entry: c.entry,
    tp: c.dol,
    sl: c.stop,
    rr: c.rr,
    autoPlaced,
  });
}

/** Called once per scan. Never throws into the scanner; never touches MetaApi. */
export async function runIdea1(
  books: readonly PairCandles[],
  option2Alerts: AlertRecord[],
  nowSec: number,
): Promise<void> {
  load();
  const book = books.find((b) => b.pair === "EUR/USD");
  if (!book || book.source !== "LIVE") return;
  const m1 = book.candles["1m"] ?? [];
  const m5 = book.candles["5m"] ?? [];
  const m15 = book.candles["15m"] ?? [];
  if (!m1.length || !m5.length || !m15.length) return;
  if (stored.startedAt === null) stored.startedAt = nowSec;
  let changed = false;

  // 1. Update outcomes from the shared portfolio tracker (30-min? no: Idea 1 limits live to window end).
  advancePortfolio(m1, nowSec);
  const pfOrders = portfolioOrders();
  for (const r of stored.records) {
    const o = pfOrders.find((x) => x.id === r.id);
    if (!o) continue;
    const status: Idea1Status =
      o.status === "pending" ? "pending" : o.status === "open" ? "open" : o.status === "closed" ? (o.R !== null && o.R > 0 ? "win" : "loss") : "expired";
    if (status !== r.status || o.fillT !== r.fillT) {
      r.status = status;
      r.fillT = o.fillT;
      r.exitT = o.status === "closed" ? o.exitT : (o.cancelT ?? o.exitT);
      r.r = o.status === "closed" ? o.R : null;
      changed = true;
    }
    if ((status === "win" || status === "loss" || status === "expired") && !r.outcomeSent) {
      r.outcomeSent = true;
      changed = true;
      try {
        await sendImpl(formatIdea1Outcome({ direction: r.direction, status: status as "win" | "loss" | "expired", r: r.r }));
      } catch (err) {
        console.warn("idea1 outcome telegram failed", err);
      }
    }
  }

  const losses = collectLosses(option2Alerts, stored.records, m1, nowSec);

  // 2. Daily stop notice, once per CET day, only when an Idea 1 alert could otherwise still come today.
  const today = cetDay(nowSec);
  const stopNow = new PortfolioView().dailyStopHit(nowSec);
  if (stopNow && !portfolioState().stopSentDays.includes(today)) {
    portfolioState().stopSentDays.push(today);
    changed = true;
    try {
      await sendImpl(DAILY_STOP_MESSAGE);
    } catch (err) {
      console.warn("daily stop telegram failed", err);
    }
  }

  // 3. New candidates.
  if (book.marketOpen === true) {
    const cands = idea1Candidates(m5, m15, mergePoolBars(m1, m5));
    for (const c of cands) {
      if (c.confirmT > nowSec) continue;
      if (nowSec - c.confirmT > IDEA1_MAX_CONFIRM_AGE_SEC) continue;
      if (c.confirmT < stored.startedAt - IDEA1_MAX_CONFIRM_AGE_SEC) continue;
      if (stored.records.some((r) => r.id === c.id)) continue;
      const prog = simulateIdea1(c, m1, nowSec);
      if (prog.status !== "pending") continue; // already filled, cancelled or expired before we saw it
      if (stored.records.some((r) => r.id === c.id)) continue;
      const d = portfolioGate("idea1", nowSec);
      if (!d.ok) continue;
      // Demo auto-placement first, so the alert can say whether the demo order went on.
      let placed: AutoTradeLogEntry | null = null;
      try {
        placed = await placeImpl({ id: c.id, direction: c.direction, entry: c.entry, stop: c.stop, dol: c.dol, expiresAtSec: Math.max(c.winEndT, c.confirmT + 60) });
      } catch (err) {
        console.error("idea1 autotrade hook failed", err);
      }
      const message = idea1Message(c, placed?.status === "placed");
      const rec: Idea1Record = {
        ...c,
        alertedAt: nowSec,
        message,
        telegram: "pending",
        status: "pending",
        fillT: null,
        exitT: null,
        r: null,
        autoTrade: placed
          ? { status: placed.status, reason: placed.reason, orderId: placed.orderId ?? null, volume: placed.volume, at: placed.at }
          : null,
      };
      stored.records.push(rec);
      recordPortfolioOrder(
        {
          id: c.id,
          method: "idea1",
          direction: c.direction,
          action: "limit",
          placed: c.confirmT,
          day: c.day,
          entry: c.entry,
          stop: c.stop,
          tp: c.dol,
          rr: c.rr,
          winEndT: c.winEndT,
          prio: c.tf === "15m" ? 1 : 2,
          brokerOrderId: placed?.status === "placed" ? (placed.orderId ?? null) : null,
        },
        m1,
      );
      await syncPortfolioBroker();
      save();
      try {
        rec.telegram = await sendImpl(message);
      } catch {
        rec.telegram = "failed";
      }
      changed = true;
    }
  }
  await syncPortfolioBroker();
  if (changed) save();
}

export interface ForwardLogRow {
  method: "option2" | "idea1";
  id: string;
  alertedAt: number;
  direction: string;
  entry: number;
  sl: number;
  tp: number;
  rr: number;
  status: string;
  filled: boolean;
  fillT: number | null;
  exitT: number | null;
  r: number | null;
  demoOrder: string | null;
}

let fwdCache: { at: number; rows: ForwardLogRow[] } | null = null;

/**
 * Forward-test log, one row per alert, each method judged by its own rules:
 * Option 2 at fixed 1:2 from plan.entry; Idea 1 at the OTE limit with the DOL target.
 * Simulated on OANDA 1m BID candles (Idea 1 with the 0.5 pip spread), independent of broker fills.
 */
export function buildForwardLog(option2Alerts: AlertRecord[], m1: readonly Candle[], nowSec: number): ForwardLogRow[] {
  load();
  const rows: ForwardLogRow[] = [];
  for (const a of option2Alerts) {
    if (isTest(a) || a.suppressedByOption2 || !a.setup || a.pair !== "EUR/USD") continue;
    const p = a.setup;
    const risk = Math.abs(p.entry - p.stop);
    const s = simulateOption2Fixed2R(p, a.createdAt, m1, nowSec);
    rows.push({
      method: "option2",
      id: a.id,
      alertedAt: a.createdAt,
      direction: p.direction,
      entry: p.entry,
      sl: p.stop,
      tp: p.direction === "buy" ? p.entry + 2 * risk : p.entry - 2 * risk,
      rr: 2,
      status: s.status,
      filled: s.fillT !== null,
      fillT: s.fillT,
      exitT: s.exitT,
      r: s.status === "win" ? 2 : s.status === "loss" ? -1 : null,
      demoOrder: null,
    });
  }
  for (const r of stored.records) {
    rows.push({
      method: "idea1",
      id: r.id,
      alertedAt: r.alertedAt,
      direction: r.direction,
      entry: r.entry,
      sl: r.stop,
      tp: r.dol,
      rr: Number(r.rr.toFixed(2)),
      status: r.status,
      filled: r.fillT !== null,
      fillT: r.fillT,
      exitT: r.exitT,
      r: r.status === "win" ? Number(r.rr.toFixed(2)) : r.status === "loss" ? -1 : null,
      demoOrder: r.autoTrade ? r.autoTrade.status : null,
    });
  }
  return rows.sort((a, b) => a.alertedAt - b.alertedAt);
}

export function getIdea1State(): {
  alertsOnly: false;
  demoAutoPlace: true;
  dailyStopToday: boolean;
  records: Omit<Idea1Record, never>[];
} {
  load();
  const now = Math.floor(Date.now() / 1000);
  return {
    alertsOnly: false,
    demoAutoPlace: true,
    dailyStopToday: stored.stopSentDays.includes(cetDay(now)),
    records: stored.records.slice().reverse(),
  };
}

/** Cancel demo pending orders that the portfolio rules cancelled (other method filled, daily stop). */
export async function syncPortfolioBroker(): Promise<void> {
  const todo = brokerCancelsPending();
  if (!todo.length) return;
  const ids = todo.map((o) => String(o.brokerOrderId));
  const done = await cancelDemoOrders(ids, todo.map((o) => o.status).join(", "));
  for (const o of todo) if (done.includes(String(o.brokerOrderId))) o.brokerCancelled = true;
  savePortfolio();
}
