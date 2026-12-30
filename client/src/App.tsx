import { useEffect, useMemo, useRef, useState } from "react";
import { isAlertEnabledPair } from "../../src/mmxm/types";
import type { ChartPayload, CisdMode, DashboardState, Direction, Grade, Pair, PairScan, Session, Timeframe, TradePlan } from "../../src/mmxm/types";
import { PAIRS, TIMEFRAMES } from "../../src/mmxm/types";
import { fetchChart, fetchState, scanNow, sendTestTelegram } from "./api";
import { AlertHistory } from "./AlertHistory";
import { ChartPanel } from "./ChartPanel";
import { AutoTradeCard } from "./AutoTradeCard";
import { cisdLabel, px } from "./format";
import { PLAYBOOK } from "./playbook";

type CisdFilter = "both" | CisdMode;

function SetupCard({ pair, plan }: { pair: Pair; plan: TradePlan }) {
  return (
    <div className={`setup ${plan.direction}`}>
      <h3>
        {plan.direction.toUpperCase()} {plan.grade} · {cisdLabel(plan.cisdMode)}
      </h3>
      <div className="kv">
        <span>Entry {px(pair, plan.entryLow)}–{px(pair, plan.entryHigh)}</span>
        <span>SL {px(pair, plan.stop)}</span>
        <span>Partial {px(pair, plan.partial)}</span>
        <span>DOL {px(pair, plan.dol)}</span>
        <span>RR 1:{plan.rr.toFixed(2)}</span>
        <span>{plan.session}</span>
      </div>
      {plan.rejectedReason && <div className="stay">{plan.rejectedReason}</div>}
    </div>
  );
}

function PairCard({
  scan,
  active,
  onOpen,
}: {
  scan: PairScan;
  active: boolean;
  onOpen: () => void;
}) {
  return (
    <button className={`card ${active ? "active" : ""}`} onClick={onOpen}>
      <div className="card-head">
        <div className="pair">{scan.pair}</div>
        <div className="price">{px(scan.pair, scan.price)}</div>
      </div>
      <div className="sub">
        <span className={`pill ${scan.source === "LIVE" ? "live" : "demo"}`}>{scan.source}</span>{" "}
        {scan.session} · {scan.marketOpen ? "Market open" : "FX weekend / closed"}
      </div>
      <div className="sub source-label">{scan.sourceLabel}</div>
      {!isAlertEnabledPair(scan.pair) && <div className="sub smt-only">SMT only (alerts muted)</div>}
      <div className="align">
        {TIMEFRAMES.map((tf) => (
          <span key={tf} className={`pill ${scan.alignment[tf]}`}>
            {tf} {scan.alignment[tf]}
          </span>
        ))}
      </div>
      <div className="sub">5m roadblock: {scan.roadblock} — {scan.roadblockReason}</div>
      {scan.smt && (
        <div className="sub">
          SMT {scan.smt.direction} · sweep {scan.smt.sweepingPair} · lagging {scan.smt.laggingPair}
          {scan.preferLagging ? " · preferred lagging pair" : ""}
        </div>
      )}
      {scan.stayOut && <div className="stay">Stay Out / Chop</div>}
      {scan.setup && <SetupCard pair={scan.pair} plan={scan.setup} />}
      {scan.rejected && <SetupCard pair={scan.pair} plan={scan.rejected} />}
    </button>
  );
}


type FwdRow = {
  method: "option2" | "idea1";
  id: string;
  alertedAt: number;
  direction: string;
  entry: number;
  sl: number;
  tp: number;
  rr: number;
  status: string;
  filled: boolean;
  r: number | null;
  demoOrder: string | null;
};

function Idea1Section({ state }: { state: DashboardState | null }) {
  const idea1 = state?.idea1 as { dailyStopToday?: boolean; records?: unknown[] } | undefined;
  const rows = ((state?.forwardLog as FwdRow[] | undefined) ?? []).slice().reverse();
  const sum = (m: FwdRow["method"]) => {
    const xs = rows.filter((r) => r.method === m);
    const closed = xs.filter((r) => r.status === "win" || r.status === "loss");
    return {
      alerts: xs.length,
      filled: xs.filter((r) => r.filled).length,
      wins: closed.filter((r) => r.status === "win").length,
      losses: closed.filter((r) => r.status === "loss").length,
      net: closed.reduce((s, r) => s + (r.r ?? 0), 0),
    };
  };
  const t = (sec: number) => new Date(sec * 1000).toLocaleString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <div>
      <div className="sub">
        EUR/USD · 8p min SL · London + NY · 0.618 OTE limit · TP at full DOL (≥ 2.5R) · 1-loss daily stop
        {idea1?.dailyStopToday ? " · daily stop hit today" : ""}
      </div>
      {(["option2", "idea1"] as const).map((m) => {
        const s = sum(m);
        return (
          <div key={m} className="sub">
            {m === "option2" ? "Option 2" : "Idea 1"}: {s.alerts} alerts · {s.filled} filled · {s.wins}W/{s.losses}L · {s.net >= 0 ? "+" : ""}
            {s.net.toFixed(2)}R
          </div>
        );
      })}
      {rows.length === 0 ? (
        <div className="sub">No forward-test alerts yet.</div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", fontSize: 13 }}>
            <thead>
              <tr>
                <th>Time (UK)</th><th>Method</th><th>Side</th><th>Entry</th><th>SL</th><th>TP</th><th>RR</th><th>Status</th><th>R</th><th>Demo</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 100).map((r) => (
                <tr key={r.method + r.id}>
                  <td>{t(r.alertedAt)}</td>
                  <td>{r.method === "option2" ? "Option 2" : "Idea 1"}</td>
                  <td>{r.direction.toUpperCase()}</td>
                  <td>{r.entry.toFixed(5)}</td>
                  <td>{r.sl.toFixed(5)}</td>
                  <td>{r.tp.toFixed(5)}</td>
                  <td>1:{r.method === "option2" ? "2" : r.rr.toFixed(1)}</td>
                  <td>{r.status}</td>
                  <td>{r.r === null ? "" : r.r.toFixed(2)}</td>
                  <td>{r.demoOrder ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pair, setPair] = useState<Pair>("EUR/USD");
  const [tf, setTf] = useState<Timeframe>("15m");
  const [chart, setChart] = useState<ChartPayload | null>(null);
  const [playbook, setPlaybook] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pairFilter, setPairFilter] = useState<"all" | Pair>("all");
  const [dirFilter, setDirFilter] = useState<"all" | Direction>("all");
  const [gradeFilter, setGradeFilter] = useState<"all" | Grade>("all");
  const [sessionFilter, setSessionFilter] = useState<"all" | Session>("all");
  const [cisdFilter, setCisdFilter] = useState<CisdFilter>("both");
  const chartSection = useRef<HTMLElement>(null);
  // /?alert=<id> (Telegram link) opens that alert's live annotated chart in Alert history.
  const deepLinkId = useMemo(() => new URLSearchParams(window.location.search).get("alert"), []);

  const load = async () => {
    try {
      const next = await fetchState();
      setState(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Desk unavailable");
    }
  };

  useEffect(() => {
    load();
    const id = setInterval(load, 8000);
    return () => clearInterval(id);
  }, []);

  const [chartError, setChartError] = useState<string | null>(null);

  useEffect(() => {
    // Ignore responses from requests that are no longer for the selected pair/timeframe,
    // so a slow earlier request can never overwrite the chart the user just picked.
    let cancelled = false;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const loadChart = () => {
      fetchChart(pair, tf)
        .then((next) => {
          if (cancelled) return;
          setChart(next);
          setChartError(null);
        })
        .catch(() => {
          if (cancelled) return;
          attempt += 1;
          if (attempt <= 5) {
            retry = setTimeout(loadChart, 1500 * attempt);
          } else {
            setChartError("Chart for " + pair + " " + tf + " is unavailable right now. Retrying...");
            retry = setTimeout(loadChart, 8000);
          }
        });
    };
    loadChart();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
    };
  }, [pair, tf, state?.generatedAt]);

  // Only hand the chart panel data that belongs to the current selection.
  const visibleChart = chart && chart.pair === pair && chart.timeframe === tf ? chart : null;

  const signals = useMemo(() => {
    const rows = state?.signals ?? [];
    return rows.filter((s) => {
      if (pairFilter !== "all" && s.pair !== pairFilter) return false;
      if (dirFilter !== "all" && s.direction !== dirFilter) return false;
      if (gradeFilter !== "all" && s.grade !== gradeFilter) return false;
      if (sessionFilter !== "all" && s.session !== sessionFilter) return false;
      if (cisdFilter === "early_smt" && s.cisdMode !== "early_smt") return false;
      if (cisdFilter === "structural" && s.cisdMode !== "structural") return false;
      return true;
    });
  }, [state, pairFilter, dirFilter, gradeFilter, sessionFilter, cisdFilter]);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <h1>MMXM Buy/Sell Desk</h1>
          <p>Shaun Smith · pure Market Maker Model · no outside indicators</p>
        </div>
        <div className="actions">
          <button
            className="btn primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                setState(await scanNow());
              } finally {
                setBusy(false);
              }
            }}
          >
            Scan Now
          </button>
          <button
            className="btn"
            onClick={async () => {
              const result = await sendTestTelegram();
              alert(
                result.telegram === "skipped"
                  ? "Test alert logged. Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to send it to Telegram."
                  : `Test alert ${result.telegram}.`,
              );
            }}
          >
            Send Test Telegram Alert
          </button>
          <button className="btn" onClick={() => setPlaybook(true)}>
            Playbook
          </button>
        </div>
      </header>

      {state?.demoBanner && <div className="banner">{state.demoBanner}</div>}
      {error && <div className="banner">{error}</div>}

      <div className="meta-row">
        <span className="pill">{state?.londonTime ?? "Loading London clock…"}</span>
        <span className="pill">{state?.session ?? "Session"}</span>
        <span className={`pill ${state?.oandaConfigured ? "live" : "demo"}`}>
          OANDA {state?.oandaConfigured ? "configured" : "not set"}
        </span>
        <span className={`pill ${state?.telegramConfigured ? "live" : "demo"}`}>
          Telegram {state?.telegramConfigured ? "configured" : "in-app only"}
        </span>
      </div>

      <AutoTradeCard />

      <div className="grid">
        {(state?.pairs ?? []).map((scan) => (
          <PairCard
            key={scan.pair}
            scan={scan}
            active={pair === scan.pair}
            onOpen={() => {
              setPair(scan.pair);
              if (window.matchMedia("(max-width: 859px)").matches) {
                chartSection.current?.scrollIntoView({ behavior: "smooth", block: "start" });
              }
            }}
          />
        ))}
      </div>

      <section className="section" ref={chartSection} id="chart">
        <h2>Interactive chart</h2>
        <div className="tf-row">
          {TIMEFRAMES.map((item) => (
            <button key={item} className={`btn ${tf === item ? "active" : ""}`} onClick={() => setTf(item)}>
              {item}
            </button>
          ))}
        </div>
        {chartError && !visibleChart && <div className="banner">{chartError}</div>}
        <ChartPanel chart={visibleChart} />
      </section>

      <section className="section">
        <h2>Signal feed</h2>
        <div className="filters">
          <select value={pairFilter} onChange={(e) => setPairFilter(e.target.value as "all" | Pair)}>
            <option value="all">All pairs</option>
            {PAIRS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <select value={dirFilter} onChange={(e) => setDirFilter(e.target.value as "all" | Direction)}>
            <option value="all">Buy & Sell</option>
            <option value="buy">Buy</option>
            <option value="sell">Sell</option>
          </select>
          <select value={gradeFilter} onChange={(e) => setGradeFilter(e.target.value as "all" | Grade)}>
            <option value="all">All grades</option>
            <option value="A">A</option>
            <option value="A+">A+</option>
            <option value="A++">A++</option>
          </select>
          <select value={sessionFilter} onChange={(e) => setSessionFilter(e.target.value as "all" | Session)}>
            <option value="all">All sessions</option>
            <option>Asia</option>
            <option>London</option>
            <option>New York</option>
            <option>London/NY Overlap</option>
          </select>
          <select value={cisdFilter} onChange={(e) => setCisdFilter(e.target.value as CisdFilter)}>
            <option value="both">Both CISD modes</option>
            <option value="early_smt">Early SMT CISD (Vid 10)</option>
            <option value="structural">Structural CISD (Vid 4)</option>
          </select>
        </div>
        <div className="feed">
          {signals.length === 0 && <div className="feed-item">No setups match the current filters.</div>}
          {signals.map((plan) => (
            <div key={plan.id} className="feed-item">
              <strong>
                {plan.pair} {plan.direction.toUpperCase()} {plan.grade}
              </strong>
              <div className="sub">
                {cisdLabel(plan.cisdMode)} · {plan.session} · RR 1:{plan.rr.toFixed(2)}
                {plan.rrOk ? "" : " · flagged under 1:2"}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="section">
        <h2>Idea 1 (demo forward test)</h2>
        <Idea1Section state={state} />
      </section>

      <section className="section">
        <h2>Alert history</h2>
        <AlertHistory alerts={state?.alerts ?? []} deepLinkId={deepLinkId} />
      </section>

      {playbook && (
        <div className="drawer-backdrop" onClick={() => setPlaybook(false)}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <button className="btn" onClick={() => setPlaybook(false)}>
              Close
            </button>
            <h2>MMXM playbook</h2>
            {PLAYBOOK.map((section) => (
              <div key={section.title}>
                <h3>{section.title}</h3>
                <ul>
                  {section.items.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ))}
          </aside>
        </div>
      )}
    </div>
  );
}
