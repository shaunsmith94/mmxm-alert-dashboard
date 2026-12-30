import fs from "node:fs";
import path from "node:path";
import { computeEntryRange, formatHeadsUp, formatPlan, scanMarket, type PairCandles } from "../src/mmxm/engine";
import { formatSimpleAlert, formatSimpleHeadsUp } from "../src/mmxm/telegramFormat";
import { buildForwardLog, getIdea1State, runIdea1 } from "./idea1Live";
import { advancePortfolio, option2OrderSpec, portfolioGate, portfolioOrders, recordPortfolioOrder } from "./portfolioLive";
import { syncPortfolioBroker } from "./idea1Live";
import { sanitizeCandles } from "../src/mmxm/candles";
import { buildAlertSnapshot, mergeLiveCandlesIntoSnapshot } from "../src/mmxm/snapshot";
import { formatLondon, sessionAt } from "../src/mmxm/sessions";
import { isAlertEnabledPair, PAIRS } from "../src/mmxm/types";
import type { AlertRecord, AlertSnapshot, PairScan, Candle, ChartPayload, DashboardState, Direction, Grade, HeadsUp, Pair, Timeframe, TradePlan } from "../src/mmxm/types";
import { extendOandaHistory1m, loadBooks, loadOandaHistoryBooks, oandaConfigured, telegramConfigured } from "./feeds";
import { findLatestHistoricalSetup, type HistoricalSetup } from "../src/mmxm/backscan";
import { buildReplayBooks } from "../src/mmxm/replay";
import { evaluatePriorAlert, findBlockingActiveSetup, type HigherTimeframeCandles, type PriorAlert } from "../src/mmxm/dedup";
import { sendTelegram } from "./telegram";
import { executeAutoTrade } from "./metaapi";

const DATA_DIR = path.resolve(process.cwd(), "data");
const ALERT_FILE = path.join(DATA_DIR, "alerts.json");
const MAX_ALERTS = 200;
const PUBLIC_URL = (process.env.PUBLIC_URL || "https://mmxm-alert-dashboard.onrender.com").replace(/\/$/, "");

/** Cooldown per pair & direction (seconds) so the same move never spams duplicate alerts. */
export const ALERT_COOLDOWN_SEC = 45 * 60;

/** Direct link that opens the alert's live annotated chart on the dashboard. */
export function liveChartLink(id: string): string {
  return "Live annotated chart: " + PUBLIC_URL + "/?alert=" + encodeURIComponent(id);
}

function isTestAlert(a: AlertRecord): boolean {
  return a.telegram === "test" || a.id.startsWith("test-") || Boolean(a.testKind);
}

function isSupportedPair(pair: unknown): pair is Pair {
  return typeof pair === "string" && (PAIRS as readonly string[]).includes(pair);
}

/** Stable anchor key for a 1H model move (pair + direction + 1H sweep/CISD timestamps). */
export function moveKey(plan: TradePlan): string {
  const h1Sweep = plan.trigger?.htf?.h1SweepTime ?? "none";
  const h1Cisd = plan.trigger?.htf?.h1CisdTime ?? "none";
  return `${plan.pair}|${plan.direction}|${h1Sweep}|${h1Cisd}`;
}

/**
 * Deduplication & cooldown gate:
 * - Blocks exact duplicate plan IDs
 * - Blocks any second alert on the same 1H model (even across Standard / Early SMT / Structural modes)
 * - Enforces a per-pair, per-direction cooldown window (`ALERT_COOLDOWN_SEC`)
 */
export function priorAlertsOf(existing: AlertRecord[]): PriorAlert[] {
  return existing.map((a) => ({
    id: a.id,
    createdAt: a.createdAt,
    pair: a.pair,
    direction: a.direction,
    setup: a.setup,
    test: isTestAlert(a),
    ...(a.resolution ? { resolution: a.resolution } : {}),
    ...(a.dedupCheckpoint ? { dedupCheckpoint: a.dedupCheckpoint } : {}),
    ...(a.snapshot ? { initialCandles: a.snapshot.candles } : {}),
  }));
}

export function shouldEmitAlert(
  plan: TradePlan,
  existing: AlertRecord[],
  nowSec: number,
  /**
   * 1m candles of `plan.pair` up to now. When given, a new alert is also blocked while an earlier
   * alert on the same pair + direction is still unresolved (neither SL nor DOL TP2 hit), even after
   * the 45m cooldown and even if the 1H model label changed.
   */
  candles1m?: readonly Candle[],
  higher?: HigherTimeframeCandles,
): { ok: boolean; reason?: "duplicate_id" | "same_1h_model" | "cooldown" | "active_setup" } {
  const live = existing.filter((a) => !isTestAlert(a) && isSupportedPair(a.pair));
  if (live.some((a) => a.id === plan.id || a.setup?.id === plan.id)) {
    return { ok: false, reason: "duplicate_id" };
  }
  const mk = moveKey(plan);
  if (live.some((a) => a.setup && moveKey(a.setup) === mk)) {
    return { ok: false, reason: "same_1h_model" };
  }
  const recentSameDir = live.some(
    (a) =>
      a.pair === plan.pair &&
      a.direction === plan.direction &&
      Math.abs(nowSec - a.createdAt) < ALERT_COOLDOWN_SEC,
  );
  if (recentSameDir) {
    return { ok: false, reason: "cooldown" };
  }
  if (candles1m && findBlockingActiveSetup(plan, priorAlertsOf(live), candles1m, nowSec, { higher }).active) {
    return { ok: false, reason: "active_setup" };
  }
  return { ok: true };
}

const HEADSUP_FILE = path.join(DATA_DIR, "headsup.json");

/** A heads-up that was already sent. Stored separately from real alerts so it can never act as a trade. */
export interface HeadsUpRecord {
  id: string;
  key: string;
  moveKey: string;
  createdAt: number;
  pair: Pair;
  direction: Direction;
  irlSweepTime: number;
  telegram: "sent" | "skipped" | "failed";
  message: string;
}

/** Stable key for one armed move: pair + direction + 1H sweep/CISD anchors + the IRL sweep. */
export function headsUpKey(h: HeadsUp): string {
  return `${h.pair}|${h.direction}|${h.h1SweepTime ?? "none"}|${h.h1CisdTime ?? "none"}|${h.irlSweepTime}`;
}

export function headsUpMoveKey(h: HeadsUp): string {
  return `${h.pair}|${h.direction}|${h.h1SweepTime ?? "none"}|${h.h1CisdTime ?? "none"}`;
}

/**
 * Heads-up gate. Sends at most once per armed move:
 * - never twice for the same pair + direction + 1H move + IRL sweep
 * - never twice for the same 1H move (even if a later IRL sweep prints)
 * - 45-minute cooldown per pair + direction between heads-ups
 * - never when a full 1m setup is present on this scan (the trade alert goes out instead)
 * - never while an earlier real trade on the same pair + direction is still unresolved
 * - never after the real trade alert for the same 1H move has already gone out
 * Heads-up records are NOT consulted by shouldEmitAlert, so a heads-up never blocks the real entry alert.
 */
export function shouldEmitHeadsUp(
  h: HeadsUp,
  priorHeadsUps: readonly HeadsUpRecord[],
  realAlerts: AlertRecord[],
  nowSec: number,
  candles1m: readonly Candle[],
  fullSetupOnScan: TradePlan | null,
  higher?: HigherTimeframeCandles,
): { ok: boolean; reason?: "full_setup" | "already_sent" | "same_move" | "cooldown" | "active_setup" | "entry_already_alerted" } {
  if (fullSetupOnScan?.rrOk) return { ok: false, reason: "full_setup" };
  const key = headsUpKey(h);
  const mk = headsUpMoveKey(h);
  if (priorHeadsUps.some((r) => r.key === key || r.id === h.id)) return { ok: false, reason: "already_sent" };
  if (priorHeadsUps.some((r) => r.moveKey === mk)) return { ok: false, reason: "same_move" };
  if (
    priorHeadsUps.some(
      (r) => r.pair === h.pair && r.direction === h.direction && Math.abs(nowSec - r.createdAt) < ALERT_COOLDOWN_SEC,
    )
  ) {
    return { ok: false, reason: "cooldown" };
  }
  const live = realAlerts.filter((a) => !isTestAlert(a) && isSupportedPair(a.pair) && a.setup);
  if (live.some((a) => a.setup && moveKey(a.setup) === mk)) return { ok: false, reason: "entry_already_alerted" };
  const stub = { id: h.id, pair: h.pair, direction: h.direction, dol: h.dol } as TradePlan;
  if (findBlockingActiveSetup(stub, priorAlertsOf(live), candles1m, nowSec, { higher }).active) {
    return { ok: false, reason: "active_setup" };
  }
  return { ok: true };
}

let headsUps: HeadsUpRecord[] = [];

function loadHeadsUps(): void {
  try {
    if (!fs.existsSync(HEADSUP_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(HEADSUP_FILE, "utf8")) as HeadsUpRecord[];
    headsUps = Array.isArray(parsed) ? parsed.filter((r) => isSupportedPair(r.pair)).slice(-MAX_ALERTS) : [];
  } catch {
    headsUps = [];
  }
}

function saveHeadsUps(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  headsUps = headsUps.slice(-MAX_ALERTS);
  fs.writeFileSync(HEADSUP_FILE, JSON.stringify(headsUps));
}

/** Only the newest alerts keep their (candle-heavy) chart snapshot, so alerts.json stays small. */
const MAX_SNAPSHOTS = 60;

let scanning = false;
let lastScanAt: number | null = null;
let state: DashboardState | null = null;
let booksCache: Awaited<ReturnType<typeof loadBooks>> = [];
const seen = new Set<string>();
const seenMoves = new Set<string>();
let alerts: AlertRecord[] = [];

function loadAlerts(): void {
  try {
    if (!fs.existsSync(ALERT_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(ALERT_FILE, "utf8")) as AlertRecord[];
    // Exclude any legacy BTC/USD or XAU/USD alerts cleanly.
    alerts = parsed.filter((a) => isSupportedPair(a.pair)).slice(-MAX_ALERTS);
    for (const a of alerts) {
      if (a.setup?.id) seen.add(a.setup.id);
      if (!isTestAlert(a) && a.setup) seenMoves.add(moveKey(a.setup));
    }
  } catch {
    alerts = [];
  }
}

function saveAlerts(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  alerts = capAlerts(alerts.filter((a) => isSupportedPair(a.pair)));
  const tmp = ALERT_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(alerts));
  fs.renameSync(tmp, ALERT_FILE);
}

/** Update stored alerts once per scan, before checking for new alerts. Only LIVE data may change saved state. */
export function updateAlertResolutions(existing: AlertRecord[], books: readonly PairCandles[], nowSec: number): AlertRecord[] {
  let changed = false;
  const updated = existing.map((a) => {
    if (isTestAlert(a) || !a.setup || !isSupportedPair(a.pair) || a.createdAt > nowSec || a.resolution) return a;
    const book = books.find((b) => b.pair === a.pair);
    if (!book || book.source !== "LIVE") return a;
    const result = evaluatePriorAlert(priorAlertsOf([a])[0], book.candles["1m"] ?? [], nowSec, book.candles);
    if (result.resolution) {
      changed = true;
      const { dedupCheckpoint: _drop, ...rest } = a;
      return { ...rest, resolution: result.resolution };
    }
    if (result.checkpoint && result.checkpoint.until !== a.dedupCheckpoint?.until) {
      changed = true;
      return { ...a, dedupCheckpoint: result.checkpoint };
    }
    return a;
  });
  return changed ? updated : existing;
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
    .filter((a) => isSupportedPair(a.pair) && !a.suppressedByOption2 && !a.suppressedByPortfolio)
    .slice()
    .reverse()
    .map((a) => {
      const { snapshot, ...rest } = a;
      return { ...rest, hasSnapshot: Boolean(snapshot) };
    });
}

export function getAlertSnapshot(id: string, mode: "live" | "snapshot" = "live"): AlertSnapshot | null {
  const alert = alerts.find((a) => a.id === id && isSupportedPair(a.pair) && !a.suppressedByOption2);
  const stored = alert?.snapshot;
  if (!alert || !stored) return null;
  if (mode === "snapshot") return { ...stored, mode: "snapshot", isLive: false };
  // Live view: merge the 1m candles printed since the alert (LIVE feed only, never demo candles).
  const book = booksCache.find((b) => b.pair === alert.pair);
  const scan = state?.pairs.find((p) => p.pair === alert.pair);
  const liveFeed = book?.source === "LIVE";
  return mergeLiveCandlesIntoSnapshot(stored, liveFeed ? (book?.candles["1m"] ?? []) : [], {
    isLiveAlert: !isTestAlert(alert),
    marketOpen: liveFeed && (scan?.marketOpen ?? book?.marketOpen) === true,
    nowSec: Math.floor(Date.now() / 1000),
  });
}

loadAlerts();
loadHeadsUps();


/**
 * Option 2 (verified 2026 backtest: 44 filled, 26W/18L, +34.0R, 4.0R max DD):
 * a live trade signal needs BOTH the 1H 50% EQ rebalance and a clean 15m Turtle Soup,
 * and must not be in the Asia session (22:00–08:00 London).
 * These are the exact engine notes the backtest filtered on.
 */
export const OPTION2_EQ_NOTE = "1H 50% EQ rebalance (optional confluence)";
export const OPTION2_TURTLE_NOTE = "15m Turtle Soup";

export function passesOption2Gate(plan: (Pick<TradePlan, "notes"> & Partial<Pick<TradePlan, "session">>) | null | undefined): boolean {
  const notes = plan?.notes ?? [];
  return notes.includes(OPTION2_EQ_NOTE) && notes.includes(OPTION2_TURTLE_NOTE) && plan?.session !== "Asia";
}

async function recordSetup(plan: TradePlan, candles1m: Candle[], nowSec: number, higher?: HigherTimeframeCandles): Promise<void> {
  // Muted pairs (GBP/USD) are analysed for SMT only and never alert.
  if (!isAlertEnabledPair(plan.pair)) return;
  const mk = moveKey(plan);
  if (seen.has(plan.id) || seenMoves.has(mk)) return;
  const check = shouldEmitAlert(plan, alerts, nowSec, candles1m, higher);
  if (!check.ok) return;
  seen.add(plan.id);
  seenMoves.add(mk);
  // Dashboard keeps the detailed plan text; Telegram gets the simplified format.
  const message = formatPlan(plan) + "\n\n" + liveChartLink(plan.id);
  let snapshot: AlertSnapshot | null = null;
  try {
    snapshot = buildAlertSnapshot(plan, candles1m, nowSec);
  } catch (err) {
    console.error("snapshot capture failed", err);
  }
  // Option 2 gate. The setup is still recorded (silently) so the duplicate filter sees exactly the
  // same alert stream as before; only setups with BOTH 1H 50% EQ and 15m Turtle Soup are alerted/traded.
  const option2 = passesOption2Gate(plan);
  // Shared portfolio rules (one open EUR/USD position, daily stop halts both methods).
  let gate = { ok: true, reason: "ok" };
  if (option2 && plan.pair === "EUR/USD") {
    const b1 = candles1m;
    advancePortfolio(b1, nowSec);
    gate = portfolioGate("option2", nowSec);
  }
  const portfolioBlocked = option2 && !gate.ok;
  // Option 2 auto-trade runs first so a placed demo order can be noted on the alert itself.
  let autoPlaced = false;
  let brokerOrderId: string | null = null;
  if (option2 && !portfolioBlocked) {
    try {
      const ex = await executeAutoTrade(plan, { alertId: plan.id });
      autoPlaced = ex?.status === "placed";
      brokerOrderId = ex?.orderId ?? null;
    } catch (err) {
      console.error("autotrade hook failed", err);
    }
  }
  const telegramText = formatSimpleAlert({
    pair: plan.pair,
    direction: plan.direction,
    method: "option2",
    entry: plan.entry,
    tp: computeEntryRange(plan).target2R,
    sl: plan.stop,
    rr: 2,
    autoPlaced,
  });
  const telegram = option2 && !portfolioBlocked ? await sendTelegram(telegramText) : "skipped";
  if (option2 && !portfolioBlocked && plan.pair === "EUR/USD") {
    const spec = option2OrderSpec(plan, candles1m, nowSec);
    if (spec) {
      const last = [...candles1m].reverse().find((b) => b.time + 60 <= nowSec);
      recordPortfolioOrder(
        {
          id: "option2|" + plan.id,
          method: "option2",
          direction: plan.direction,
          action: spec.action,
          placed: last ? last.time + 60 : nowSec,
          alertT: last?.time,
          entry: spec.entry,
          stop: spec.stop,
          tp: spec.tp,
          rr: 2,
          brokerOrderId,
        },
        candles1m,
      );
    }
    await syncPortfolioBroker();
  }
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
    ...(option2 ? {} : { suppressedByOption2: true }),
    ...(portfolioBlocked ? { suppressedByPortfolio: gate.reason } : {}),
  };
  alerts = [...alerts, record];
  saveAlerts();
  if (!option2) return;
  // Demo auto-execution already ran above (Option 2 only). Idea 1 never reaches this function.
}


async function recordHeadsUp(h: HeadsUp, candles1m: Candle[], nowSec: number, fullSetupOnScan: TradePlan | null, higher?: HigherTimeframeCandles): Promise<void> {
  if (!isAlertEnabledPair(h.pair)) return;
  // Daily stop halts both methods for the rest of the CET day.
  if (h.pair === "EUR/USD") {
    advancePortfolio(candles1m, nowSec);
    if (!portfolioGate("option2", nowSec).ok && portfolioGate("option2", nowSec).reason === "daily stop") return;
  }
  // No Asia heads-ups: Asia Option 2 entries are suppressed. Don't record it, so London can still send one.
  if (h.session === "Asia") return;
  const check = shouldEmitHeadsUp(h, headsUps, alerts, nowSec, candles1m, fullSetupOnScan, higher);
  if (!check.ok) return;
  const message = formatHeadsUp(h, PUBLIC_URL);
  const telegramText = formatSimpleHeadsUp({ pair: h.pair, direction: h.direction, method: "option2" });
  // Record before sending so a slow Telegram call can never double-send on the next scan.
  headsUps = [
    ...headsUps,
    {
      id: h.id,
      key: headsUpKey(h),
      moveKey: headsUpMoveKey(h),
      createdAt: Math.floor(Date.now() / 1000),
      pair: h.pair,
      direction: h.direction,
      irlSweepTime: h.irlSweepTime,
      telegram: "skipped",
      message,
    },
  ];
  saveHeadsUps();
  const telegram = await sendTelegram(telegramText);
  headsUps = headsUps.map((r) => (r.id === h.id ? { ...r, telegram } : r));
  saveHeadsUps();
}

/** Dashboard view of a pair: hide live setups that fail the Option 2 gate (they are not trade signals). */
function visiblePair(p: PairScan): PairScan {
  const setup = p.setup && passesOption2Gate(p.setup) ? p.setup : null;
  const rejected = p.rejected && passesOption2Gate(p.rejected) ? p.rejected : null;
  const asiaHeadsUp = p.headsUp?.session === "Asia";
  if (setup === p.setup && rejected === p.rejected && !asiaHeadsUp) return p;
  return { ...p, setup, rejected, ...(asiaHeadsUp ? { headsUp: null } : {}) };
}

export async function runScan(): Promise<DashboardState> {
  if (scanning && state) return state;
  scanning = true;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    booksCache = await loadBooks(nowSec);
    const { pairs } = scanMarket(booksCache, nowSec);
    const updatedAlerts = updateAlertResolutions(alerts, booksCache, nowSec);
    if (updatedAlerts !== alerts) {
      alerts = updatedAlerts;
      try {
        saveAlerts();
      } catch (err) {
        console.error("alert resolution save failed", err);
      }
    }
    for (const pair of pairs) {
      // Only alert on valid-RR setups from LIVE data while that market is open.
      // Demo/replay candles and the FX weekend close must never trigger Telegram.
      if (pair.setup?.rrOk && pair.source === "LIVE" && pair.marketOpen === true && isAlertEnabledPair(pair.pair)) {
        const book = booksCache.find((b) => b.pair === pair.pair);
        await recordSetup(pair.setup, book?.candles["1m"] ?? [], nowSec, book?.candles);
      }
      // Heads-up only when this scan has no full 1m setup for the pair (never both on the same scan).
      if (!pair.setup?.rrOk && pair.headsUp && pair.source === "LIVE" && pair.marketOpen === true && isAlertEnabledPair(pair.pair)) {
        const book = booksCache.find((b) => b.pair === pair.pair);
        await recordHeadsUp(pair.headsUp, book?.candles["1m"] ?? [], nowSec, pair.setup, book?.candles);
      }
    }
    // Idea 1 forward test (EUR/USD, demo auto-placement via its own tagged orders). Isolated from Option 2.
    try {
      await runIdea1(booksCache, alerts, nowSec);
    } catch (err) {
      console.error("idea1 scan failed", err);
    }
    lastScanAt = nowSec;
    const demo = pairs.some((p) => p.source === "DEMO");
    state = {
      generatedAt: nowSec,
      londonTime: formatLondon(nowSec),
      session: sessionAt(nowSec),
      scanning: false,
      lastScanAt,
      oandaConfigured: oandaConfigured(),
      telegramConfigured: telegramConfigured(),
      demoBanner: demo ? "Replay / Demo Data — add OANDA key for live EUR/USD & GBP/USD" : null,
      pairs: pairs.map(visiblePair),
      signals: pairs.flatMap((p) => [p.setup, p.rejected].filter((x): x is TradePlan => Boolean(x) && passesOption2Gate(x))),
      alerts: publicAlerts(),
      idea1: getIdea1State(),
      forwardLog: (() => {
        const b = booksCache.find((x) => x.pair === "EUR/USD");
        return buildForwardLog(alerts, b?.candles["1m"] ?? [], nowSec);
      })(),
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
    setup: [scan.setup, scan.rejected].find((x) => Boolean(x) && passesOption2Gate(x)) ?? null,
  };
}

const TEST_HEADER = "\ud83e\uddea TEST ALERT (SAMPLE SETUP \u2014 NO TRADE IMPLIED)";

interface SampleSetup {
  plan: TradePlan;
  candles1m: Candle[];
}

function pickSampleSetup(nowSec: number): SampleSetup | null {
  const replay = buildReplayBooks(nowSec);
  const books: PairCandles[] = (Object.keys(replay) as Pair[]).map((pair) => ({
    pair,
    source: "DEMO",
    sourceLabel: "Replay / Demo Data",
    marketOpen: false,
    candles: replay[pair].byTf,
  }));
  const { pairs } = scanMarket(books, nowSec);
  const verified = pairs.filter((p) => p.setup?.rrOk).map((p) => p.setup as TradePlan);
  const hasSmt = (plan: TradePlan) => Boolean(plan.trigger?.smt);
  const hasEq = (plan: TradePlan) => {
    const h = plan.trigger?.htf;
    return Boolean(h && h.eq !== null && h.eqHigh !== null && h.eqLow !== null && h.zone);
  };
  const plan =
    verified.find((p) => p.pair === "GBP/USD" && hasSmt(p) && hasEq(p)) ??
    verified.find((p) => hasSmt(p) && hasEq(p)) ??
    verified.find((p) => hasSmt(p)) ??
    verified[0];
  if (!plan) return null;
  return { plan, candles1m: replay[plan.pair]?.candles1m ?? [] };
}

/** Thrown by the historical test alert when no real setup could be produced. Never falls back to replay data. */
export class HistoricalTestError extends Error {
  constructor(
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const HISTORY_GRADES: Grade[] = ["A+", "A++"];
const HISTORY_PAGE_1M = 5000;
const HISTORY_MAX_PAGES = 4;
const HISTORY_BUDGET_MS = 80_000;
const HISTORY_SLICE_MS = 400;

const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

interface HistoryProgress {
  books: PairCandles[];
  beforeSec: number | undefined;
  candlesScanned: number;
  earliestSec: number | null;
  latestSec: number | null;
  bestValid: Grade | null;
  bestRejected: Grade | null;
  pages: number;
  updatedAt: number;
}

let historyProgress: HistoryProgress | null = null;
const HISTORY_RESUME_MS = 20 * 60_000;

export async function findRealHistoricalSetup(): Promise<{
  found: HistoricalSetup;
  candlesScanned: number;
  earliestSec: number;
  latestSec: number;
  pages: number;
}> {
  const deadline = Date.now() + HISTORY_BUDGET_MS;
  let prog: HistoryProgress;
  if (historyProgress && Date.now() - historyProgress.updatedAt < HISTORY_RESUME_MS) {
    prog = historyProgress;
  } else {
    historyProgress = null;
    try {
      const books = await loadOandaHistoryBooks(["EUR/USD", "GBP/USD"], HISTORY_PAGE_1M);
      prog = { books, beforeSec: undefined, candlesScanned: 0, earliestSec: null, latestSec: null, bestValid: null, bestRejected: null, pages: 1, updatedAt: Date.now() };
    } catch (err) {
      throw new HistoricalTestError(
        "Could not load real OANDA history: " + (err instanceof Error ? err.message : String(err)),
      );
    }
  }
  const books = prog.books;
  const rank = (g: Grade | null) => (g === "A++" ? 3 : g === "A+" ? 2 : g === "A" ? 1 : 0);
  let timedOut = false;

  for (;;) {
    let exhausted = false;
    while (!exhausted) {
      if (Date.now() > deadline) {
        timedOut = true;
        break;
      }
      const r = findLatestHistoricalSetup(books, "EUR/USD", HISTORY_GRADES, {
        beforeSec: prog.beforeSec,
        deadlineMs: Date.now() + HISTORY_SLICE_MS,
      });
      prog.candlesScanned += r.candlesScanned;
      if (r.latestSec !== null && prog.latestSec === null) prog.latestSec = r.latestSec;
      if (r.earliestSec !== null) prog.earliestSec = r.earliestSec;
      if (rank(r.bestValidGrade) > rank(prog.bestValid)) prog.bestValid = r.bestValidGrade;
      if (rank(r.bestRejectedGrade) > rank(prog.bestRejected)) prog.bestRejected = r.bestRejectedGrade;
      if (r.found) {
        historyProgress = null;
        return {
          found: r.found,
          candlesScanned: prog.candlesScanned,
          earliestSec: prog.earliestSec ?? r.found.atSec,
          latestSec: prog.latestSec ?? r.found.atSec,
          pages: prog.pages,
        };
      }
      if (r.timedOut) {
        prog.beforeSec = r.earliestSec ?? prog.beforeSec;
        await yieldLoop();
        continue;
      }
      exhausted = true;
    }
    if (timedOut || prog.pages >= HISTORY_MAX_PAGES) break;
    let added = 0;
    try {
      added = await extendOandaHistory1m(books, HISTORY_PAGE_1M);
    } catch (err) {
      console.warn("OANDA history paging failed", err);
      break;
    }
    if (added <= 0) break;
    prog.pages++;
    if (prog.earliestSec !== null) prog.beforeSec = prog.earliestSec - 1;
  }

  prog.updatedAt = Date.now();
  historyProgress = timedOut ? prog : null;
  const { earliestSec, latestSec, candlesScanned, pages, bestValid, bestRejected } = prog;
  const range =
    earliestSec !== null && latestSec !== null
      ? `${formatLondon(earliestSec)} → ${formatLondon(latestSec)}`
      : "no usable candles";
  const best = bestValid
    ? `best valid grade seen: ${bestValid}`
    : bestRejected
      ? `only RR-rejected plans seen (best grade ${bestRejected})`
      : "no valid setups at all";
  throw new HistoricalTestError(
    `No A+/A++ EUR/USD setup found in real OANDA history scanned (${range}, ${candlesScanned} 1m candles over ${pages} page(s)${timedOut ? ", time budget reached — call again to resume from here" : ""}); ${best}.`,
    { earliestSec, latestSec, candlesScanned, pages, timedOut, resumable: timedOut, bestValidGrade: bestValid, bestRejectedGrade: bestRejected },
  );
}

async function sendHistoricalTestAlert(): Promise<AlertRecord> {
  const { found, candlesScanned, earliestSec, latestSec, pages } = await findRealHistoricalSetup();
  const { plan, snapshot, atSec } = found;
  console.log(
    `historical test alert: ${plan.id} at ${atSec} (${candlesScanned} candles, ${earliestSec}..${latestSec}, ${pages} page(s))`,
  );
  const alertId = `test-hist-${atSec}-${Date.now()}`;
  const message = [
    "\ud83e\uddea TEST ALERT \u2014 REAL HISTORICAL OANDA SETUP",
    `Occurred: ${formatLondon(atSec)} (backscan test \u2014 not a live trade)`,
    "",
    formatPlan(plan),
    "",
    liveChartLink(alertId),
  ].join("\n");
  const telegram = telegramConfigured() ? await sendTelegram(message) : "skipped";
  const record: AlertRecord = {
    id: alertId,
    createdAt: atSec,
    pair: plan.pair,
    direction: plan.direction,
    grade: plan.grade,
    cisdMode: plan.cisdMode,
    session: plan.session,
    message,
    telegram: telegram === "sent" ? "test" : telegram,
    setup: plan,
    testKind: "oanda-history",
    occurredAt: atSec,
    ...(snapshot ? { snapshot } : {}),
    hasSnapshot: Boolean(snapshot),
  };
  alerts = [...alerts, record];
  saveAlerts();
  if (state) state.alerts = publicAlerts();
  return record;
}

export async function sendTestAlert(): Promise<AlertRecord> {
  if (oandaConfigured()) return sendHistoricalTestAlert();
  const nowSec = Math.floor(Date.now() / 1000);
  let sample: SampleSetup | null = null;
  try {
    sample = pickSampleSetup(nowSec);
  } catch (err) {
    console.error("test alert sample setup failed", err);
  }

  let snapshot: AlertSnapshot | null = null;
  if (sample) {
    try {
      snapshot = buildAlertSnapshot(sample.plan, sample.candles1m, nowSec);
    } catch (err) {
      console.error("test alert snapshot capture failed", err);
    }
  }

  const alertId = `test-${Date.now()}`;
  const message = sample
    ? `${TEST_HEADER}\n\n${formatPlan(sample.plan)}\n\n${liveChartLink(alertId)}`
    : [
        "MMXM TEST ALERT",
        "Shaun Smith Buy/Sell desk",
        `Session: ${sessionAt(nowSec)}`,
        "This is a connectivity check. No trade is implied.",
      ].join("\n");
  const telegram = telegramConfigured() ? await sendTelegram(message) : "skipped";
  const plan = sample?.plan ?? null;
  const record: AlertRecord = {
    id: alertId,
    createdAt: Math.floor(Date.now() / 1000),
    pair: plan?.pair ?? "EUR/USD",
    direction: plan?.direction ?? "buy",
    grade: plan?.grade ?? "A",
    cisdMode: plan?.cisdMode ?? "standard",
    session: plan?.session ?? sessionAt(nowSec),
    message,
    telegram: telegram === "sent" ? "test" : telegram,
    setup: plan,
    testKind: "replay",
    ...(snapshot ? { snapshot } : {}),
    hasSnapshot: Boolean(snapshot),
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
