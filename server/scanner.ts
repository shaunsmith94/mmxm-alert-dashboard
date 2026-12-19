import fs from "node:fs";
import path from "node:path";
import { formatPlan, scanMarket } from "../src/mmxm/engine";
import { sanitizeCandles } from "../src/mmxm/candles";
import { buildAlertSnapshot } from "../src/mmxm/snapshot";
import { formatLondon, sessionAt } from "../src/mmxm/sessions";
import type { AlertRecord, AlertSnapshot, Candle, ChartPayload, DashboardState, Pair, Timeframe, TradePlan } from "../src/mmxm/types";
import { loadBooks, oandaConfigured, telegramConfigured } from "./feeds";
import { sendTelegram } from "./telegram";

const DATA_DIR = path.resolve(process.cwd(), "data");
const ALERT_FILE = path.join(DATA_DIR, "alerts.json");
const MAX_ALERTS = 200;
/** Only the newest alerts keep their (candle-heavy) chart snapshot, so alerts.json stays small. */
const MAX_SNAPSHOTS = 60;

let scanning = false;
let lastScanAt: number | null = null;
let state: DashboardState | null = null;
let booksCache: Awaited<ReturnType<typeof loadBooks>> = [];
const seen = new Set<string>();
let alerts: AlertRecord[] = [];

function loadAlerts(): void {
  try {
    if (!fs.existsSync(ALERT_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(ALERT_FILE, "utf8")) as AlertRecord[];
    alerts = parsed.slice(-MAX_ALERTS);
    for (const a of alerts) {
      if (a.setup?.id) seen.add(a.setup.id);
    }
  } catch {
    alerts = [];
  }
}

function saveAlerts(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  alerts = capAlerts(alerts);
  fs.writeFileSync(ALERT_FILE, JSON.stringify(alerts));
}

function capAlerts(list: AlertRecord[]): AlertRecord[] {
  const kept = list.slice(-MAX_ALERTS);
  const cutoff = kept.length - MAX_SNAPSHOTS;
  return kept.map((a, i) => {
    if (i >= cutoff || !a.snapshot) return a;
    const { snapshot: _drop, ...rest } = a;
    return rest;
  });
}

/** Alerts as sent in /api/state: snapshots are fetched on demand (see getAlertSnapshot). */
function publicAlerts(): AlertRecord[] {
  return alerts
    .slice()
    .reverse()
    .map((a) => {
      const { snapshot, ...rest } = a;
      return { ...rest, hasSnapshot: Boolean(snapshot) };
    });
}

export function getAlertSnapshot(id: string): AlertSnapshot | null {
  return alerts.find((a) => a.id === id)?.snapshot ?? null;
}

loadAlerts();

async function recordSetup(plan: TradePlan, candles1m: Candle[], nowSec: number): Promise<void> {
  if (seen.has(plan.id)) return;
  seen.add(plan.id);
  const message = formatPlan(plan);
  let snapshot: AlertSnapshot | null = null;
  try {
    snapshot = buildAlertSnapshot(plan, candles1m, nowSec);
  } catch (err) {
    console.error("snapshot capture failed", err);
  }
  const telegram = await sendTelegram(message);
  const record: AlertRecord = {
    id: plan.id,
    createdAt: Math.floor(Date.now() / 1000),
    pair: plan.pair,
    direction: plan.direction,
    grade: plan.grade,
    cisdMode: plan.cisdMode,
    session: plan.session,
    message,
    telegram,
    setup: plan,
    ...(snapshot ? { snapshot } : {}),
  };
  alerts = [...alerts, record];
  saveAlerts();
}

export async function runScan(): Promise<DashboardState> {
  if (scanning && state) return state;
  scanning = true;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    booksCache = await loadBooks(nowSec);
    const { pairs } = scanMarket(booksCache, nowSec);
    for (const pair of pairs) {
      // Only alert on valid-RR setups from LIVE data while that market is open.
      // Demo/replay candles and the FX/Gold weekend close must never trigger Telegram.
      if (pair.setup?.rrOk && pair.source === "LIVE" && pair.marketOpen === true) {
        const book = booksCache.find((b) => b.pair === pair.pair);
        await recordSetup(pair.setup, book?.candles["1m"] ?? [], nowSec);
      }
    }
    lastScanAt = nowSec;
    const demo = pairs.some((p) => p.source === "DEMO" && p.pair !== "BTC/USD");
    state = {
      generatedAt: nowSec,
      londonTime: formatLondon(nowSec),
      session: sessionAt(nowSec),
      scanning: false,
      lastScanAt,
      oandaConfigured: oandaConfigured(),
      telegramConfigured: telegramConfigured(),
      demoBanner: demo ? "Replay / Demo Data — add OANDA key for live FX & Gold" : null,
      pairs,
      signals: pairs.flatMap((p) => [p.setup, p.rejected].filter(Boolean) as TradePlan[]),
      alerts: publicAlerts(),
    };
    return state;
  } finally {
    scanning = false;
    if (state) state.scanning = false;
  }
}

export function getState(): DashboardState | null {
  return state;
}

export function getChart(pair: Pair, timeframe: Timeframe): ChartPayload | null {
  const book = booksCache.find((b) => b.pair === pair);
  const scan = state?.pairs.find((p) => p.pair === pair);
  if (!book || !scan) return null;
  return {
    pair,
    timeframe,
    source: book.source,
    candles: sanitizeCandles(book.candles[timeframe]),
    state: scan.timeframes[timeframe],
    setup: scan.setup ?? scan.rejected,
  };
}

export async function sendTestAlert(): Promise<AlertRecord> {
  const message = [
    "MMXM TEST ALERT",
    "Shaun Smith Buy/Sell desk",
    `Session: ${sessionAt(Math.floor(Date.now() / 1000))}`,
    "This is a connectivity check. No trade is implied.",
  ].join("\n");
  const telegram = telegramConfigured() ? await sendTelegram(message) : "skipped";
  const record: AlertRecord = {
    id: `test-${Date.now()}`,
    createdAt: Math.floor(Date.now() / 1000),
    pair: "EUR/USD",
    direction: "buy",
    grade: "A",
    cisdMode: "standard",
    session: sessionAt(Math.floor(Date.now() / 1000)),
    message,
    telegram: telegram === "sent" ? "test" : telegram,
    setup: null,
  };
  alerts = [...alerts, record];
  saveAlerts();
  if (state) state.alerts = publicAlerts();
  return record;
}

export function startPolling(): void {
  const tick = () => {
    runScan().catch((err) => console.error("scan failed", err));
  };
  tick();
  setInterval(tick, 20_000);
}
