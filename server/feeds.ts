import { aggregate, TF_MINUTES } from "../src/mmxm/candles";
import { buildReplayBooks } from "../src/mmxm/replay";
import { isFxWeekend } from "../src/mmxm/sessions";
import type { Candle, Pair, Timeframe } from "../src/mmxm/types";
import { TIMEFRAMES } from "../src/mmxm/types";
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
  // Successful live provider responses are also kept as last-known-good.
  if (candles.length) rememberLive(key, candles);
  return candles;
}

async function fetchJson(url: string, headers?: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

function krakenInterval(tf: Timeframe): number {
  return TF_MINUTES[tf];
}

async function fetchKraken(tf: Timeframe): Promise<Candle[]> {
  const key = `kraken-${tf}`;
  const hit = cached(key);
  if (hit) return hit;
  const data = (await fetchJson(
    `https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=${krakenInterval(tf)}`,
  )) as { error: string[]; result: Record<string, unknown> };
  if (data.error?.length) throw new Error(data.error.join(", "));
  const pairKey = Object.keys(data.result).find((k) => k !== "last");
  if (!pairKey) throw new Error("Kraken pair missing");
  const rows = data.result[pairKey] as Array<[number, string, string, string, string, string, string, number]>;
  const candles = rows.map((r) => ({
    time: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[6]),
  }));
  return put(key, candles);
}

async function fetchCoinbase(tf: Timeframe): Promise<Candle[]> {
  const key = `coinbase-${tf}`;
  const hit = cached(key);
  if (hit) return hit;
  const gran = tf === "4H" ? 3600 : TF_MINUTES[tf] * 60;
  const data = (await fetchJson(
    `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=${gran}`,
  )) as Array<[number, number, number, number, number, number]>;
  let candles = data
    .map((r) => ({
      time: r[0],
      low: r[1],
      high: r[2],
      open: r[3],
      close: r[4],
      volume: r[5],
    }))
    .sort((a, b) => a.time - b.time);
  if (tf === "4H") candles = aggregate(candles, 240);
  return put(key, candles);
}

async function fetchBtcProviders(tf: Timeframe): Promise<Candle[]> {
  try {
    return await fetchKraken(tf);
  } catch {
    return await fetchCoinbase(tf);
  }
}

async function fetchBtcTf(tf: Timeframe): Promise<Candle[]> {
  const key = `btc-${tf}`;
  try {
    const candles = await fetchBtcProviders(tf);
    if (candles.length) rememberLive(key, candles);
    return candles;
  } catch (firstErr) {
    await sleep(RETRY_DELAY_MS);
    try {
      const candles = await fetchBtcProviders(tf);
      if (candles.length) rememberLive(key, candles);
      return candles;
    } catch (retryErr) {
      const stale = staleLive(key, `BTC ${tf} live feeds (Kraken + Coinbase)`, retryErr ?? firstErr);
      if (stale) return stale;
      throw retryErr;
    }
  }
}

const OANDA_GRAN: Record<Timeframe, string> = {
  "1m": "M1",
  "5m": "M5",
  "15m": "M15",
  "1H": "H1",
  "4H": "H4",
};

const OANDA_INST: Record<Exclude<Pair, "BTC/USD">, string> = {
  "EUR/USD": "EUR_USD",
  "GBP/USD": "GBP_USD",
  "XAU/USD": "XAU_USD",
};

export function oandaConfigured(): boolean {
  return Boolean(process.env.OANDA_API_KEY && process.env.OANDA_ACCOUNT_ID);
}

export function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

async function fetchOanda(pair: Exclude<Pair, "BTC/USD">, tf: Timeframe): Promise<Candle[]> {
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

async function fetchOandaLive(pair: Exclude<Pair, "BTC/USD">, tf: Timeframe): Promise<Candle[]> {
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

function demoLabel(): string {
  return "Replay / Demo Data — add OANDA key for live FX & Gold";
}

export async function loadBooks(nowSec: number): Promise<PairCandles[]> {
  const books: PairCandles[] = [];
  const replay = buildReplayBooks(nowSec);
  const fxOpen = !isFxWeekend(nowSec);

  for (const pair of ["EUR/USD", "GBP/USD", "XAU/USD"] as const) {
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

  try {
    const candles = {} as Record<Timeframe, Candle[]>;
    for (const tf of TIMEFRAMES) candles[tf] = await fetchBtcTf(tf);
    books.push({
      pair: "BTC/USD",
      source: "LIVE",
      sourceLabel: "LIVE public crypto",
      marketOpen: true,
      candles,
    });
  } catch (err) {
    console.warn("BTC live feed failed", err);
    const fallback = replay["EUR/USD"].candles1m.map((c) => ({
      ...c,
      open: c.open * 62000,
      high: c.high * 62000,
      low: c.low * 62000,
      close: c.close * 62000,
    }));
    const byTf = {} as Record<Timeframe, Candle[]>;
    for (const tf of TIMEFRAMES) byTf[tf] = aggregate(fallback, TF_MINUTES[tf]);
    books.push({
      pair: "BTC/USD",
      source: "DEMO",
      sourceLabel: "BTC fallback replay — live API unavailable",
      marketOpen: true,
      candles: byTf,
    });
  }

  return books;
}
