import { useEffect, useRef, useState } from "react";
import { buildReasons, londonStamp } from "../../src/mmxm/snapshot";
import type { AlertRecord, AlertSnapshot } from "../../src/mmxm/types";
import { fetchAlertSnapshot } from "./api";
import { cisdLabel, px } from "./format";
import { LEVEL_COLOR, ROLE_COLOR, SnapshotChart } from "./SnapshotChart";

function LevelChips({ alert, snapshot }: { alert: AlertRecord; snapshot: AlertSnapshot | null }) {
  const plan = alert.setup;
  if (!plan) return null;
  const pair = alert.pair;
  const items: [string, string, string][] = [
    ["Entry zone", `${px(pair, plan.entryLow)} – ${px(pair, plan.entryHigh)}`, "#8ea0b5"],
    ["Protected SL", px(pair, plan.stop), LEVEL_COLOR.sl],
    ["Partial TP (TP1)", px(pair, plan.partial), LEVEL_COLOR.partial],
    ["DOL runner (TP2)", px(pair, plan.dol), LEVEL_COLOR.runner],
  ];
  if (snapshot) {
    const eq = snapshot.levels.find((l) => l.key === "eq");
    if (eq) items.push([eq.label, px(pair, eq.price), LEVEL_COLOR.eq]);
    const swept = snapshot.levels.find((l) => l.key === "swept");
    const cisd = snapshot.levels.find((l) => l.key === "cisd");
    if (swept) items.push([swept.label, px(pair, swept.price), LEVEL_COLOR.swept]);
    if (cisd) items.push([cisd.label, px(pair, cisd.price), LEVEL_COLOR.cisd]);
  }
  return (
    <div className="lvl-grid">
      {items.map(([label, value, color]) => (
        <div key={label} className="lvl" style={{ borderLeftColor: color }}>
          <span>{label}</span>
          <strong>{value}</strong>
        </div>
      ))}
    </div>
  );
}

function Validations({ snapshot }: { snapshot: AlertSnapshot }) {
  const list = snapshot.validations ?? [];
  if (!list.length) return null;
  return (
    <div className="validations" aria-label="Validation checks">
      {list.map((v) => (
        <div key={v.key} className={"vbadge " + (v.ok ? "ok" : "bad") + " " + v.key} title={v.detail}>
          <span className="vmark">{v.ok ? "✓" : "✗"}</span>
          <span>{v.label}</span>
        </div>
      ))}
    </div>
  );
}

function Timeline({ snapshot }: { snapshot: AlertSnapshot }) {
  const pair = snapshot.pair;
  return (
    <ol className="timeline" aria-label="Trigger candle timeline">
      {snapshot.markers.map((m) => (
        <li key={m.n}>
          <span className="badge" style={{ background: ROLE_COLOR[m.role] }}>
            {m.n}
          </span>
          <div className="tl-body">
            <div className="tl-head">
              <strong>{m.label}</strong>
              <span className="tl-meta">
                {londonStamp(m.time)} London · {px(pair, m.price)}
                {m.onChart ? "" : " · before chart window"}
              </span>
            </div>
            <div className="tl-detail">{m.detail}</div>
          </div>
        </li>
      ))}
      {snapshot.zones.map((z) => (
        <li key={z.key}>
          <span className="badge zone" style={{ borderColor: z.key === "entry_fvg" ? (snapshot.direction === "buy" ? "#3dd68c" : "#ff6b7a") : "#ff9f43" }}>
            ▭
          </span>
          <div className="tl-body">
            <div className="tl-head">
              <strong>{z.label} (shaded box)</strong>
              <span className="tl-meta">
                {px(pair, z.bottom)} – {px(pair, z.top)}
              </span>
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

function WhyCard({ alert, snapshot }: { alert: AlertRecord; snapshot: AlertSnapshot | null }) {
  const plan = alert.setup;
  if (!plan) return null;
  const reasons = snapshot?.reasons ?? buildReasons(plan);
  const side = plan.direction === "buy" ? "BUY" : "SELL";
  return (
    <div className={`why ${plan.direction}`}>
      <h4>Why this is a {side}</h4>
      <ul>
        {reasons.map((r) => (
          <li key={r.title}>
            <strong>{r.title}</strong>
            <span>{r.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AlertDetail({ alert }: { alert: AlertRecord }) {
  const [snapshot, setSnapshot] = useState<AlertSnapshot | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "none" | "error">(
    alert.hasSnapshot || alert.snapshot ? "loading" : "none",
  );

  useEffect(() => {
    if (alert.snapshot) {
      setSnapshot(alert.snapshot);
      setStatus("ready");
      return;
    }
    if (!alert.hasSnapshot) {
      setStatus("none");
      return;
    }
    let live = true;
    setStatus("loading");
    fetchAlertSnapshot(alert.id)
      .then((s) => {
        if (!live) return;
        setSnapshot(s);
        setStatus("ready");
      })
      .catch(() => live && setStatus("error"));
    return () => {
      live = false;
    };
  }, [alert.id, alert.hasSnapshot, alert.snapshot]);

  const plan = alert.setup;
  return (
    <div className="alert-detail">
      {status === "loading" && <div className="snap-note">Loading annotated chart…</div>}
      {status === "error" && <div className="snap-note">Could not load the chart snapshot. Try again shortly.</div>}
      {status === "none" && (
        <div className="snap-note">
          {plan
            ? "This alert was sent before chart snapshots were captured, so there is no annotated chart. The reasons below are rebuilt from the saved trade plan."
            : "Manual test alert — no trade was implied, so there is no chart."}
        </div>
      )}
      {(alert.telegram === "test" || alert.id.startsWith("test-")) && plan && (
        <div className="snap-note test-note">
          {alert.testKind === "oanda-history"
            ? `🧪 Historical OANDA test alert — real past setup from ${londonStamp(alert.occurredAt ?? alert.createdAt)} London, no live trade implied.`
            : "🧪 Test alert — annotated replay sample setup so you can inspect the chart and breakdown. No trade implied."}
        </div>
      )}
      {snapshot && status === "ready" && (
        <>
          <div className="snap-head">
            <strong>
              {snapshot.pair} · {snapshot.timeframe} execution chart
            </strong>
            <span>Captured {londonStamp(snapshot.capturedAt)} London</span>
          </div>
          {snapshot.htfContext.length > 0 && (
            <div className="snap-htf">
              {snapshot.htfContext.map((c) => (
                <span key={c}>{c}</span>
              ))}
            </div>
          )}
          <Validations snapshot={snapshot} />
          <SnapshotChart snapshot={snapshot} />
          <Timeline snapshot={snapshot} />
        </>
      )}
      <LevelChips alert={alert} snapshot={snapshot} />
      <WhyCard alert={alert} snapshot={snapshot} />
      <details className="raw">
        <summary>Telegram message</summary>
        <pre>{alert.message}</pre>
      </details>
    </div>
  );
}

export function AlertHistory({ alerts }: { alerts: AlertRecord[] }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const auto = useRef(false);

  // Open the newest verified alert once so its chart is visible without hunting for it.
  useEffect(() => {
    if (auto.current || alerts.length === 0) return;
    auto.current = true;
    const newest = alerts.find((a) => a.setup);
    if (newest) setOpenId(newest.id);
  }, [alerts]);

  if (alerts.length === 0) return <div className="feed-item">No alerts yet.</div>;
  return (
    <div className="feed">
      {alerts.map((alert) => {
        const verified = Boolean(alert.setup);
        const isTest = alert.telegram === "test" || alert.id.startsWith("test-");
        const open = openId === alert.id;
        const plan = alert.setup;
        return (
          <div key={alert.id} className={`feed-item alert-item ${verified ? alert.direction : "test"} ${open ? "open" : ""}`} data-testid="alert-item">
            <button
              type="button"
              className="alert-toggle"
              aria-expanded={open}
              onClick={() => setOpenId(open ? null : alert.id)}
            >
              <span className="alert-title">
                <strong>
                  {alert.pair}
                  {verified ? ` ${alert.direction.toUpperCase()} ${alert.grade}` : " · test alert"}
                  {isTest && verified &&
                    (alert.testKind === "oanda-history" ? (
                      <span className="test-badge" title="Test alert built from a real past OANDA setup — no live trade implied">TEST · REAL OANDA HISTORY</span>
                    ) : (
                      <span className="test-badge" title="Test alert built from a replay sample setup — no trade implied">TEST</span>
                    ))}
                </strong>
                <span className="sub">
                  {londonStamp(alert.createdAt)} London · {alert.telegram}
                  {plan ? ` · ${cisdLabel(plan.cisdMode)} · RR 1:${plan.rr.toFixed(2)}` : ""}
                </span>
              </span>
              <span className="alert-cta">{open ? "Hide" : verified ? "View chart" : "Details"}</span>
            </button>
            {open && <AlertDetail alert={alert} />}
          </div>
        );
      })}
    </div>
  );
}
