import { decimals } from "../src/mmxm/candles";
import { buildAlertSnapshot } from "../src/mmxm/snapshot";
import { formatLondon } from "../src/mmxm/sessions";
import { PAIRS } from "../src/mmxm/types";
import type { AlertRecord, AlertSnapshot, Candle, DashboardState, Pair, PairScan, TradePlan } from "../src/mmxm/types";

/**
 * MT5 Desktop markup feed (read-only).
 *
 * GET /api/mt5/markup?symbol=<brokerSymbol>|pair=EUR/USD[&format=mt5|json]
 * The MMXM_Dashboard_Markup.mq5 Expert Advisor polls this and draws the levels, zones and numbered
 * trigger markers natively on the MT5 chart. Nothing here places or manages trades.
 */

/** Newest real alert is used for this long; after that the live setup / context is served instead. */
export const MAX_ALERT_AGE_SEC = 24 * 3600;

/** Map any broker symbol spelling (EURUSD.m, GOLD, XAUUSD.raw, BTCUSDT, ...) to a dashboard pair. */
export function normalizeSymbol(raw: string): Pair | null {
  const s = String(raw ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (!s) return null;
  if (s.includes("EURUSD")) return "EUR/USD";
  if (s.includes("GBPUSD")) return "GBP/USD";
  if (s.includes("XAUUSD") || s.startsWith("GOLD") || s === "XAU") return "XAU/USD";
  if (s.includes("BTCUSD") || s.includes("XBTUSD") || s === "BTC" || s === "XBT") return "BTC/USD";
  return null;
}

export function isTestAlert(a: AlertRecord): boolean {
  return a.telegram === "test" || a.id.startsWith("test-") || Boolean(a.testKind);
}

export type Mt5Source = "alert" | "setup" | "watching" | "context" | "demo";

export interface Mt5Setup {
  id: string;
  direction: "buy" | "sell";
  grade: string;
  cisdMode: string;
  rr: number;
  rrOk: boolean;
  tradeStatus: string;
  tradeStatusLabel: string;
  entryLow: number;
  entryHigh: number;
  sl: number;
  tp1: number;
  tp2: number;
  legEq: number | null;
  legLow: number | null;
  legHigh: number | null;
  sweptLevel: number | null;
  cisdLevel: number | null;
  smtSummary: string;
}

export interface Mt5Zone {
  kind: "entry_fvg" | "cisd_series";
  label: string;
  startTime: number;
  endTime: number;
  low: number;
  high: number;
}

export type Mt5MarkerRole =
  | "sweep"
  | "smt"
  | "cisd"
  | "displacement"
  | "fvg_inversion"
  | "eq"
  | "alert"
  | "outcome_entry"
  | "outcome_win"
  | "outcome_loss"
  | "other";

export interface Mt5Marker {
  num: number;
  role: Mt5MarkerRole;
  label: string;
  time: number;
  price: number;
  position: "above" | "below";
  detail: string;
}

export interface Mt5Markup {
  version: 1;
  pair: Pair;
  source: Mt5Source;
  /** LIVE / DEMO feed for this pair, NONE while the scanner is warming up. */
  dataSource: "LIVE" | "DEMO" | "NONE";
  marketOpen: boolean;
  session: string;
  londonTime: string;
  h1Bias: string;
  h1Dol: number | null;
  h1Eq: number | null;
  h1EqLow: number | null;
  h1EqHigh: number | null;
  h1Zone: string;
  price: number | null;
  updatedAt: number;
  alertId: string | null;
  notes: string[];
  setup: Mt5Setup | null;
  zones: Mt5Zone[];
  markers: Mt5Marker[];
}

export interface Mt5Context {
  state: DashboardState | null;
  /** Full alert records (with stored snapshots), oldest first. */
  alerts: AlertRecord[];
  /** Live-merged snapshot of an alert (post-alert candles, dynamic 50% EQ pullback, tradeStatus). */
  liveSnapshot: (alertId: string) => AlertSnapshot | null;
  candles1m: (pair: Pair) => Candle[];
  nowSec: number;
}

const clean = (s: string, max = 260): string =>
  String(s ?? "")
    .replace(/[|\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

function markerRole(role: string, label: string): Mt5MarkerRole {
  switch (role) {
    case "sweep":
    case "smt":
    case "cisd":
    case "displacement":
    case "fvg_inversion":
    case "eq":
      return role;
    case "entry":
      return "alert";
    case "outcome":
      if (/^entry/i.test(label)) return "outcome_entry";
      if (/sl|invalidated/i.test(label)) return "outcome_loss";
      return "outcome_win";
    default:
      return "other";
  }
}

function nearestH1Dol(scan: PairScan | undefined): number | null {
  const h1 = scan?.timeframes?.["1H"];
  if (!scan || !h1) return null;
  const bias = scan.alignment?.["1H"];
  const px = scan.price;
  if (bias === "buy") {
    const highs = h1.swings.filter((s) => s.kind === "high" && s.price > px).map((s) => s.price);
    return highs.length ? Math.min(...highs) : null;
  }
  if (bias === "sell") {
    const lows = h1.swings.filter((s) => s.kind === "low" && s.price < px).map((s) => s.price);
    return lows.length ? Math.max(...lows) : null;
  }
  return null;
}

/** Newest real (non-test) alert for the pair that is still fresh; an explicit id may select any alert. */
export function pickMarkupAlert(alerts: AlertRecord[], pair: Pair, nowSec: number, explicitId?: string): AlertRecord | null {
  if (explicitId) return alerts.find((a) => a.id === explicitId && a.pair === pair) ?? null;
  for (let i = alerts.length - 1; i >= 0; i--) {
    const a = alerts[i];
    if (a.pair !== pair || isTestAlert(a) || !a.snapshot) continue;
    if (nowSec - a.createdAt > MAX_ALERT_AGE_SEC) continue;
    return a;
  }
  return null;
}

function setupFrom(
  plan: TradePlan | null,
  snap: AlertSnapshot | null,
  status: { key: string; label: string },
): Mt5Setup | null {
  const level = (key: string, scope?: "leg"): number | null => {
    const l = snap?.levels.find((x) => x.key === key && (scope ? x.scope === scope : true));
    return l ? l.price : null;
  };
  const entryLow = level("entry_low") ?? plan?.entryLow ?? null;
  const entryHigh = level("entry_high") ?? plan?.entryHigh ?? null;
  const sl = level("sl") ?? plan?.stop ?? null;
  const tp1 = level("partial") ?? plan?.partial ?? null;
  const tp2 = level("runner") ?? plan?.dol ?? null;
  const direction = plan?.direction ?? snap?.direction;
  if (entryLow === null || entryHigh === null || sl === null || tp1 === null || tp2 === null || !direction) return null;
  const leg = plan?.trigger?.leg ?? null;
  const smt = snap?.validations?.find((v) => v.key === "smt");
  const t = plan?.trigger?.smt;
  const smtSummary = smt
    ? smt.label
    : t
      ? t.sweepingPair + " swept " + t.kind + " / " + t.laggingPair + " held"
      : "none";
  return {
    id: plan?.id ?? "",
    direction,
    grade: plan?.grade ?? "",
    cisdMode: plan?.cisdMode ?? "",
    rr: plan?.rr ?? 0,
    rrOk: plan?.rrOk ?? false,
    tradeStatus: status.key,
    tradeStatusLabel: status.label,
    entryLow,
    entryHigh,
    sl,
    tp1,
    tp2,
    legEq: level("eq", "leg") ?? leg?.eq ?? null,
    legLow: leg?.low ?? null,
    legHigh: leg?.high ?? null,
    sweptLevel: level("swept"),
    cisdLevel: level("cisd"),
    smtSummary,
  };
}

/** Build the markup payload for one pair: live alert > live setup > watching (rejected) > HTF context only. */
export function buildMt5Markup(pair: Pair, ctx: Mt5Context, opts: { alertId?: string } = {}): Mt5Markup {
  const { state, nowSec } = ctx;
  const scan = state?.pairs.find((p) => p.pair === pair);
  const demo = scan?.source === "DEMO";
  const h1 = scan?.timeframes?.["1H"];
  const eq = h1?.equilibrium ?? null;

  const markup: Mt5Markup = {
    version: 1,
    pair,
    source: "context",
    dataSource: scan ? scan.source : "NONE",
    marketOpen: scan?.marketOpen === true,
    session: scan?.session ?? state?.session ?? "",
    londonTime: state?.londonTime ?? formatLondon(nowSec),
    h1Bias: scan?.alignment?.["1H"] ?? "neutral",
    h1Dol: nearestH1Dol(scan),
    h1Eq: eq?.eq ?? null,
    h1EqLow: eq?.low ?? null,
    h1EqHigh: eq?.high ?? null,
    h1Zone: eq?.zone ?? "",
    price: scan?.price ?? null,
    updatedAt: scan?.updatedAt ?? state?.generatedAt ?? nowSec,
    alertId: null,
    notes: [],
    setup: null,
    zones: [],
    markers: [],
  };

  if (!scan) {
    markup.notes.push("Scanner warming up - no data for " + pair + " yet.");
    return markup;
  }
  if (demo) {
    // Replay candles do not match the broker's prices: never draw their levels on a live chart.
    markup.source = "demo";
    markup.notes.push("Dashboard feed for " + pair + " is on replay/demo data - markup paused until live prices return.");
    return markup;
  }

  const useAlert = pickMarkupAlert(ctx.alerts, pair, nowSec, opts.alertId);
  let snap: AlertSnapshot | null = null;
  let plan: TradePlan | null = null;
  let status = { key: "watching", label: "Watching" };

  if (useAlert) {
    snap = ctx.liveSnapshot(useAlert.id) ?? useAlert.snapshot ?? null;
    plan = useAlert.setup;
    markup.source = "alert";
    markup.alertId = useAlert.id;
    const ts = snap?.tradeStatus;
    status = ts ? { key: ts.state, label: ts.label } : { key: "awaiting_entry", label: "Awaiting entry" };
    if (ts?.detail) markup.notes.push(ts.detail);
    if (isTestAlert(useAlert)) markup.notes.push("TEST alert - not a live trade.");
  } else {
    const active = scan.setup ?? null;
    const rejected = active ? null : scan.rejected;
    plan = active ?? rejected;
    if (plan) {
      try {
        snap = buildAlertSnapshot(plan, ctx.candles1m(pair), nowSec);
      } catch {
        snap = null;
      }
      if (active) {
        markup.source = "setup";
        status = { key: "setup_active", label: "Live setup" + (scan.marketOpen ? "" : " (market closed)") };
      } else {
        markup.source = "watching";
        status = { key: "watching", label: "Watching - " + clean(plan.rejectedReason ?? "setup not valid yet", 90) };
        markup.notes.push("Watching only: " + clean(plan.rejectedReason ?? "setup not valid yet", 160));
      }
    }
  }

  const setup = setupFrom(plan, snap, status);
  if (setup) {
    markup.setup = setup;
    markup.zones = (snap?.zones ?? []).map((z) => ({
      kind: z.key,
      label: clean(z.label, 60),
      startTime: z.startTime,
      endTime: z.endTime,
      low: z.bottom,
      high: z.top,
    }));
    markup.markers = (snap?.markers ?? []).map((m) => ({
      num: m.n,
      role: markerRole(m.role, m.label),
      label: clean(m.label, 70),
      time: m.time,
      price: m.price,
      position: m.position,
      detail: clean(m.detail, 300),
    }));
    if (snap?.htfContext?.length) markup.notes.push(clean(snap.htfContext[0], 120));
  } else if (markup.source !== "context") {
    markup.source = "context";
  }
  return markup;
}

function num(pair: Pair, v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? "" : v.toFixed(decimals(pair));
}

/**
 * Pipe-delimited plain text for MQL5 (one record per line):
 *   MMXM|1
 *   META|pair|source|marketOpen|session|londonTime|h1Bias|h1Dol|h1Eq|updatedAt|h1EqLow|h1EqHigh|h1Zone|price|dataSource|alertId
 *   SETUP|id|direction|grade|cisdMode|rr|rrOk|tradeStatus|tradeStatusLabel|entryLow|entryHigh|sl|tp1|tp2|legEq|legLow|legHigh|sweptLevel|cisdLevel|smtSummary
 *   ZONE|kind|label|startTime|endTime|low|high
 *   MARKER|num|role|label|time|price|position|detail
 *   NOTE|text
 * Times are unix UTC seconds; empty = not available. No field ever contains a pipe or newline
 * (setup/alert ids are URL-encoded because the engine's ids contain pipes).
 */
export function serializeMt5(m: Mt5Markup): string {
  const p = m.pair;
  const n = (v: number | null | undefined) => num(p, v);
  const lines: string[] = ["MMXM|1"];
  lines.push(
    [
      "META",
      p,
      m.source,
      m.marketOpen ? "1" : "0",
      clean(m.session, 40),
      clean(m.londonTime, 40),
      m.h1Bias,
      n(m.h1Dol),
      n(m.h1Eq),
      String(m.updatedAt),
      n(m.h1EqLow),
      n(m.h1EqHigh),
      m.h1Zone,
      n(m.price),
      m.dataSource,
      encodeURIComponent(m.alertId ?? ""),
    ].join("|"),
  );
  const s = m.setup;
  if (s) {
    lines.push(
      [
        "SETUP",
        encodeURIComponent(s.id),
        s.direction,
        s.grade,
        s.cisdMode,
        s.rr.toFixed(2),
        s.rrOk ? "1" : "0",
        s.tradeStatus,
        clean(s.tradeStatusLabel, 100),
        n(s.entryLow),
        n(s.entryHigh),
        n(s.sl),
        n(s.tp1),
        n(s.tp2),
        n(s.legEq),
        n(s.legLow),
        n(s.legHigh),
        n(s.sweptLevel),
        n(s.cisdLevel),
        clean(s.smtSummary || "none", 120) || "none",
      ].join("|"),
    );
  }
  for (const z of m.zones) lines.push(["ZONE", z.kind, clean(z.label, 60), z.startTime, z.endTime, n(z.low), n(z.high)].join("|"));
  for (const k of m.markers) {
    lines.push(["MARKER", k.num, k.role, clean(k.label, 70), k.time, n(k.price), k.position, clean(k.detail, 300) || "-"].join("|"));
  }
  for (const t of m.notes) lines.push("NOTE|" + clean(t, 200));
  return lines.join("\n") + "\n";
}

export interface Mt5Response {
  status: number;
  contentType: string;
  body: string;
}

const first = (v: unknown): string => (Array.isArray(v) ? String(v[0] ?? "") : v === undefined || v === null ? "" : String(v));

/** Pure request handler (wired to Express in server/index.ts) so it can be unit tested without a server. */
export function handleMarkupRequest(query: Record<string, unknown>, ctx: Mt5Context): Mt5Response {
  const fmt = first(query.format).toLowerCase();
  const text = fmt === "mt5" || fmt === "tsv" || fmt === "text" || fmt === "txt";
  const fail = (status: number, error: string): Mt5Response =>
    text
      ? { status, contentType: "text/plain; charset=utf-8", body: "ERR|" + clean(error, 200) + "\n" }
      : { status, contentType: "application/json; charset=utf-8", body: JSON.stringify({ error, supportedPairs: PAIRS }) };

  const raw = first(query.symbol) || first(query.pair);
  if (!raw) return fail(400, "Missing ?symbol= (broker symbol) or ?pair= (e.g. EUR/USD)");
  const pair = normalizeSymbol(raw);
  if (!pair) return fail(400, "Unknown symbol '" + clean(raw, 40) + "' - supported: EUR/USD, GBP/USD, XAU/USD (GOLD), BTC/USD");
  const markup = buildMt5Markup(pair, ctx, { alertId: first(query.alert) || undefined });
  if (text) return { status: 200, contentType: "text/plain; charset=utf-8", body: serializeMt5(markup) };
  return { status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify(markup) };
}
