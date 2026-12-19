import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  type AutoscaleInfo,
  type IChartApi,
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
  displacement: "#a78bfa",
  fvg_inversion: "#f9a8d4",
  entry: "#e8eef6",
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

export function SnapshotChart({ snapshot }: { snapshot: AlertSnapshot }) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const candles = sanitizeCandles(snapshot.candles);
    if (candles.length < 2) {
      setFailed("Snapshot has no usable candles");
      return;
    }
    setFailed(null);
    let chart: IChartApi | null = null;
    try {
      const compact = el.clientWidth < 520;
      chart = createChart(el, {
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
        priceFormat: { type: "price", ...decimalsFor(snapshot) },
        lastValueVisible: false,
        priceLineVisible: false,
      });
      series.setData(
        candles.map((c) => ({
          time: c.time as UTCTimestamp,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        })),
      );

      // Keep every trade level on screen (the DOL runner only when it is reasonably close).
      const lo = Math.min(...candles.map((c) => c.low));
      const hi = Math.max(...candles.map((c) => c.high));
      const span = Math.max(hi - lo, 1e-9);
      const baseScale = snapshot.levels.filter(
        (l) => ["sl", "partial", "entry_high", "entry_low"].includes(l.key) || (l.key === "runner" && Math.abs(l.price - (hi + lo) / 2) <= span * 2.2),
      );
      // 50% EQ joins the scale only when it is near/inside the setup's range, so it never squashes the candles.
      const sp = [lo, hi, ...baseScale.map((l) => l.price)];
      const rLo = Math.min(...sp);
      const rHi = Math.max(...sp);
      const pad = (rHi - rLo) * 0.15;
      const eqLevel = snapshot.levels.find((l) => l.key === "eq");
      // The current-leg 50% EQ always sits inside the 1m range; an older 1H-range EQ only joins when near.
      const eqNear = Boolean(
        eqLevel && (eqLevel.scope === "leg" || (eqLevel.price >= rLo - pad && eqLevel.price <= rHi + pad)),
      );
      const inScale = eqNear && eqLevel ? [...baseScale, eqLevel] : baseScale;
      series.applyOptions({
        autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
          const base = original();
          if (!base || !base.priceRange) return base;
          const prices = inScale.map((l) => l.price);
          return {
            priceRange: {
              minValue: Math.min(base.priceRange.minValue, ...prices),
              maxValue: Math.max(base.priceRange.maxValue, ...prices),
            },
            margins: base.margins,
          };
        },
      });

      series.attachPrimitive(new ZonesPrimitive(snapshot.zones, snapshot.direction));

      const addLine = (l: SnapshotLevel) => {
        if (l.key === "eq") {
          if (!eqNear) return;
          series.createPriceLine({
            price: l.price,
            color: LEVEL_COLOR.eq,
            lineWidth: 1,
            lineStyle: 3,
            axisLabelVisible: true,
            title: "50% EQ",
          });
          return;
        }
        const minor = l.key === "swept" || l.key === "cisd";
        series.createPriceLine({
          price: l.price,
          color: LEVEL_COLOR[l.key] ?? "#8ea0b5",
          lineWidth: minor || l.key.startsWith("entry") ? 1 : 2,
          lineStyle: minor ? 1 : 2,
          axisLabelVisible: !minor && !l.key.startsWith("entry"),
          title: LEVEL_TITLE[l.key] ?? l.label,
        });
      };
      snapshot.levels.forEach(addLine);

      const first = candles[0].time;
      const markers: SeriesMarker<Time>[] = snapshot.markers
        .filter((m) => m.onChart && m.time >= first)
        .sort((a, b) => a.time - b.time)
        .map((m) => ({
          time: m.time as UTCTimestamp,
          position: m.position === "above" ? "aboveBar" : "belowBar",
          shape: m.position === "above" ? "arrowDown" : "arrowUp",
          color: ROLE_COLOR[m.role],
          size: compact ? 1.6 : 1.3,
          text: compact ? String(m.n) : `${m.n} ${m.label.split(" (")[0]}`,
        }));
      createSeriesMarkers(series, markers);
      // Frame from just before the earliest trigger candle to the alert candle, so the trade
      // fills the screen instead of the whole stored window.
      const idx = new Map(candles.map((c, i) => [c.time, i]));
      const trigIdx = snapshot.markers
        .filter((m) => m.onChart)
        .map((m) => idx.get(m.time))
        .filter((i): i is number => i !== undefined);
      const from = Math.max(0, (trigIdx.length ? Math.min(...trigIdx) : 0) - 10);
      chart.timeScale().setVisibleLogicalRange({
        from,
        to: candles.length - 1 + (compact ? 12 : 10),
      });
    } catch (err) {
      console.error("Snapshot chart failed", err);
      setFailed("Chart could not be drawn");
    }
    return () => {
      chart?.remove();
    };
  }, [snapshot]);

  return (
    <>
      <div ref={host} className="snap-chart" data-testid="snapshot-chart" />
      {failed && <div className="snap-error">{failed}</div>}
    </>
  );
}
