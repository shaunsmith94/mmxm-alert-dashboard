import { buildReplayBooks } from "../src/mmxm/replay";
import { isFxWeekend } from "../src/mmxm/sessions";
import type { Candle, Pair, Timeframe } from "../src/mmxm/types";
import { PAIRS, TIMEFRAMES } from "../src/mmxm/types";
import type { PairCandles } from "../src/mmxm/engine";

const cache = new Map<string, { at: number; candles: Candle[] }>();
const CACHE_MS = 15_000;

// Last-known-good LIVE candles per feed key. Never expires, so a brief provider
// outage reuses real live candles instead of dropping to demo/replay data.
const lastGoodLive = new Map<string, { at: number; candles: Candle[] }>();

function rememberLive(key: string, candles: Candle[]): Candle[] {
  lastGoodLive.set(key, { at: Date.now(), candles });
  return candles;
}

function staleLive(key: string, label: string, err: unknown): Candle[] | null {
  const good = lastGoodLive.get(key);
  if (!good) return null;
  const ageSec = Math.round((Date.now() - good.at) / 1000);
  console.warn(
    `${label} failed; reusing cached live candles for ${key} (last good ${ageSec}s ago)`,
    err instanceof Error ? err.message : err,
  );
  return good.candles;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const RETRY_DELAY_MS = 750;

function cached(key: string): Candle[] | null {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.candles;
  return null;
}

function put(key: string, candles: Candle[]): Candle[] {
  cache.set(key, { at: Date.now(), candles });
  if (candles.length) rememberLive(key, candles);
  return candles;
}

async function fetchJson(url: string, headers?: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

const OANDA_GRAN: Record<Timeframe, string> = {
  "1m": "M1",
  "5m": "M5",
  "15m": "M15",
  "1H": "H1",
  "4H": "H4",
};

const OANDA_INST: Record<Pair, string> = {
  "EUR/USD": "EUR_USD",
  "GBP/USD": "GBP_USD",
};

export function oandaConfigured(): boolean {
  return Boolean(process.env.OANDA_API_KEY && process.env.OANDA_ACCOUNT_ID);
}

export function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

async function fetchOanda(pair: Pair, tf: Timeframe): Promise<Candle[]> {
  const key = `oanda-${pair}-${tf}`;
  const hit = cached(key);
  if (hit) return hit;
  try {
    return await fetchOandaLive(pair, tf);
  } catch (firstErr) {
    await sleep(RETRY_DELAY_MS);
    try {
      return await fetchOandaLive(pair, tf);
    } catch (retryErr) {
      const stale = staleLive(key, `OANDA ${pair} ${tf}`, retryErr ?? firstErr);
      if (stale) return stale;
      throw retryErr;
    }
  }
}

async function fetchOandaLive(pair: Pair, tf: Timeframe): Promise<Candle[]> {
  const key = `oanda-${pair}-${tf}`;
  const host =
    process.env.OANDA_ENV === "live" ? "api-fxtrade.oanda.com" : "api-fxpractice.oanda.com";
  const count = tf === "1m" ? 2000 : tf === "5m" ? 1500 : 800;
  const url = `https://${host}/v3/instruments/${OANDA_INST[pair]}/candles?granularity=${OANDA_GRAN[tf]}&price=M&count=${count}`;
  const data = (await fetchJson(url, {
    Authorization: `Bearer ${process.env.OANDA_API_KEY}`,
    "Accept-Datetime-Format": "UNIX",
  })) as {
    candles: Array<{ time: string; volume: number; mid: { o: string; h: string; l: string; c: string }; complete: boolean }>;
  };
  const candles = data.candles
    .filter((c) => c.complete)
    .map((c) => ({
      time: Math.floor(Number(c.time)),
      open: Number(c.mid.o),
      high: Number(c.mid.h),
      low: Number(c.mid.l),
      close: Number(c.mid.c),
      volume: c.volume,
    }));
  return put(key, candles);
}

// ---------------------------------------------------------------------------------------------
// Real OANDA history for the historical backscan (test alert). Sequential requests, complete
// candles only, deduplicated and sorted ascending. Never touches replay/demo data.
// ---------------------------------------------------------------------------------------------

const OANDA_MAX_COUNT = 5000;
/** Higher-timeframe candles fetched once; 1m is paged backwards separately. */
export const HISTORY_HTF_BARS: Record<Exclude<Timeframe, "1m">, number> = {
  "5m": 5000,
  "15m": 2500,
  "1H": 1500,
  "4H": 800,
};
const HISTORY_PAUSE_MS = 120;

function oandaHost(): string {
  return process.env.OANDA_ENV === "live" ? "api-fxtrade.oanda.com" : "api-fxpractice.oanda.com";
}

/** One OANDA /candles page: up to `count` (<= 5000) complete candles ending at `toSec` (or now). */
export async function fetchOandaHistoryPage(
  pair: Pair,
  tf: Timeframe,
  count: number,
  toSec?: number,
): Promise<Candle[]> {
  const n = Math.min(OANDA_MAX_COUNT, Math.max(1, Math.floor(count)));
  const url =
    `https://${oandaHost()}/v3/instruments/${OANDA_INST[pair]}/candles?granularity=${OANDA_GRAN[tf]}&price=M&count=${n}` +
    (toSec ? `&to=${Math.floor(toSec)}` : "");
  const headers = { Authorization: `Bearer ${process.env.OANDA_API_KEY}`, "Accept-Datetime-Format": "UNIX" };
  let data: unknown;
  try {
    data = await fetchJson(url, headers);
  } catch {
    await sleep(RETRY_DELAY_MS);
    data = await fetchJson(url, headers);
  }
  const rows = (data as {
    candles?: Array<{ time: string; volume: number; mid?: { o: string; h: string; l: string; c: string }; complete: boolean }>;
  }).candles;
  return mergeCandles(
    [],
    (rows ?? [])
      .filter((c) => c.complete && c.mid)
      .map((c) => ({
        time: Math.floor(Number(c.time)),
        open: Number(c.mid!.o),
        high: Number(c.mid!.h),
        low: Number(c.mid!.l),
        close: Number(c.mid!.c),
        volume: c.volume,
      })),
  );
}

/** Merge candle lists: dedupe by time (later wins), drop non-finite rows, sort ascending. */
export function mergeCandles(a: Candle[], b: Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of [...a, ...b]) {
    if (![c.time, c.open, c.high, c.low, c.close].every(Number.isFinite)) continue;
    byTime.set(c.time, c);
  }
  return [...byTime.values()].sort((x, y) => x.time - y.time);
}

/**
 * Real OANDA books (LIVE, no replay) for EUR/USD & GBP/USD.
 * Throws if OANDA cannot be reached.
 */
export async function loadOandaHistoryBooks(
  pairs: Pair[],
  target1mBars = OANDA_MAX_COUNT,
): Promise<PairCandles[]> {
  if (!oandaConfigured()) throw new Error("OANDA is not configured");
  const books: PairCandles[] = [];
  for (const pair of pairs) {
    const candles = {} as Record<Timeframe, Candle[]>;
    candles["1m"] = await fetchOandaHistoryPage(pair, "1m", Math.min(target1mBars, OANDA_MAX_COUNT));
    await sleep(HISTORY_PAUSE_MS);
    for (const tf of TIMEFRAMES) {
      if (tf === "1m") continue;
      candles[tf] = await fetchOandaHistoryPage(pair, tf, HISTORY_HTF_BARS[tf]);
      await sleep(HISTORY_PAUSE_MS);
    }
    books.push({ pair, source: "LIVE", sourceLabel: "OANDA history", marketOpen: false, candles });
  }
  return books;
}

/**
 * Load a historical window ending at `toSec` (unix sec) for the given pairs.
 * Used by the read-only /api/backscan endpoint to walk backwards through real OANDA history.
 */
export async function loadOandaHistoryWindow(
  pairs: Pair[],
  toSec: number,
  m1Bars = 4320,
): Promise<PairCandles[]> {
  if (!oandaConfigured()) throw new Error("OANDA is not configured");
  const books: PairCandles[] = [];
  const htfCounts: Record<Exclude<Timeframe, "1m">, number> = {
    "5m": 1500,
    "15m": 800,
    "1H": 800,
    "4H": 800,
  };
  for (const pair of pairs) {
    const candles = {} as Record<Timeframe, Candle[]>;
    candles["1m"] = await fetchOandaHistoryPage(pair, "1m", Math.min(m1Bars, OANDA_MAX_COUNT), toSec);
    await sleep(HISTORY_PAUSE_MS);
    for (const tf of TIMEFRAMES) {
      if (tf === "1m") continue;
      candles[tf] = await fetchOandaHistoryPage(pair, tf, htfCounts[tf], toSec);
      await sleep(HISTORY_PAUSE_MS);
    }
    books.push({ pair, source: "LIVE", sourceLabel: "OANDA history", marketOpen: false, candles });
  }
  return books;
}

/** Page another `bars` 1m candles backwards (older) into every book. Returns bars added to the first book. */
export async function extendOandaHistory1m(books: PairCandles[], bars = OANDA_MAX_COUNT): Promise<number> {
  let added = 0;
  for (const book of books) {
    const current = book.candles["1m"];
    if (!current.length) continue;
    const oldest = current[0].time;
    const older = await fetchOandaHistoryPage(book.pair, "1m", bars, oldest - 1);
    const merged = mergeCandles(older, current);
    if (added === 0) added = merged.length - current.length;
    book.candles["1m"] = merged;
    await sleep(HISTORY_PAUSE_MS);
  }
  return added;
}

function demoLabel(): string {
  return "Replay / Demo Data — add OANDA key for live EUR/USD & GBP/USD";
}

export async function loadBooks(nowSec: number): Promise<PairCandles[]> {
  const books: PairCandles[] = [];
  const replay = buildReplayBooks(nowSec);
  const fxOpen = !isFxWeekend(nowSec);

  for (const pair of PAIRS) {
    if (oandaConfigured()) {
      try {
        const candles = {} as Record<Timeframe, Candle[]>;
        for (const tf of TIMEFRAMES) candles[tf] = await fetchOanda(pair, tf);
        books.push({
          pair,
          source: "LIVE",
          sourceLabel: "LIVE OANDA",
          marketOpen: fxOpen,
          candles,
        });
        continue;
      } catch (err) {
        console.warn(`OANDA ${pair} failed, using replay`, err);
      }
    }
    books.push({
      pair,
      source: "DEMO",
      sourceLabel: demoLabel(),
      marketOpen: fxOpen,
      candles: replay[pair].byTf,
    });
  }

  return books;
}
