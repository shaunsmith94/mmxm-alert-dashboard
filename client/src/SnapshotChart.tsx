import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesMarkersPluginApi,
  type ISeriesApi,
  type ISeriesPrimitive,
  type SeriesAttachedParameter,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { decimals, sanitizeCandles } from "../../src/mmxm/candles";
import { londonClock, londonStamp } from "../../src/mmxm/snapshot";
import type { AlertSnapshot, MarkerRole, SnapshotLevel, SnapshotZone } from "../../src/mmxm/types";

export const ROLE_COLOR: Record<MarkerRole, string> = {
  sweep: "#f0c14b",
  smt: "#22d3ee",
  eq: "#e879f9",
  delivery_series: "#ff9f43",
  cisd: "#4da3ff",
  irl_sweep: "#fb923c",
  displacement: "#a78bfa",
  fvg_inversion: "#f9a8d4",
  entry: "#e8eef6",
  outcome: "#ffd166",
};

export const LEVEL_COLOR: Record<string, string> = {
  entry_high: "#8ea0b5",
  entry_low: "#8ea0b5",
  sl: "#ff6b7a",
  partial: "#2dd4bf",
  runner: "#f0c14b",
  swept: "#f0c14b",
  cisd: "#4da3ff",
  eq: "#e879f9",
};

const LEVEL_TITLE: Record<string, string> = {
  entry_high: "Entry",
  entry_low: "",
  sl: "SL",
  partial: "TP1",
  runner: "TP2 DOL",
  swept: "Swept",
  cisd: "CISD",
  eq: "50% EQ",
};

interface DrawTarget {
  useMediaCoordinateSpace<T>(
    cb: (scope: { context: CanvasRenderingContext2D; mediaSize: { width: number; height: number } }) => T,
  ): T;
}

/** Shaded boxes (entry FVG / delivery series) drawn behind the candles. */
class ZonesPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private requestUpdate: (() => void) | null = null;
  constructor(
    private zones: SnapshotZone[],
    private direction: "buy" | "sell",
  ) {}

  setZones(zones: SnapshotZone[], direction: "buy" | "sell"): void {
    this.zones = zones;
    this.direction = direction;
    this.requestUpdate?.();
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart as IChartApi;
    this.series = param.series as ISeriesApi<"Candlestick">;
    this.requestUpdate = param.requestUpdate;
  }
  detached(): void {
    this.chart = null;
    this.series = null;
  }
  updateAllViews(): void {}

  paneViews() {
    const draw = (target: DrawTarget) => {
      const chart = this.chart;
      const series = this.series;
      if (!chart || !series) return;
      const ts = chart.timeScale();
      const half = ts.options().barSpacing / 2;
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        for (const z of this.zones) {
          const x1 = ts.timeToCoordinate(z.startTime as UTCTimestamp);
          const x2 = ts.timeToCoordinate(z.endTime as UTCTimestamp);
          const y1 = series.priceToCoordinate(z.top);
          const y2 = series.priceToCoordinate(z.bottom);
          if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
          const left = Math.max(0, x1 - half);
          const right = Math.min(mediaSize.width, x2 + half);
          const top = Math.min(y1, y2);
          const height = Math.max(2, Math.abs(y2 - y1));
          const isFvg = z.key === "entry_fvg";
          const base = isFvg ? (this.direction === "buy" ? "61,214,140" : "255,107,122") : "255,159,67";
          ctx.fillStyle = `rgba(${base},${isFvg ? 0.2 : 0.12})`;
          ctx.fillRect(left, top, right - left, height);
          ctx.strokeStyle = `rgba(${base},0.85)`;
          ctx.lineWidth = 1;
          ctx.setLineDash(isFvg ? [] : [3, 3]);
          ctx.strokeRect(left + 0.5, top + 0.5, right - left - 1, height - 1);
          ctx.setLineDash([]);
        }
      });
    };
    return [{ zOrder: () => "bottom" as const, renderer: () => ({ draw }) }];
  }
}

function decimalsFor(snapshot: AlertSnapshot): { precision: number; minMove: number } {
  const precision = decimals(snapshot.pair);
  return { precision, minMove: Number((10 ** -precision).toFixed(precision)) };
}

interface ChartRefs {
  chart: IChartApi;
  series: ISeriesApi<"Candlestick">;
  zones: ZonesPrimitive;
  markers: ISeriesMarkersPluginApi<Time>;
  lines: IPriceLine[];
  scalePrices: { current: number[] };
  count: number;
  framedKey: string | null;
}

/**
 * Annotated 1m chart. The chart instance is created once; new snapshots (live polling, Live/At alert
 * toggle) only swap the data, markers, zones and price lines, so the user's pan/zoom is never reset.
 */
export function SnapshotChart({ snapshot }: { snapshot: AlertSnapshot }) {
  const host = useRef<HTMLDivElement>(null);
  const refs = useRef<ChartRefs | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  // Create the chart exactly once.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    try {
      const compact = el.clientWidth < 520;
      const chart = createChart(el, {
        layout: {
          background: { type: ColorType.Solid, color: "#0b1016" },
          textColor: "#9fb0c3",
          fontFamily: "IBM Plex Sans, sans-serif",
          fontSize: compact ? 10 : 12,
        },
        grid: { vertLines: { color: "#141c26" }, horzLines: { color: "#17202b" } },
        rightPriceScale: { borderColor: "#223044", scaleMargins: { top: 0.14, bottom: 0.14 } },
        timeScale: {
          borderColor: "#223044",
          timeVisible: true,
          secondsVisible: false,
          rightOffset: compact ? 12 : 10,
          tickMarkFormatter: (time: Time) => londonClock(Number(time)),
        },
        localization: { timeFormatter: (time: Time) => londonStamp(Number(time)) + " London" },
        handleScroll: { vertTouchDrag: false },
        autoSize: true,
      });
      const series = chart.addSeries(CandlestickSeries, {
        upColor: "#3dd68c",
        downColor: "#ff6b7a",
        borderVisible: false,
        wickUpColor: "#3dd68c",
        wickDownColor: "#ff6b7a",
        lastValueVisible: false,
        priceLineVisible: false,
      });
      const scalePrices = { current: [] as number[] };
      series.applyOptions({
        autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
          const base = original();
          if (!base || !base.priceRange || scalePrices.current.length === 0) return base;
          return {
            priceRange: {
              minValue: Math.min(base.priceRange.minValue, ...scalePrices.current),
              maxValue: Math.max(base.priceRange.maxValue, ...scalePrices.current),
            },
            margins: base.margins,
          };
        },
      });
      const zones = new ZonesPrimitive([], "buy");
      series.attachPrimitive(zones);
      const markers = createSeriesMarkers(series, []);
      refs.current = { chart, series, zones, markers, lines: [], scalePrices, count: 0, framedKey: null };
      setReady(true);
    } catch (err) {
      console.error("Snapshot chart failed", err);
      setFailed("Chart could not be drawn");
    }
    return () => {
      refs.current?.chart.remove();
      refs.current = null;
      setReady(false);
    };
  }, []);

  // Apply every new snapshot to the existing chart.
  useEffect(() => {
    const r = refs.current;
    const el = host.current;
    if (!r || !el || !ready) return;
    const candles = sanitizeCandles(snapshot.candles);
    if (candles.length < 2) {
      setFailed("Snapshot has no usable candles");
      return;
    }
    setFailed(null);
    try {
      const compact = el.clientWidth < 520;
      const { chart, series } = r;
      series.applyOptions({ priceFormat: { type: "price", ...decimalsFor(snapshot) } });

      // Was the user looking at the latest candles? Then keep following new ones.
      const prevRange = chart.timeScale().getVisibleLogicalRange();
      const prevCount = r.count;
      series.setData(
        candles.map((c) => ({
          time: c.time as UTCTimestamp,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        })),
      );
      r.count = candles.length;

      // Keep every trade level on screen (the DOL runner only when it is reasonably close).
      const lo = Math.min(...candles.map((c) => c.low));
      const hi = Math.max(...candles.map((c) => c.high));
      const span = Math.max(hi - lo, 1e-9);
      const baseScale = snapshot.levels.filter(
        (l) => ["sl", "partial", "entry_high", "entry_low"].includes(l.key) || (l.key === "runner" && Math.abs(l.price - (hi + lo) / 2) <= span * 2.2),
      );
      const sp = [lo, hi, ...baseScale.map((l) => l.price)];
      const rLo = Math.min(...sp);
      const rHi = Math.max(...sp);
      const pad = (rHi - rLo) * 0.15;
      const eqLevel = snapshot.levels.find((l) => l.key === "eq");
      // The current-leg 50% EQ always sits inside the 1m range; an older 1H-range EQ only joins when near.
      const eqNear = Boolean(eqLevel && (eqLevel.scope === "leg" || (eqLevel.price >= rLo - pad && eqLevel.price <= rHi + pad)));
      const inScale = eqNear && eqLevel ? [...baseScale, eqLevel] : baseScale;
      r.scalePrices.current = inScale.map((l) => l.price);

      r.zones.setZones(snapshot.zones, snapshot.direction);

      // Price lines: replace in place (no chart rebuild).
      for (const line of r.lines) series.removePriceLine(line);
      r.lines = [];
      const addLine = (l: SnapshotLevel) => {
        if (l.key === "eq") {
          if (!eqNear) return;
          r.lines.push(
            series.createPriceLine({ price: l.price, color: LEVEL_COLOR.eq, lineWidth: 1, lineStyle: 3, axisLabelVisible: true, title: "50% EQ" }),
          );
          return;
        }
        const minor = l.key === "swept" || l.key === "cisd";
        r.lines.push(
          series.createPriceLine({
            price: l.price,
            color: LEVEL_COLOR[l.key] ?? "#8ea0b5",
            lineWidth: minor || l.key.startsWith("entry") ? 1 : 2,
            lineStyle: minor ? 1 : 2,
            axisLabelVisible: !minor && !l.key.startsWith("entry"),
            title: LEVEL_TITLE[l.key] ?? l.label,
          }),
        );
      };
      snapshot.levels.forEach(addLine);

      const first = candles[0].time;
      const markers: SeriesMarker<Time>[] = snapshot.markers
        .filter((m) => m.onChart && m.time >= first)
        .sort((a, b) => a.time - b.time)
        .map((m) => ({
          time: m.time as UTCTimestamp,
          position: m.position === "above" ? "aboveBar" : "belowBar",
          shape: m.role === "outcome" ? "circle" : m.position === "above" ? "arrowDown" : "arrowUp",
          color: ROLE_COLOR[m.role],
          size: compact ? 1.6 : 1.3,
          text: compact ? String(m.n) : `${m.n} ${m.label.split(" (")[0]}`,
        }));
      r.markers.setMarkers(markers);

      const frameKey = snapshot.mode ?? "snapshot";
      if (r.framedKey !== frameKey) {
        // First draw (or Live/At-alert switch): frame from just before the earliest trigger candle.
        const idx = new Map(candles.map((c, i) => [c.time, i]));
        const trigIdx = snapshot.markers
          .filter((m) => m.onChart && m.role !== "outcome")
          .map((m) => idx.get(m.time))
          .filter((i): i is number => i !== undefined);
        const from = Math.max(0, (trigIdx.length ? Math.min(...trigIdx) : 0) - 10);
        chart.timeScale().setVisibleLogicalRange({ from, to: candles.length - 1 + (compact ? 12 : 10) });
        r.framedKey = frameKey;
      } else if (prevRange && candles.length > prevCount && prevCount > 0 && prevRange.to >= prevCount - 1) {
        // Streaming: the user was at the right edge, so slide the window with the new candles; otherwise leave pan/zoom alone.
        const added = candles.length - prevCount;
        chart.timeScale().setVisibleLogicalRange({ from: prevRange.from + added, to: prevRange.to + added });
      }
    } catch (err) {
      console.error("Snapshot chart failed", err);
      setFailed("Chart could not be drawn");
    }
  }, [snapshot, ready]);

  return (
    <>
      <div ref={host} className="snap-chart" data-testid="snapshot-chart" />
      {failed && <div className="snap-error">{failed}</div>}
    </>
  );
}
