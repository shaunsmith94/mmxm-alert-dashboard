/**
 * Idea 1 — session-open CISD + 0.618 OTE, full DOL target. ALERTS ONLY (never auto-traded).
 *
 * Port of the no-hindsight backtest (/workspace/idea1-session-open/backtest_idea1.py),
 * variant "8p min SL / Lon+NY / OTE entry / full DOL":
 *  - CISD confirmation close inside 07:30–10:30 or 13:30–15:30 UTC (London / NY opens), on 5m or 15m.
 *  - Fresh sweep (none of the previous 6 bars beyond the level) of a closed pool: Asia H/L
 *    (22:00–06:00 UTC), PDH/PDL, London H/L (06:00–13:30 UTC) during NY, or a confirmed 15m swing
 *    (2 left, 2 right, confirmed before the sweep bar). Sweep within 8 bars (5m) / 6 bars (15m).
 *  - Video-4 CISD: close beyond the OPEN of the last contiguous series of opposite candles that
 *    delivered price into the sweep; first such close after the sweep.
 *  - Entry: limit at the 0.618 retracement of the displacement leg (sweep .. CISD candle).
 *  - SL: beyond the sweep extreme, at least 8 pips.
 *  - TP: nearest opposing session pool (Asia, overnight 17:00–06:00, PDH/PDL, London in NY) beyond
 *    entry; only if it is at least 2.5R away.
 *  - Limit valid until the window ends (10:30 / 15:30 UTC); cancelled if SL or TP trades first.
 *  - Fill/exit on 1m BID bars with a 0.5 pip spread, SL checked before TP on the same bar.
 */
import type { Candle } from "./types";

export const IDEA1_MIN_STOP = 0.0008;
export const IDEA1_SPREAD = 0.00005;
export const IDEA1_MIN_RR = 2.5;
export const IDEA1_MAX_PER_DAY = 2;

export type Idea1Direction = "buy" | "sell";

export interface Idea1Candidate {
  id: string;
  tf: "5m" | "15m";
  win: "lon" | "ny";
  /** UTC date of the CISD confirmation close. */
  day: string;
  direction: Idea1Direction;
  confirmT: number;
  winEndT: number;
  curClose: number;
  sweepExtreme: number;
  sweptPool: string;
  entry: number;
  stop: number;
  stopDist: number;
  dol: number;
  rr: number;
}

export interface DailyPools {
  pdh: number | null;
  pdl: number | null;
  asia_h: number | null;
  asia_l: number | null;
  on_h: number | null;
  on_l: number | null;
  lon_h: number | null;
  lon_l: number | null;
}

const DAY = 86400;

function utcDayStart(t: number): number {
  return Math.floor(t / DAY) * DAY;
}
function utcDate(t: number): string {
  return new Date(t * 1000).toISOString().slice(0, 10);
}

/** Bar duration in seconds; 1m bars carry no duration, so infer from spacing is avoided by tagging. */
function barSec(c: Candle): number {
  return (c as Candle & { dur?: number }).dur ?? 60;
}

/**
 * Pool bars for the live scanner: 1m bars where available (exact backtest pools), with 5m bars
 * (tagged as 300s) for the older stretch the 1m history does not reach (e.g. Friday before a Monday).
 */
export function mergePoolBars(m1: readonly Candle[], m5: readonly Candle[]): Candle[] {
  if (!m1.length) return m5.map((c) => ({ ...c, dur: 300 }) as Candle);
  const first = m1[0].time;
  const older = m5.filter((c) => c.time + 300 <= first).map((c) => ({ ...c, dur: 300 }) as Candle);
  return [...older, ...m1];
}

/** Session pools per UTC day, identical to precompute_daily_pools in the backtest. */
export function dailyPools(bars: readonly Candle[]): Map<string, DailyPools> {
  const byDay = new Map<string, Candle[]>();
  for (const c of bars) {
    const d = utcDate(c.time);
    const arr = byDay.get(d);
    if (arr) arr.push(c);
    else byDay.set(d, [c]);
  }
  const days = [...byDay.keys()].sort();
  const dailyHl = new Map<string, [number, number]>();
  for (const d of days) {
    const b = byDay.get(d)!;
    const covered = b.reduce((s, x) => s + barSec(x), 0);
    if (covered >= 3600) dailyHl.set(d, [Math.max(...b.map((x) => x.high)), Math.min(...b.map((x) => x.low))]);
  }
  const valid = [...dailyHl.keys()].sort();
  const prevDay = new Map<string, [number, number]>();
  for (let i = 1; i < valid.length; i++) prevDay.set(valid[i], dailyHl.get(valid[i - 1])!);

  const out = new Map<string, DailyPools>();
  for (const d of days) {
    const d0 = Math.floor(Date.parse(d + "T00:00:00Z") / 1000);
    const prev = utcDate(d0 - DAY);
    const today = byDay.get(d) ?? [];
    const combined = [...(byDay.get(prev) ?? []), ...today];
    const rng = (src: Candle[], a: number, b: number) => src.filter((c) => c.time >= a && c.time < b);
    const hi = (xs: Candle[]) => (xs.length ? Math.max(...xs.map((c) => c.high)) : null);
    const lo = (xs: Candle[]) => (xs.length ? Math.min(...xs.map((c) => c.low)) : null);
    const asiaS = d0 - 2 * 3600;
    const onS = d0 - 7 * 3600;
    const asiaE = d0 + 6 * 3600;
    const lonS = d0 + 6 * 3600;
    const lonE = d0 + 13 * 3600 + 1800;
    const pd = prevDay.get(d);
    out.set(d, {
      pdh: pd ? pd[0] : null,
      pdl: pd ? pd[1] : null,
      asia_h: hi(rng(combined, asiaS, asiaE)),
      asia_l: lo(rng(combined, asiaS, asiaE)),
      on_h: hi(rng(combined, onS, asiaE)),
      on_l: lo(rng(combined, onS, asiaE)),
      lon_h: hi(rng(today, lonS, lonE)),
      lon_l: lo(rng(today, lonS, lonE)),
    });
  }
  return out;
}

interface Swing15 {
  kind: "high" | "low";
  price: number;
  barT: number;
  confirmT: number;
}

export function swings15m(c15: readonly Candle[]): Swing15[] {
  const out: Swing15[] = [];
  for (let i = 2; i < c15.length - 2; i++) {
    const h = c15[i].high;
    const l = c15[i].low;
    const confirmT = c15[i + 2].time + 900;
    if (h > c15[i - 2].high && h > c15[i - 1].high && h >= c15[i + 1].high && h >= c15[i + 2].high) {
      out.push({ kind: "high", price: h, barT: c15[i].time, confirmT });
    }
    if (l < c15[i - 2].low && l < c15[i - 1].low && l <= c15[i + 1].low && l <= c15[i + 2].low) {
      out.push({ kind: "low", price: l, barT: c15[i].time, confirmT });
    }
  }
  return out;
}

type Pool = [string, number, string | number];

interface Raw {
  id: string;
  tf: "5m" | "15m";
  win: "lon" | "ny";
  day: string;
  direction: Idea1Direction;
  confirmT: number;
  winEndT: number;
  curClose: number;
  sweepExtreme: number;
  sweptPool: string;
  ote: number | null;
  opp: number[];
}

/** Raw OTE candidates (before stop/target filters), identical to find_cisd_candidates. */
export function findIdea1Raw(candles: readonly Candle[], tfSec: 300 | 900, pools: Map<string, DailyPools>, swings: readonly Swing15[]): Raw[] {
  const maxSweepBars = tfSec === 300 ? 8 : 6;
  const out: Raw[] = [];
  const used = new Set<string>();
  let swPtr = 0;
  let recent: Swing15[] = [];
  const n = candles.length;
  for (let ci = 25; ci < n; ci++) {
    const closeT = candles[ci].time + tfSec;
    const mins = Math.floor((closeT % DAY) / 60);
    let win: "lon" | "ny";
    let winEndT: number;
    const d0 = utcDayStart(closeT);
    if (450 < mins && mins <= 630) {
      win = "lon";
      winEndT = d0 + 10 * 3600 + 1800;
    } else if (810 <= mins && mins <= 930) {
      win = "ny";
      winEndT = d0 + 15 * 3600 + 1800;
    } else continue;

    while (swPtr < swings.length && swings[swPtr].confirmT <= closeT) recent.push(swings[swPtr++]);
    if (recent.length > 80) {
      const cutoff = closeT - 48 * 3600;
      recent = recent.filter((s) => s.barT >= cutoff);
    }
    const dstr = utcDate(closeT);
    const dp = pools.get(dstr);
    if (!dp) continue;

    const highs: Pool[] = [];
    const lows: Pool[] = [];
    if (dp.asia_h !== null) highs.push(["asia_h", dp.asia_h, dstr]);
    if (dp.asia_l !== null) lows.push(["asia_l", dp.asia_l, dstr]);
    if (dp.pdh !== null) highs.push(["pdh", dp.pdh, dstr]);
    if (dp.pdl !== null) lows.push(["pdl", dp.pdl, dstr]);
    if (win === "ny") {
      if (dp.lon_h !== null) highs.push(["lon_h", dp.lon_h, dstr]);
      if (dp.lon_l !== null) lows.push(["lon_l", dp.lon_l, dstr]);
    }
    for (const s of recent.slice(-20)) {
      if (s.kind === "high") highs.push(["sw15_" + s.barT, s.price, s.confirmT]);
      else lows.push(["sw15_" + s.barT, s.price, s.confirmT]);
    }

    for (const direction of ["sell", "buy"] as const) {
      const check = direction === "sell" ? highs : lows;
      for (let si = ci - 1; si >= ci - maxSweepBars && si >= 0; si--) {
        const sbar = candles[si];
        let swept: [string, number] | null = null;
        for (const [pname, pprice, pmeta] of check) {
          if (typeof pmeta === "number" && pmeta > sbar.time) continue;
          if (direction === "sell") {
            if (sbar.high > pprice) {
              let fresh = true;
              for (let k = Math.max(0, si - 6); k < si; k++) if (candles[k].high > pprice) fresh = false;
              if (!fresh) continue;
              swept = [pname, pprice];
              break;
            }
          } else if (sbar.low < pprice) {
            let fresh = true;
            for (let k = Math.max(0, si - 6); k < si; k++) if (candles[k].low < pprice) fresh = false;
            if (!fresh) continue;
            swept = [pname, pprice];
            break;
          }
        }
        if (!swept) continue;

        const bull = (k: number) => candles[k].close > candles[k].open;
        const bear = (k: number) => candles[k].close < candles[k].open;
        let cisd: number;
        if (direction === "sell") {
          let end = bull(si) ? si : si - 1;
          while (end >= Math.max(0, si - 10) && !(end >= 0 && bull(end))) end--;
          if (end < Math.max(0, si - 10) || end < 0) continue;
          let start = end;
          while (start - 1 >= 0 && bull(start - 1)) start--;
          cisd = candles[start].open;
          if (!(candles[ci].close < cisd)) continue;
          let earlier = false;
          for (let k = si + 1; k < ci; k++) if (candles[k].close < cisd) earlier = true;
          if (earlier) continue;
        } else {
          let end = bear(si) ? si : si - 1;
          while (end >= Math.max(0, si - 10) && !(end >= 0 && bear(end))) end--;
          if (end < Math.max(0, si - 10) || end < 0) continue;
          let start = end;
          while (start - 1 >= 0 && bear(start - 1)) start--;
          cisd = candles[start].open;
          if (!(candles[ci].close > cisd)) continue;
          let earlier = false;
          for (let k = si + 1; k < ci; k++) if (candles[k].close > cisd) earlier = true;
          if (earlier) continue;
        }

        const ukey = tfSec + "|" + direction + "|" + si;
        if (used.has(ukey)) continue;
        used.add(ukey);

        let legHigh = -Infinity;
        let legLow = Infinity;
        for (let k = si; k <= ci; k++) {
          legHigh = Math.max(legHigh, candles[k].high);
          legLow = Math.min(legLow, candles[k].low);
        }
        if (legHigh <= legLow) continue;
        const sweepExtreme = direction === "sell" ? legHigh : legLow;
        const curClose = candles[ci].close;
        let ote: number | null;
        if (direction === "buy") {
          ote = legHigh - 0.618 * (legHigh - legLow);
          if (ote > curClose) ote = null;
        } else {
          ote = legLow + 0.618 * (legHigh - legLow);
          if (ote < curClose) ote = null;
        }
        const opp: number[] = [];
        const names = direction === "buy" ? ["asia_h", "on_h", "pdh"] : ["asia_l", "on_l", "pdl"];
        if (win === "ny") names.push(direction === "buy" ? "lon_h" : "lon_l");
        for (const nm of names) {
          const v = dp[nm as keyof DailyPools];
          if (v !== null) opp.push(v);
        }
        out.push({
          id: "idea1|" + (tfSec === 300 ? "5m" : "15m") + "|" + direction + "|" + candles[si].time + "|" + closeT,
          tf: tfSec === 300 ? "5m" : "15m",
          win,
          day: dstr,
          direction,
          confirmT: closeT,
          winEndT,
          curClose,
          sweepExtreme,
          sweptPool: swept[0],
          ote,
          opp: [...new Set(opp)].sort((a, b) => a - b),
        });
        break;
      }
    }
  }
  return out;
}

/** Apply the OTE entry, 8 pip minimum stop and DOL >= 2.5R filters. */
export function idea1Candidates(c5: readonly Candle[], c15: readonly Candle[], poolBars: readonly Candle[]): Idea1Candidate[] {
  const pools = dailyPools(poolBars);
  const swings = swings15m(c15);
  const raw = [...findIdea1Raw(c5, 300, pools, swings), ...findIdea1Raw(c15, 900, pools, swings)];
  const out: Idea1Candidate[] = [];
  for (const c of raw) {
    if (c.ote === null) continue;
    const entry = c.ote;
    const dir = c.direction;
    const rawDist = dir === "buy" ? entry - c.sweepExtreme : c.sweepExtreme - entry;
    if (rawDist <= 0) continue;
    const stopDist = Math.max(rawDist, IDEA1_MIN_STOP);
    const stop = dir === "buy" ? entry - stopDist : entry + stopDist;
    let dol: number;
    let rr: number;
    if (dir === "buy") {
      const above = c.opp.filter((p) => p > entry);
      if (!above.length) continue;
      dol = Math.min(...above);
      rr = (dol - entry) / stopDist;
    } else {
      const below = c.opp.filter((p) => p < entry);
      if (!below.length) continue;
      dol = Math.max(...below);
      rr = (entry - dol) / stopDist;
    }
    if (rr < IDEA1_MIN_RR) continue;
    const { ote: _o, opp: _p, ...rest } = c;
    out.push({ ...rest, entry, stop, stopDist, dol, rr });
  }
  out.sort((a, b) => a.confirmT - b.confirmT || (a.tf === "15m" ? 0 : 1) - (b.tf === "15m" ? 0 : 1));
  return out;
}

export type Idea1Status = "pending" | "open" | "win" | "loss" | "expired";

export interface Idea1Progress {
  status: Idea1Status;
  fillT: number | null;
  exitT: number | null;
  r: number | null;
}

/**
 * Simulate one candidate on 1m bars up to nowSec (bars must be closed).
 * Mirrors simulate_variant: fill window ends at winEndT; unfilled if SL/TP trade first.
 */
export function simulateIdea1(c: Idea1Candidate, m1: readonly Candle[], nowSec: number, spread = IDEA1_SPREAD): Idea1Progress {
  const buy = c.direction === "buy";
  let fillIdx = -1;
  let fillT: number | null = null;
  let i = 0;
  while (i < m1.length && m1[i].time < c.confirmT) i++;
  for (; i < m1.length; i++) {
    const bar = m1[i];
    if (bar.time + 60 > nowSec) break;
    if (bar.time >= c.winEndT) return { status: "expired", fillT: null, exitT: c.winEndT, r: null };
    if (buy) {
      if (bar.low <= c.stop) return { status: "expired", fillT: null, exitT: bar.time + 60, r: null };
      if (bar.high >= c.dol) return { status: "expired", fillT: null, exitT: bar.time + 60, r: null };
      if (bar.low + spread <= c.entry) {
        fillIdx = i;
        fillT = bar.time;
        break;
      }
    } else {
      if (bar.high + spread >= c.stop) return { status: "expired", fillT: null, exitT: bar.time + 60, r: null };
      if (bar.low + spread <= c.dol) return { status: "expired", fillT: null, exitT: bar.time + 60, r: null };
      if (bar.high >= c.entry) {
        fillIdx = i;
        fillT = bar.time;
        break;
      }
    }
  }
  if (fillIdx < 0) {
    if (nowSec >= c.winEndT) return { status: "expired", fillT: null, exitT: c.winEndT, r: null };
    return { status: "pending", fillT: null, exitT: null, r: null };
  }
  for (let k = fillIdx; k < m1.length; k++) {
    const bar = m1[k];
    if (bar.time + 60 > nowSec) break;
    if (buy) {
      if (bar.low <= c.stop) return { status: "loss", fillT, exitT: bar.time + 60, r: -1 };
      if (bar.high >= c.dol) return { status: "win", fillT, exitT: bar.time + 60, r: c.rr };
    } else {
      if (bar.high + spread >= c.stop) return { status: "loss", fillT, exitT: bar.time + 60, r: -1 };
      if (bar.low + spread <= c.dol) return { status: "win", fillT, exitT: bar.time + 60, r: c.rr };
    }
  }
  return { status: "open", fillT, exitT: null, r: null };
}

/** CET/CEST calendar day (FTMO day boundary, midnight Prague). */
export function cetDay(sec: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(sec * 1000),
  );
}

export interface ClosedLoss {
  exitT: number;
}

/** True when at least one losing trade closed earlier on the same CET day as `atSec`. */
export function dailyStopActive(losses: readonly ClosedLoss[], atSec: number): boolean {
  const d = cetDay(atSec);
  return losses.some((l) => l.exitT <= atSec && cetDay(l.exitT) === d);
}
