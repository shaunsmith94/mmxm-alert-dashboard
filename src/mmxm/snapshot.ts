import { formatPrice, sanitizeCandles } from "./candles";
import { computeCurrentLeg } from "./equilibrium";
import type {
  AlertSnapshot,
  Candle,
  CisdEvent,
  CisdMode,
  CurrentLeg,
  Direction,
  Equilibrium,
  FairValueGap,
  IrlSweepEvent,
  Pair,
  SnapshotLevel,
  SnapshotMarker,
  SnapshotReason,
  SnapshotValidation,
  SmtEvent,
  SnapshotZone,
  Swing,
  TimeframeState,
  TradePlan,
  TradeStatus,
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
  pair: Pair;
  eq: Equilibrium | null;
  eqSource: "1H" | "15m" | null;
  smt: SmtEvent | null;
  irlSweep?: IrlSweepEvent | null;
  leg?: CurrentLeg | null;
}): TradeTrigger | null {
  const { direction, cisd, gap, m1Candles: c, m1, h1, h1Candles, eq } = args;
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
  // 50% EQ: zone is judged on the price the engine used for validation, not the latest 1H close.
  let zone: "discount" | "premium" | "equilibrium" | null = null;
  let eqTouchTime: number | null = null;
  if (eq) {
    zone = args.dealingPrice < eq.eq ? "discount" : args.dealingPrice > eq.eq ? "premium" : "equilibrium";
    for (let i = Math.min(cisd.confirmIndex, c.length - 1); i >= Math.max(0, cisd.confirmIndex - 600); i--) {
      if (c[i].low <= eq.eq && c[i].high >= eq.eq) {
        eqTouchTime = c[i].time;
        break;
      }
    }
  }

  // SMT divergence: only when it points the same way as this setup.
  let smt: TradeTrigger["smt"] = null;
  const ev = args.smt;
  if (ev && ev.direction === direction && ev.timeframe) {
    const bucket = ev.timeframe === "15m" ? 900 : 300;
    const inBar = c.filter((x) => x.time >= ev.time && x.time < ev.time + bucket);
    let pick: Candle | null = null;
    for (const x of inBar) {
      if (!pick || (ev.kind === "high" ? x.high > pick.high : x.low < pick.low)) pick = x;
    }
    smt = {
      time: ev.time,
      timeframe: ev.timeframe,
      direction: ev.direction,
      kind: ev.kind,
      sweepingPair: ev.sweepingPair,
      laggingPair: ev.laggingPair,
      thisIsLagging: args.pair === ev.laggingPair,
      sweptLevel: ev.sweptLevel ?? null,
      sweepExtreme: ev.sweepExtreme ?? null,
      laggingExtreme: ev.laggingExtreme ?? null,
      heldLevel: ev.level,
      candleTime: pick?.time ?? null,
      candlePrice: pick ? (ev.kind === "high" ? pick.high : pick.low) : null,
    };
  }

  const h1c = h1.cisd;
  const h1Sweep = h1c ? h1Candles[h1c.sweepIndex] : undefined;
  const leg = args.leg ?? computeCurrentLeg(c, direction, cisd.sweepIndex, cisd.confirmIndex, args.irlSweep?.index);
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
    irlSweep: args.irlSweep
      ? {
          time: args.irlSweep.time,
          price: args.irlSweep.price,
          level: args.irlSweep.level,
          swingTime: args.irlSweep.swingTime,
        }
      : null,
    protectedSwing: args.protectedSwing,
    smt,
    leg,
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
      eqHigh: eq?.high ?? null,
      eqLow: eq?.low ?? null,
      eq: eq?.eq ?? null,
      zone,
      dealingPrice: args.dealingPrice,
      m15Note: args.m15Note,
      eqSource: args.eqSource,
      eqTouchTime,
    },
  };
}

const GRADE_TEXT: Record<string, string> = {
  A: "Grade A — full MMXM model, no extra confluence",
  "A+": "Grade A+ — model plus an iFVG or a matching SMT divergence",
  "A++": "Grade A++ — iFVG plus SMT divergence or 4+ timeframes aligned",
};

function fmtP(pair: Pair, v: number | null): string {
  return v === null ? "—" : formatPrice(pair, v);
}

/** 1H (or 15m) dealing-range premium/discount text — HTF context only, never the current-leg EQ. */
export function eqValidation(plan: TradePlan): { ok: boolean; detail: string; label: string } | null {
  const t = plan.trigger;
  const h = t?.htf;
  if (!t || !h || h.eq === null || h.eqHigh === null || h.eqLow === null || !h.zone) return null;
  const buy = plan.direction === "buy";
  const ok = buy ? h.dealingPrice <= h.eq : h.dealingPrice >= h.eq;
  const f = (v: number) => formatPrice(plan.pair, v);
  const src = h.eqSource ?? "1H";
  const side = h.zone === "discount" ? "below" : h.zone === "premium" ? "above" : "at";
  const detail =
    src + " dealing range " + f(h.eqLow) + "–" + f(h.eqHigh) + ", range 50% EQ " + f(h.eq) + ". Price " + f(h.dealingPrice) + " is " + side +
    " it, so it is in " + h.zone + " — " + (buy ? "buys" : "sells") + " are only taken from " + (buy ? "discount" : "premium") + ": " + (ok ? "valid" : "NOT valid") + ".";
  return { ok, detail, label: src + " " + h.zone + " (range EQ " + f(h.eq) + ")" };
}

/**
 * Current-leg 50% EQ pullback: the 1m execution leg runs from the sweep extreme to the displacement
 * extreme; the setup is validated when a candle after the CISD pulled back into its 50% EQ.
 */
export function legEqValidation(plan: TradePlan, legOverride?: CurrentLeg | null): { ok: boolean; detail: string; label: string } | null {
  const leg = legOverride ?? plan.trigger?.leg;
  if (!leg) return null;
  const f = (v: number) => formatPrice(plan.pair, v);
  const buy = plan.direction === "buy";
  const legTxt = "Current 1m leg " + f(leg.low) + " → " + f(leg.high) + " (sweep " + (buy ? "low" : "high") + " → displacement " + (buy ? "high" : "low") + "), 50% EQ " + f(leg.eq);
  const half = buy ? "discount" : "premium";
  const entryRel = plan.entryHigh < leg.eq ? "below" : plan.entryLow > leg.eq ? "above" : "straddling";
  const entryTxt = "The entry FVG " + f(plan.entryLow) + "–" + f(plan.entryHigh) + " sits " + entryRel + " the leg's 50% EQ.";
  if (leg.pullbackTime !== null && leg.pullbackPrice !== null) {
    return {
      ok: true,
      detail:
        legTxt + ". Pullback validated: the " + londonStamp(leg.pullbackTime) + " London candle retraced to " + f(leg.pullbackPrice) +
        ", through the 50% EQ into the " + half + " half of the leg. " + entryTxt,
      label: "Current-leg 50% EQ " + f(leg.eq) + " · pullback ✓",
    };
  }
  return {
    ok: false,
    detail: legTxt + ". No candle has pulled back to the 50% EQ yet, so no pullback marker is drawn. " + entryTxt,
    label: "Current-leg 50% EQ " + f(leg.eq) + " · awaiting pullback",
  };
}

export function smtDetail(plan: TradePlan): string | null {
  const s = plan.trigger?.smt;
  if (!s) return null;
  const f = (v: number | null) => fmtP(plan.pair, v);
  const other = s.thisIsLagging ? s.sweepingPair : s.laggingPair;
  const sw = s.kind === "high" ? "high" : "low";
  const bias = plan.direction === "buy" ? "Bullish" : "Bearish";
  return (
    bias + " SMT on the " + s.timeframe + " bar " + londonStamp(s.time) + " London: " + s.sweepingPair + " swept its " + sw + " " + f(s.sweptLevel) +
    " (printed " + f(s.sweepExtreme) + ") while " + s.laggingPair + " failed to take out " + f(s.heldLevel) + " (only reached " + f(s.laggingExtreme) + ")." +
    (s.thisIsLagging
      ? " " + plan.pair + " is the lagging pair, which holds the true order flow and is preferred."
      : " " + plan.pair + " is the sweeping pair; " + other + " is the lagging pair.")
  );
}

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
    if (h.m15Note) parts.push(h.m15Note + ".");
    const htfEq = eqValidation(plan);
    if (htfEq) parts.push("HTF dealing range (not the current-leg EQ): " + htfEq.detail);
    reasons.push({ title: "HTF context & draw on liquidity", detail: parts.join(" ") });
    const legReason = legEqValidation(plan);
    if (legReason) reasons.push({ title: "Current-leg 50% EQ (pullback)", detail: legReason.detail });
    reasons.push({
      title: "1m liquidity sweep",
      detail:
        `${londonStamp(t.sweep.time)}: wick ${plan.direction === "buy" ? "low" : "high"} ${f(t.sweep.price)} raided ${t.sweep.kind === "low" ? "sell-side" : "buy-side"} liquidity at ${f(t.sweep.level)}${t.sweep.erl === null ? "" : t.sweep.erl ? " (external range liquidity)" : " (internal range liquidity)"}.`,
    });
    const smtReason = smtDetail(plan);
    if (smtReason) reasons.push({ title: "SMT divergence", detail: smtReason });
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
    if (t.irlSweep && t.leg?.pullbackTime) {
      reasons.push({
        title: "Sequence: CISD → IRL sweep → 50% EQ",
        detail: `Confirmed in order: IRL sweep at ${londonStamp(t.cisd.time)} → post-CISD internal liquidity sweep of ${f(t.irlSweep.level)} at ${londonStamp(t.irlSweep.time)} → 50% EQ rebalance at ${londonStamp(t.leg.pullbackTime)}.`,
      });
    }
    reasons.push({
      title: "Entry zone (1m FVG)",
      detail:
        `${t.fvg.inverted ? "Inverted FVG" : "Fair value gap"} ${f(t.fvg.bottom)}–${f(t.fvg.top)} formed after the sweep by the 3 candles ${londonClock(t.fvg.startTime)}, ${londonClock(t.fvg.middleTime)} (displacement), ${londonClock(t.fvg.endTime)}${t.fvg.inverted && t.fvg.invertedTime ? `; flipped by a body close at ${londonClock(t.fvg.invertedTime)}` : ""}.`,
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
      ? `${f(plan.stop)} — just beyond the sweep wick extreme (sweep wick ${f(t.sweep.price)}, protected swing ${f(t.protectedSwing)}) and outside the entry zone; the model is invalid if price trades through it.`
      : `${f(plan.stop)} — beyond the protected swing.`,
  });
  reasons.push({
    title: "Targets & risk:reward",
    detail: `Partial TP ${f(plan.partial)} (nearest internal liquidity${plan.partialRr !== undefined ? `, 1:${plan.partialRr.toFixed(2)} RR` : ""}), DOL runner ${f(plan.dol)}. Entry ${f(plan.entry)} → 1:${plan.rr.toFixed(2)} RR to DOL TP2 (minimum 1:2).`,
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
    const clash = (p: "above" | "below") => placed.some((q) => q.pos === p && q.idx !== idx && Math.abs(q.idx - idx) < 10);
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
  planIn: TradePlan,
  rawCandles: Candle[],
  nowSec: number,
): AlertSnapshot | null {
  if (!planIn.trigger) return null;
  const all = sanitizeCandles(rawCandles).filter((c) => c.time <= nowSec + 60);
  if (all.length < 5) return null;
  // Older triggers have no stored leg: derive the current 1m leg from the candles.
  let plan = planIn;
  if (planIn.trigger.leg === undefined) {
    const si = all.findIndex((c) => c.time === planIn.trigger!.sweep.time);
    const ci = all.findIndex((c) => c.time === planIn.trigger!.cisd.time);
    plan = {
      ...planIn,
      trigger: { ...planIn.trigger, leg: si >= 0 && ci >= 0 ? computeCurrentLeg(all, planIn.direction, si, ci) : null },
    };
  }
  const t = plan.trigger!;
  const pair: Pair = plan.pair;
  const f = (v: number) => formatPrice(pair, v);
  const timeIndex = new Map<number, number>();
  all.forEach((c, i) => timeIndex.set(c.time, i));

  const last = all.length - 1;
  const triggerTimes = [
    t.smt?.candleTime ?? t.sweep.time,
    t.sweep.time,
    t.cisd.time,
    ...(t.irlSweep ? [t.irlSweep.time] : []),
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
  const sm = t.smt;
  if (sm) {
    const when = sm.candleTime ?? sm.time;
    add({
      role: "smt",
      label: "SMT divergence",
      detail:
        sm.sweepingPair + " swept the " + sm.kind + " " + f(sm.sweptLevel ?? sm.sweepExtreme ?? sm.heldLevel) + " but " + sm.laggingPair +
        " held " + f(sm.heldLevel) + (sm.laggingExtreme !== null ? " (only reached " + f(sm.laggingExtreme) + ")" : "") + " — " + sm.timeframe + " bar " + londonClock(sm.time),
      time: when,
      price: sm.candlePrice ?? sm.sweepExtreme ?? sm.heldLevel,
      position: buy ? "above" : "below",
    });
  }
  add({
    role: "cisd",
    label: `CISD trigger (${t.cisd.mode === "standard" ? "Standard" : t.cisd.mode === "early_smt" ? "Early SMT" : "Structural"})`,
    detail: `Body closed ${buy ? "above" : "below"} ${f(t.cisd.level)} at ${f(t.cisd.close)} — shift in delivery confirmed`,
    time: t.cisd.time,
    price: t.cisd.close,
    position: buy ? "above" : "below",
  });
  if (t.irlSweep) {
    add({
      role: "irl_sweep",
      label: "Post-CISD IRL sweep",
      detail: `After CISD, wick ${buy ? "low" : "high"} ${f(t.irlSweep.price)} swept internal ${buy ? "low" : "high"} ${f(t.irlSweep.level)} before 50% EQ rebalance`,
      time: t.irlSweep.time,
      price: t.irlSweep.price,
      position: buy ? "below" : "above",
    });
  }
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
  const leg = t.leg ?? null;
  const legEv = legEqValidation(plan);
  if (leg && legEv && leg.pullbackTime !== null && leg.pullbackPrice !== null && leg.pullbackTime !== t.sweep.time) {
    add({
      role: "eq",
      label: "Current-leg 50% EQ pullback (" + (buy ? "discount" : "premium") + ")",
      detail:
        "Pullback candle retraced to " + f(leg.pullbackPrice) + ", through the current leg's 50% EQ " + f(leg.eq) + " (leg " + f(leg.low) + " → " + f(leg.high) + ", sweep " + (buy ? "low" : "high") +
        " → displacement " + (buy ? "high" : "low") + ") into the " + (buy ? "discount" : "premium") + " half — where the entry FVG is tapped.",
      time: leg.pullbackTime,
      price: leg.pullbackPrice,
      position: buy ? "below" : "above",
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
    ...(leg ? [{ key: "eq" as const, label: "Current-leg 50% EQ", price: leg.eq, scope: "leg" as const }] : []),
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
  if (h.zone && h.eq !== null) htfContext.push(`Price in ${h.eqSource ?? "1H"} ${h.zone} (dealing-range EQ ${f(h.eq)})`);
  if (leg) htfContext.push(`Current 1m leg ${f(leg.low)} → ${f(leg.high)} · 50% EQ ${f(leg.eq)}`);
  if (h.m15Note) htfContext.push(h.m15Note);

  const validations: SnapshotValidation[] = [];
  if (t.irlSweep && leg && leg.pullbackTime !== null) {
    const ordered = t.irlSweep.time <= leg.pullbackTime && leg.pullbackTime >= t.cisd.time;
    validations.push({
      key: "irl_sweep",
      ok: ordered,
      label: ordered ? "15m/5m CISD → IRL sweep → 1m CISD → 50% EQ ✓" : "Sequence order incomplete",
      detail: `CISD (${londonClock(t.cisd.time)}) → post-CISD IRL sweep at ${f(t.irlSweep.level)} (${londonClock(t.irlSweep.time)}) → 50% EQ rebalance (${londonClock(leg.pullbackTime)}).`,
    });
  }
  const evl = legEqValidation(plan);
  if (evl) validations.push({ key: "eq", ok: evl.ok, label: evl.label, detail: evl.detail });
  const htfEv = eqValidation(plan);
  if (htfEv) validations.push({ key: "htf_eq", ok: htfEv.ok, label: htfEv.label, detail: htfEv.detail });
  const smtText = smtDetail(plan);
  if (smtText && t.smt) {
    validations.push({
      key: "smt",
      ok: true,
      label: "SMT " + t.smt.sweepingPair + " swept / " + t.smt.laggingPair + " held",
      detail: smtText,
    });
  }

  return {
    version: 1,
    capturedAt: nowSec,
    validations,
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


// ---------------------------------------------------------------------------------------------
// Live view: merge the 1m candles printed after the alert into the stored snapshot, detect the
// current-leg 50% EQ pullback as it happens and track the trade (entry / SL / TP1 / TP2).
// ---------------------------------------------------------------------------------------------

/** Most post-alert 1m bars drawn on the live chart (keeps it crisp and fast; ~4 hours). */
export const LIVE_MAX_POST_BARS = 240;

export interface LiveStatus {
  /** A real alert (not a manual test alert). Only real alerts are merged with live candles and tracked. */
  isLiveAlert: boolean;
  /** pair.marketOpen from the scanner. */
  marketOpen: boolean;
  /** Unix sec the live view is computed at. */
  nowSec: number;
}

export interface TradeEvent {
  kind: "entry" | "tp1" | "tp2" | "sl" | "invalidated";
  time: number;
  price: number;
}

export interface TradeProgress {
  status: TradeStatus;
  events: TradeEvent[];
}

interface PlanLevels {
  direction: Direction;
  entryLow: number;
  entryHigh: number;
  stop: number;
  partial: number;
  dol: number;
}

function planLevelsOf(snapshot: AlertSnapshot): PlanLevels | null {
  const get = (key: SnapshotLevel["key"]) => snapshot.levels.find((l) => l.key === key)?.price;
  const entryLow = get("entry_low");
  const entryHigh = get("entry_high");
  const stop = get("sl");
  const partial = get("partial");
  const dol = get("runner");
  if ([entryLow, entryHigh, stop, partial, dol].some((v) => v === undefined)) return null;
  return {
    direction: snapshot.direction,
    entryLow: entryLow as number,
    entryHigh: entryHigh as number,
    stop: stop as number,
    partial: partial as number,
    dol: dol as number,
  };
}

/**
 * Walk the candles printed after the alert candle (oldest first) against the plan's levels.
 * Conservative: when one candle reaches both the stop and a target, the stop is assumed first, and
 * a candle that merely taps the entry zone only counts a target if it closed in the trade's direction.
 */
export function computeTradeProgress(pair: Pair, plan: PlanLevels, post: Candle[]): TradeProgress {
  const buy = plan.direction === "buy";
  const f = (v: number) => formatPrice(pair, v);
  const events: TradeEvent[] = [];
  let entryAt: number | null = null;
  let tp1At: number | null = null;
  const slHit = (c: Candle) => (buy ? c.low <= plan.stop : c.high >= plan.stop);
  const tp2Hit = (c: Candle) => (buy ? c.high >= plan.dol : c.low <= plan.dol);
  const tp1Hit = (c: Candle) => (buy ? c.high >= plan.partial : c.low <= plan.partial);

  for (const c of post) {
    let targetsAllowed = true;
    if (entryAt === null) {
      if (slHit(c)) {
        events.push({ kind: "invalidated", time: c.time, price: plan.stop });
        return {
          events,
          status: {
            state: "invalidated",
            label: "Invalidated — SL level traded before entry",
            detail: "Price traded through the protected SL " + f(plan.stop) + " at " + londonStamp(c.time) + " London before a clean entry — setup invalidated.",
            outcomeAt: c.time,
            outcomePrice: plan.stop,
          },
        };
      }
      const touched = buy ? c.low <= plan.entryHigh : c.high >= plan.entryLow;
      if (!touched) continue;
      entryAt = c.time;
      events.push({ kind: "entry", time: c.time, price: buy ? Math.min(plan.entryHigh, c.high) : Math.max(plan.entryLow, c.low) });
      // Order inside the entry candle is unknown: only count targets when it closed with the trade.
      targetsAllowed = buy ? c.close > c.open : c.close < c.open;
      if (!targetsAllowed) continue;
    } else if (slHit(c)) {
      events.push({ kind: "sl", time: c.time, price: plan.stop });
      return {
        events,
        status: {
          state: "sl_hit",
          label: "SL hit",
          detail: "Protected SL " + f(plan.stop) + " hit at " + londonStamp(c.time) + " London" + (tp1At !== null ? " (after TP1)" : "") + ".",
          entryHitAt: entryAt,
          ...(tp1At !== null ? { tp1HitAt: tp1At } : {}),
          outcomeAt: c.time,
          outcomePrice: plan.stop,
        },
      };
    }
    if (tp2Hit(c)) {
      if (tp1At === null) {
        tp1At = c.time;
        events.push({ kind: "tp1", time: c.time, price: plan.partial });
      }
      events.push({ kind: "tp2", time: c.time, price: plan.dol });
      return {
        events,
        status: {
          state: "tp2_hit",
          label: "TP2 DOL hit",
          detail: "DOL runner " + f(plan.dol) + " hit at " + londonStamp(c.time) + " London.",
          entryHitAt: entryAt,
          tp1HitAt: tp1At,
          outcomeAt: c.time,
          outcomePrice: plan.dol,
        },
      };
    }
    if (tp1At === null && tp1Hit(c)) {
      tp1At = c.time;
      events.push({ kind: "tp1", time: c.time, price: plan.partial });
    }
  }

  if (entryAt === null) {
    return {
      events,
      status: {
        state: "awaiting_entry",
        label: "Awaiting entry / pullback",
        detail: "Price has not yet traded into the entry zone " + f(plan.entryLow) + "–" + f(plan.entryHigh) + ".",
      },
    };
  }
  if (tp1At !== null) {
    return {
      events,
      status: {
        state: "tp1_hit",
        label: "TP1 hit — runner active",
        detail: "TP1 " + f(plan.partial) + " hit at " + londonStamp(tp1At) + " London; runner targets " + f(plan.dol) + ".",
        entryHitAt: entryAt,
        tp1HitAt: tp1At,
        outcomeAt: tp1At,
        outcomePrice: plan.partial,
      },
    };
  }
  return {
    events,
    status: {
      state: "in_trade",
      label: "In trade — active",
      detail: "Entry zone tagged at " + londonStamp(entryAt) + " London; stop " + f(plan.stop) + ", TP1 " + f(plan.partial) + ".",
      entryHitAt: entryAt,
    },
  };
}

/**
 * Merge newer 1m candles into an alert's stored snapshot for the live annotated chart.
 * Never mutates the stored snapshot. Real alerts only: manual test alerts are returned frozen.
 */
export function mergeLiveCandlesIntoSnapshot(
  snapshot: AlertSnapshot,
  live1mCandles: Candle[],
  liveStatus: LiveStatus,
): AlertSnapshot {
  const stored = sanitizeCandles(snapshot.candles);
  const alertCandleTime = stored.length ? stored[stored.length - 1].time : 0;
  if (!liveStatus.isLiveAlert || stored.length === 0) {
    return { ...snapshot, mode: "snapshot", isLive: false, alertCandleTime };
  }
  const post = sanitizeCandles(live1mCandles).filter((c) => c.time > alertCandleTime);
  const shown = post.slice(0, LIVE_MAX_POST_BARS);
  const candles = [...stored, ...shown];
  const shownTimes = new Set(candles.map((c) => c.time));
  const buy = snapshot.direction === "buy";
  const f = (v: number) => formatPrice(snapshot.pair, v);

  const markers: SnapshotMarker[] = snapshot.markers.map((m) => ({ ...m }));
  const validations: SnapshotValidation[] = (snapshot.validations ?? []).map((v) => ({ ...v }));
  const addMarker = (m: Omit<SnapshotMarker, "n" | "onChart">) =>
    markers.push({ ...m, n: markers.length + 1, onChart: shownTimes.has(m.time) });

  // 1) Current-leg 50% EQ pullback that happened after the alert fired.
  const legEq = snapshot.levels.find((l) => l.key === "eq" && l.scope === "leg");
  const eqValidation = validations.find((v) => v.key === "eq");
  if (legEq && !markers.some((m) => m.role === "eq") && !(eqValidation && eqValidation.ok)) {
    const pb = post.find((c) => (buy ? c.low <= legEq.price : c.high >= legEq.price));
    if (pb) {
      const price = buy ? pb.low : pb.high;
      addMarker({
        role: "eq",
        label: "Current-leg 50% EQ pullback (" + (buy ? "discount" : "premium") + ")",
        detail:
          "LIVE: after the alert the " + londonStamp(pb.time) + " London candle retraced to " + f(price) + ", through the current leg's 50% EQ " + f(legEq.price) +
          " into the " + (buy ? "discount" : "premium") + " half — pullback validated.",
        time: pb.time,
        price,
        position: buy ? "below" : "above",
      });
      const updated: SnapshotValidation = {
        key: "eq",
        ok: true,
        label: "Current-leg 50% EQ " + f(legEq.price) + " · pullback ✓",
        detail:
          "The alert fired while awaiting the pullback. Live update: the " + londonStamp(pb.time) + " London candle retraced to " + f(price) +
          ", through the 50% EQ " + f(legEq.price) + " into the " + (buy ? "discount" : "premium") + " half of the current leg.",
      };
      if (eqValidation) Object.assign(eqValidation, updated);
      else validations.push(updated);
    }
  }

  // 2) Trade progress and its outcome markers.
  const plan = planLevelsOf(snapshot);
  let tradeStatus: TradeStatus | undefined;
  if (plan) {
    const progress = computeTradeProgress(snapshot.pair, plan, post);
    tradeStatus = progress.status;
    for (const ev of progress.events) {
      const label =
        ev.kind === "entry" ? "Entry filled" : ev.kind === "tp1" ? "TP1 hit" : ev.kind === "tp2" ? "TP2 DOL hit" : ev.kind === "sl" ? "SL hit" : "Invalidated (SL before entry)";
      const detail =
        ev.kind === "entry"
          ? "Price traded into the entry zone " + f(plan.entryLow) + "–" + f(plan.entryHigh) + " at " + londonStamp(ev.time) + " London."
          : label + " at " + f(ev.price) + " — " + londonStamp(ev.time) + " London.";
      const bad = ev.kind === "sl" || ev.kind === "invalidated";
      addMarker({
        role: "outcome",
        label,
        detail,
        time: ev.time,
        price: ev.price,
        position: ev.kind === "entry" ? (buy ? "below" : "above") : bad ? (buy ? "below" : "above") : buy ? "above" : "below",
      });
    }
  }

  // The entry FVG box keeps extending to the right until price tags it (or to the latest candle).
  const lastTime = candles[candles.length - 1].time;
  const zoneEnd = Math.min(tradeStatus?.entryHitAt ?? lastTime, lastTime);
  const zones = snapshot.zones.map((z) => (z.key === "entry_fvg" ? { ...z, endTime: Math.max(z.endTime, zoneEnd) } : { ...z }));

  return {
    ...snapshot,
    mode: "live",
    candles,
    markers,
    zones,
    validations,
    isLive: liveStatus.marketOpen === true,
    liveUpdatedAt: liveStatus.nowSec,
    barsAfterAlert: post.length,
    alertCandleTime,
    ...(tradeStatus ? { tradeStatus } : {}),
  };
}
