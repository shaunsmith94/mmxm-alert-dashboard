import { formatPrice, sanitizeCandles } from "./candles";
import type {
  AlertSnapshot,
  Candle,
  CisdEvent,
  CisdMode,
  Direction,
  FairValueGap,
  Pair,
  SnapshotLevel,
  SnapshotMarker,
  SnapshotReason,
  SnapshotZone,
  Swing,
  TimeframeState,
  TradePlan,
  TradeTrigger,
} from "./types";

export const SNAPSHOT_MAX_BARS = 120;
export const SNAPSHOT_MIN_BARS = 60;
export const SNAPSHOT_LEAD_BARS = 20;

const LONDON = "Europe/London";

/** "Sat 19 Dec 14:32" in London time. */
export function londonStamp(unixSec: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: LONDON,
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(new Date(unixSec * 1000))
    .replace(",", "");
}

/** "14:32" in London time. */
export function londonClock(unixSec: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: LONDON,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(unixSec * 1000));
}

export function cisdModeName(mode: CisdMode): string {
  if (mode === "early_smt") return "Early SMT CISD (Vid 10)";
  if (mode === "structural") return "Structural CISD (Vid 4)";
  return "Standard CISD";
}

/** Convert the engine's candle indexes into exact times/prices for the trigger candles. */
export function buildTrigger(args: {
  direction: Direction;
  cisd: CisdEvent;
  gap: { top: number; bottom: number; startIndex: number; endIndex: number; inverted: boolean; invertedTime: number | null };
  m1Candles: Candle[];
  m1: TimeframeState;
  h1: TimeframeState;
  h1Candles: Candle[];
  dealingPrice: number;
  protectedSwing: number;
  m15Note: string | null;
}): TradeTrigger | null {
  const { direction, cisd, gap, m1Candles: c, m1, h1, h1Candles } = args;
  const sweepC = c[cisd.sweepIndex];
  const confirmC = c[cisd.confirmIndex];
  const g1 = c[gap.startIndex];
  const g2 = c[gap.startIndex + 1];
  const g3 = c[gap.endIndex];
  if (!sweepC || !confirmC || !g1 || !g2 || !g3) return null;
  const kind: "high" | "low" = direction === "buy" ? "low" : "high";
  const swing: Swing | undefined = m1.swings.find(
    (s) => s.kind === kind && s.index < cisd.sweepIndex && Math.abs(s.price - cisd.protectedSwing) < 1e-12,
  );
  const s0 = c[cisd.seriesStart];
  const s1 = c[cisd.seriesEnd];
  let deliverySeries: TradeTrigger["deliverySeries"] = null;
  if (s0 && s1 && cisd.seriesEnd >= cisd.seriesStart && cisd.seriesEnd < cisd.sweepIndex + 1) {
    const slice = c.slice(cisd.seriesStart, cisd.seriesEnd + 1);
    deliverySeries = {
      startTime: s0.time,
      endTime: s1.time,
      high: Math.max(...slice.map((x) => x.high)),
      low: Math.min(...slice.map((x) => x.low)),
      level: cisd.level,
    };
  }
  const h1c = h1.cisd;
  const h1Sweep = h1c ? h1Candles[h1c.sweepIndex] : undefined;
  return {
    timeframe: "1m",
    sweep: {
      time: sweepC.time,
      price: direction === "buy" ? sweepC.low : sweepC.high,
      level: cisd.protectedSwing,
      kind,
      erl: swing ? swing.range === "ERL" : null,
    },
    deliverySeries,
    cisd: { time: confirmC.time, close: confirmC.close, level: cisd.level, mode: cisd.mode },
    protectedSwing: args.protectedSwing,
    fvg: {
      startTime: g1.time,
      middleTime: g2.time,
      endTime: g3.time,
      top: gap.top,
      bottom: gap.bottom,
      inverted: gap.inverted,
      invertedTime: gap.invertedTime,
    },
    htf: {
      bias: direction,
      h1SweepTime: h1Sweep?.time ?? null,
      h1SweepPrice: h1Sweep ? (h1c!.direction === "buy" ? h1Sweep.low : h1Sweep.high) : null,
      h1CisdTime: h1c?.confirmTime ?? null,
      h1CisdLevel: h1c?.level ?? null,
      eqHigh: h1.equilibrium?.high ?? null,
      eqLow: h1.equilibrium?.low ?? null,
      eq: h1.equilibrium?.eq ?? null,
      zone: h1.equilibrium?.zone ?? null,
      dealingPrice: args.dealingPrice,
      m15Note: args.m15Note,
    },
  };
}

const GRADE_TEXT: Record<string, string> = {
  A: "Grade A — full MMXM model, no extra confluence",
  "A+": "Grade A+ — model plus an iFVG or a matching SMT divergence",
  "A++": "Grade A++ — iFVG plus SMT divergence or 4+ timeframes aligned",
};

/** Human-readable "why" list. Works from the plan alone so older alerts (no snapshot) can still show it. */
export function buildReasons(plan: TradePlan): SnapshotReason[] {
  const pair = plan.pair;
  const f = (v: number) => formatPrice(pair, v);
  const side = plan.direction === "buy" ? "BUY" : "SELL";
  const t = plan.trigger;
  const reasons: SnapshotReason[] = [];
  reasons.push({
    title: `Direction & grade`,
    detail: `${side} · ${GRADE_TEXT[plan.grade] ?? "Grade " + plan.grade}`,
  });
  reasons.push({
    title: "Session",
    detail: t
      ? `${plan.session} — trigger candle ${londonStamp(t.cisd.time)} London`
      : `${plan.session} — trigger ${londonStamp(plan.triggerTime)} London`,
  });
  if (t) {
    const h = t.htf;
    const bias = plan.direction === "buy" ? "bullish" : "bearish";
    const swept = plan.direction === "buy" ? "sell-side liquidity (low)" : "buy-side liquidity (high)";
    const parts = [`1H bias is ${bias}: draw on liquidity is ${f(plan.dol)}.`];
    if (h.h1SweepTime && h.h1SweepPrice !== null && h.h1CisdTime && h.h1CisdLevel !== null) {
      parts.push(
        `1H swept ${swept} at ${f(h.h1SweepPrice)} (${londonStamp(h.h1SweepTime)}), then CISD closed ${plan.direction === "buy" ? "above" : "below"} ${f(h.h1CisdLevel)} (${londonStamp(h.h1CisdTime)}).`,
      );
    }
    if (h.eq !== null && h.eqHigh !== null && h.eqLow !== null && h.zone) {
      parts.push(
        `Dealing range ${f(h.eqLow)}–${f(h.eqHigh)}, 50% EQ ${f(h.eq)}; price ${f(h.dealingPrice)} is in ${h.zone} (${plan.direction === "buy" ? "buys" : "sells"} only from ${plan.direction === "buy" ? "discount" : "premium"}).`,
      );
    }
    if (h.m15Note) parts.push(h.m15Note + ".");
    reasons.push({ title: "HTF context & draw on liquidity", detail: parts.join(" ") });
    reasons.push({
      title: "1m liquidity sweep",
      detail:
        `${londonStamp(t.sweep.time)}: wick ${plan.direction === "buy" ? "low" : "high"} ${f(t.sweep.price)} raided ${t.sweep.kind === "low" ? "sell-side" : "buy-side"} liquidity at ${f(t.sweep.level)}${t.sweep.erl === null ? "" : t.sweep.erl ? " (external range liquidity)" : " (internal range liquidity)"}.`,
    });
    const ser = t.deliverySeries;
    reasons.push({
      title: `CISD confirmation — ${cisdModeName(t.cisd.mode)}`,
      detail:
        `${londonStamp(t.cisd.time)}: a 1m candle body closed ${plan.direction === "buy" ? "above" : "below"} ${f(t.cisd.level)}` +
        (ser
          ? ` — the ${plan.direction === "buy" ? "down" : "up"}-closed delivery series ${londonClock(ser.startTime)}–${londonClock(ser.endTime)} before the sweep`
          : "") +
        `, confirming the shift in delivery (close ${f(t.cisd.close)}).`,
    });
    reasons.push({
      title: "Entry zone (1m FVG)",
      detail:
        `${t.fvg.inverted ? "Inverted FVG" : "Fair value gap"} ${f(t.fvg.bottom)}–${f(t.fvg.top)} formed by the 3 candles ${londonClock(t.fvg.startTime)}, ${londonClock(t.fvg.middleTime)} (displacement), ${londonClock(t.fvg.endTime)}${t.fvg.inverted && t.fvg.invertedTime ? `; flipped by a body close at ${londonClock(t.fvg.invertedTime)}` : ""}.`,
    });
  } else {
    reasons.push({
      title: "CISD",
      detail: `${cisdModeName(plan.cisdMode)} confirmed at ${londonStamp(plan.triggerTime)} London.`,
    });
    reasons.push({
      title: "Entry zone",
      detail: `${f(plan.entryLow)}–${f(plan.entryHigh)} (mid ${f(plan.entry)}).`,
    });
  }
  reasons.push({
    title: "Protected stop loss",
    detail: t
      ? `${f(plan.stop)} — just beyond the protected swing ${f(t.protectedSwing)}; the model is invalid if price trades through it.`
      : `${f(plan.stop)} — beyond the protected swing.`,
  });
  reasons.push({
    title: "Targets & risk:reward",
    detail: `Partial TP ${f(plan.partial)} (nearest internal liquidity), DOL runner ${f(plan.dol)}. Entry ${f(plan.entry)} → 1:${plan.rr.toFixed(2)} RR to the partial (minimum 1:2).`,
  });
  if (plan.notes.length) reasons.push({ title: "Confluence", detail: plan.notes.join(" · ") });
  return reasons;
}

function nearestIndex(times: Map<number, number>, time: number): number | null {
  return times.has(time) ? (times.get(time) as number) : null;
}

/** Spread marker sides so labels on neighbouring candles never sit on top of each other. */
function placeMarkers(markers: SnapshotMarker[], indexOf: (t: number) => number | null): void {
  const placed: { idx: number; pos: "above" | "below" }[] = [];
  for (const m of markers) {
    const idx = indexOf(m.time);
    if (idx === null) continue;
    let pos = m.position;
    const clash = (p: "above" | "below") => placed.some((q) => q.pos === p && Math.abs(q.idx - idx) < 10);
    if (clash(pos) && !clash(pos === "above" ? "below" : "above")) pos = pos === "above" ? "below" : "above";
    m.position = pos;
    placed.push({ idx, pos });
  }
}

/**
 * Build the annotated snapshot stored with an alert: a focused window of 1m candles plus every
 * trigger candle, level, zone and reason. Returns null when the plan has no trigger details.
 */
export function buildAlertSnapshot(
  plan: TradePlan,
  rawCandles: Candle[],
  nowSec: number,
): AlertSnapshot | null {
  const t = plan.trigger;
  if (!t) return null;
  const all = sanitizeCandles(rawCandles).filter((c) => c.time <= nowSec + 60);
  if (all.length < 5) return null;
  const pair: Pair = plan.pair;
  const f = (v: number) => formatPrice(pair, v);
  const timeIndex = new Map<number, number>();
  all.forEach((c, i) => timeIndex.set(c.time, i));

  const last = all.length - 1;
  const triggerTimes = [
    t.sweep.time,
    t.cisd.time,
    t.fvg.startTime,
    t.fvg.middleTime,
    t.fvg.endTime,
    t.deliverySeries?.startTime ?? t.sweep.time,
  ];
  const found = triggerTimes.map((x) => nearestIndex(timeIndex, x)).filter((x): x is number => x !== null);
  const minIdx = found.length ? Math.min(...found) : last;
  let start = Math.max(0, minIdx - SNAPSHOT_LEAD_BARS);
  if (last - start + 1 > SNAPSHOT_MAX_BARS) start = last - SNAPSHOT_MAX_BARS + 1;
  if (last - start + 1 < SNAPSHOT_MIN_BARS) start = Math.max(0, last - SNAPSHOT_MIN_BARS + 1);
  const candles = all.slice(start);
  const inWindow = (time: number) => {
    const i = timeIndex.get(time);
    return i !== undefined && i >= start;
  };
  const alertCandle = candles[candles.length - 1];
  const buy = plan.direction === "buy";
  const entryState =
    alertCandle.close >= plan.entryLow && alertCandle.close <= plan.entryHigh
      ? "inside the entry zone"
      : alertCandle.close > plan.entryHigh
        ? "above the entry zone"
        : "below the entry zone";

  const markers: SnapshotMarker[] = [];
  const add = (m: Omit<SnapshotMarker, "n" | "onChart">) =>
    markers.push({ ...m, n: markers.length + 1, onChart: inWindow(m.time) });

  add({
    role: "sweep",
    label: "Liquidity sweep",
    detail: `Wick ${buy ? "low" : "high"} ${f(t.sweep.price)} raided ${buy ? "sell-side" : "buy-side"} liquidity at ${f(t.sweep.level)}`,
    time: t.sweep.time,
    price: t.sweep.price,
    position: buy ? "below" : "above",
  });
  add({
    role: "cisd",
    label: `CISD trigger (${t.cisd.mode === "standard" ? "Standard" : t.cisd.mode === "early_smt" ? "Early SMT" : "Structural"})`,
    detail: `Body closed ${buy ? "above" : "below"} ${f(t.cisd.level)} at ${f(t.cisd.close)} — shift in delivery confirmed`,
    time: t.cisd.time,
    price: t.cisd.close,
    position: buy ? "above" : "below",
  });
  add({
    role: "displacement",
    label: "FVG displacement candle",
    detail: `Middle candle of the ${t.fvg.inverted ? "inverted " : ""}FVG ${f(t.fvg.bottom)}–${f(t.fvg.top)} (candles ${londonClock(t.fvg.startTime)} → ${londonClock(t.fvg.endTime)})`,
    time: t.fvg.middleTime,
    price: buy ? t.fvg.top : t.fvg.bottom,
    position: buy ? "below" : "above",
  });
  if (t.fvg.inverted && t.fvg.invertedTime) {
    add({
      role: "fvg_inversion",
      label: "iFVG inversion candle",
      detail: "Body closed completely through the gap, flipping it to an inverted FVG (support/resistance)",
      time: t.fvg.invertedTime,
      price: buy ? t.fvg.bottom : t.fvg.top,
      position: buy ? "above" : "below",
    });
  }
  add({
    role: "entry",
    label: "Alert candle (entry confirmation)",
    detail: `Alert fired here at ${f(alertCandle.close)} — ${entryState} ${f(plan.entryLow)}–${f(plan.entryHigh)}`,
    time: alertCandle.time,
    price: alertCandle.close,
    position: buy ? "above" : "below",
  });
  placeMarkers(markers, (time) => (inWindow(time) ? (timeIndex.get(time) as number) - start : null));

  const levels: SnapshotLevel[] = [
    { key: "entry_high", label: "Entry zone high", price: plan.entryHigh },
    { key: "entry_low", label: "Entry zone low", price: plan.entryLow },
    { key: "sl", label: "Protected SL", price: plan.stop },
    { key: "partial", label: "Partial TP", price: plan.partial },
    { key: "runner", label: "DOL runner TP", price: plan.dol },
    { key: "swept", label: t.cisd.mode === "standard" ? (buy ? "Swept low" : "Swept high") : buy ? "SMT sweep low" : "SMT sweep high", price: t.sweep.level },
    { key: "cisd", label: "CISD level", price: t.cisd.level },
  ];

  const zones: SnapshotZone[] = [
    {
      key: "entry_fvg",
      label: `Entry ${t.fvg.inverted ? "iFVG" : "FVG"}`,
      top: t.fvg.top,
      bottom: t.fvg.bottom,
      startTime: Math.max(t.fvg.startTime, candles[0].time),
      endTime: alertCandle.time,
    },
  ];
  if (t.deliverySeries) {
    zones.push({
      key: "cisd_series",
      label: buy ? "Down-closed series" : "Up-closed series",
      top: t.deliverySeries.high,
      bottom: t.deliverySeries.low,
      startTime: Math.max(t.deliverySeries.startTime, candles[0].time),
      endTime: t.deliverySeries.endTime >= candles[0].time ? t.cisd.time : candles[0].time,
    });
  }

  const h = t.htf;
  const htfContext: string[] = [];
  htfContext.push(`1H bias ${buy ? "BUY" : "SELL"} · DOL ${f(plan.dol)}`);
  if (h.zone && h.eq !== null) htfContext.push(`Price in 1H ${h.zone} (EQ ${f(h.eq)})`);
  if (h.m15Note) htfContext.push(h.m15Note);

  return {
    version: 1,
    capturedAt: nowSec,
    pair,
    direction: plan.direction,
    timeframe: t.timeframe,
    htfContext,
    candles,
    markers,
    levels,
    zones,
    reasons: buildReasons(plan),
  };
}
