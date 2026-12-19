import { useEffect, useRef } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import { decimals, sanitizeCandles } from "../../src/mmxm/candles";
import type { ChartPayload, Pair } from "../../src/mmxm/types";
import { px } from "./format";

export function ChartPanel({ chart }: { chart: ChartPayload | null }) {
  const host = useRef<HTMLDivElement>(null);
  const api = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lines = useRef<IPriceLine[]>([]);

  useEffect(() => {
    if (!host.current || api.current) return;
    const instance = createChart(host.current, {
      layout: {
        background: { type: ColorType.Solid, color: "#0b1016" },
        textColor: "#9fb0c3",
        fontFamily: "IBM Plex Sans, sans-serif",
      },
      grid: {
        vertLines: { color: "#17202b" },
        horzLines: { color: "#17202b" },
      },
      rightPriceScale: { borderColor: "#223044" },
      timeScale: { borderColor: "#223044", timeVisible: true, secondsVisible: false },
      autoSize: true,
    });
    const candles = instance.addSeries(CandlestickSeries, {
      upColor: "#3dd68c",
      downColor: "#ff6b7a",
      borderVisible: false,
      wickUpColor: "#3dd68c",
      wickDownColor: "#ff6b7a",
    });
    api.current = instance;
    series.current = candles;
    return () => {
      instance.remove();
      api.current = null;
      series.current = null;
      lines.current = [];
    };
  }, []);

  useEffect(() => {
    if (!chart || !series.current || !api.current) return;
    const clean = sanitizeCandles(chart.candles);
    try {
      series.current.setData(
        clean.map((c) => ({
          time: c.time as UTCTimestamp,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        })),
      );
    } catch (err) {
      console.error("Chart data rejected", err);
      return;
    }

    const places = decimals(chart.pair);
    series.current.applyOptions({
      priceFormat: {
        type: "price",
        precision: places,
        minMove: Number((10 ** -places).toFixed(places)),
      },
    });

    for (const line of lines.current) series.current.removePriceLine(line);
    lines.current = [];

    const compact = (host.current?.clientWidth ?? 800) < 520;
    const add = (price: number, color: string, title: string) => {
      if (!series.current) return;
      lines.current.push(
        series.current.createPriceLine({
          price,
          color,
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: !compact,
          title: compact ? "" : title,
        }),
      );
    };

    const state = chart.state;
    const recent = state.swings
      .filter((s) => s.time >= state.lastTime - 60 * 60 * 36)
      .slice(compact ? -3 : -6);
    for (const swing of recent) {
      add(swing.price, swing.range === "ERL" ? "#f0c14b" : "#6ea8ff", `${swing.range} ${swing.kind}`);
    }
    for (const gap of state.fvgs.slice(compact ? -1 : -2)) {
      add(gap.top, gap.inverted ? "#c084fc" : "#34d399", gap.inverted ? "iFVG" : "FVG");
      add(gap.bottom, gap.inverted ? "#c084fc" : "#34d399", gap.inverted ? "iFVG" : "FVG");
    }
    if (state.equilibrium) {
      add(state.equilibrium.eq, "#d7dee8", "50% EQ");
      add(state.equilibrium.high, "#8ea0b5", "Leg 1");
      add(state.equilibrium.low, "#8ea0b5", "Leg 0");
    }
    if (state.cisd) add(state.cisd.level, "#ff9f43", "CISD");
    if (state.earlySmtCisd) add(state.earlySmtCisd.level, "#c084fc", "Early SMT CISD");
    if (state.structuralCisd) add(state.structuralCisd.level, "#38bdf8", "Structural CISD");
    if (chart.setup) {
      add(chart.setup.entry, "#3dd68c", "Entry");
      add(chart.setup.stop, "#ff6b7a", "Protected SL");
      add(chart.setup.partial, "#f0c14b", "Partial");
      add(chart.setup.dol, "#e8eef6", "DOL");
    }
    // On lower timeframes, fitContent squeezes thousands of 1m bars into a phone-width
    // smear. Show the most recent stretch instead so individual candles are readable.
    const maxBars = chart.timeframe === "1m" ? 150 : chart.timeframe === "5m" ? 220 : 0;
    if (maxBars && clean.length > maxBars) {
      api.current.timeScale().setVisibleLogicalRange({
        from: clean.length - maxBars,
        to: clean.length + 3,
      });
    } else {
      api.current.timeScale().fitContent();
    }
  }, [chart]);

  return (
    <div className="chart-wrap">
      <div className="chart-meta">
        {chart ? (
          <>
            <strong>
              {chart.pair} · {chart.timeframe}
            </strong>
            <span>{chart.source}</span>
            {chart.state.equilibrium && (
              <span>
                EQ {px(chart.pair as Pair, chart.state.equilibrium.eq)} · {chart.state.equilibrium.zone}
              </span>
            )}
          </>
        ) : (
          <span>Loading MMXM chart…</span>
        )}
      </div>
      <div ref={host} className="chart-host" />
      {chart && (
        <>
          <div className="level-key">
            {chart.state.equilibrium && (
              <span>50% EQ {px(chart.pair, chart.state.equilibrium.eq)}</span>
            )}
            {chart.state.cisd && <span>CISD {px(chart.pair, chart.state.cisd.level)}</span>}
            {chart.state.earlySmtCisd && (
              <span>Early SMT {px(chart.pair, chart.state.earlySmtCisd.level)}</span>
            )}
            {chart.state.structuralCisd && (
              <span>Structural {px(chart.pair, chart.state.structuralCisd.level)}</span>
            )}
            {chart.setup && (
              <>
                <span>Entry {px(chart.pair, chart.setup.entry)}</span>
                <span>SL {px(chart.pair, chart.setup.stop)}</span>
                <span>Partial {px(chart.pair, chart.setup.partial)}</span>
                <span>DOL {px(chart.pair, chart.setup.dol)}</span>
              </>
            )}
          </div>
          <div className="overlay-legend">
            <span>ERL gold</span>
            <span>IRL blue</span>
            <span>FVG {chart.state.fvgs.filter((g) => !g.inverted).length}</span>
            <span>iFVG {chart.state.fvgs.filter((g) => g.inverted).length}</span>
            {chart.state.turtleSoup && <span>Turtle Soup {chart.state.turtleSoup.direction}</span>}
            {chart.state.mss && <span>MSS {chart.state.mss.direction} (internal only)</span>}
          </div>
        </>
      )}
    </div>
  );
}
