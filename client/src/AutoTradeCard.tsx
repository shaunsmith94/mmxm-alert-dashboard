import { useCallback, useEffect, useState } from "react";

interface Execution {
  at: string;
  pair: string;
  direction: string;
  action: string;
  volume: number | null;
  entry: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  status: string;
  reason: string;
}

interface AutoTradeStatus {
  configured: boolean;
  enabled: boolean;
  demoOnly: boolean;
  riskPct: number;
  limitExpiryMin: number;
  pairs: string[];
  accountSummary: {
    type: string | null;
    server: string | null;
    currency: string | null;
    balance: number | null;
    equity: number | null;
    isDemo: boolean;
    eurusdSymbol: string | null;
  } | null;
  recentExecutions: Execution[];
}

function londonTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

export function AutoTradeCard() {
  const [status, setStatus] = useState<AutoTradeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/autotrade");
      if (res.ok) setStatus(await res.json());
    } catch {
      /* ignore transient errors */
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [load]);

  const toggle = async () => {
    if (!status) return;
    const next = !status.enabled;
    if (next && !window.confirm("Turn ON demo auto-trade? New EUR/USD alerts will place demo MT5 orders automatically.")) return;
    setBusy(true);
    try {
      const res = await fetch("/api/autotrade/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      if (res.ok) setStatus(await res.json());
    } finally {
      setBusy(false);
    }
  };

  const testConnection = async () => {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch("/api/autotrade/test-connection", { method: "POST" });
      const r = await res.json();
      if (!r.configured) setNote("Not connected (add MetaApi keys)");
      else if (!r.ok) setNote("Connection failed: " + (r.error ?? "unknown error"));
      else {
        const a = r.accountSummary;
        setNote(
          `Connected: ${a?.server ?? "?"} · ${a?.isDemo ? "DEMO" : "NOT DEMO"} · balance ${a?.balance ?? "?"} ${a?.currency ?? ""} · EUR/USD symbol ${a?.eurusdSymbol ?? "not found"}` +
            (r.demoAllowed ? "" : " · demo-only lock will refuse orders"),
        );
      }
      await load();
    } catch {
      setNote("Connection check failed");
    } finally {
      setBusy(false);
    }
  };

  const acct = status?.accountSummary;
  return (
    <section className="section autotrade">
      <div className="autotrade-head">
        <h2>Demo Auto-Trade (MT5)</h2>
        <span className={`pill ${status?.enabled && status?.configured ? "live" : "demo"}`}>
          {!status ? "…" : !status.configured ? "Not connected" : status.enabled ? "ON" : "OFF"}
        </span>
      </div>
      {status && !status.configured && <div className="sub">Not connected (add MetaApi keys)</div>}
      <div className="sub">
        Option 2: 1H 50% EQ rebalance + 15m Turtle Soup · London and New York only · Asia skipped (22:00–08:00 London) · fixed 1:2 TP · limit expiry {status?.limitExpiryMin ?? 30} min
      </div>
      <div className="sub">
        Idea 1: session-open sweep + 5m/15m CISD · 0.618 OTE limit · TP full DOL (min 2.5R) · 8 pip min SL · London 07:30–10:30 &amp; NY 13:30–15:30 UTC · order open until window ends
      </div>
      <div className="sub">
        Portfolio: 1 EUR/USD position at a time (other pending order cancelled on fill) · daily stop after 1 loss halts both methods
      </div>
      {status && (
        <div className="sub">
          {status.pairs.join(", ")} only · {status.riskPct}% risk per trade ·{" "}
          {status.demoOnly ? "demo-only lock ON" : "demo-only lock OFF"}
        </div>
      )}
      {acct && (
        <div className="sub">
          {acct.server ?? "?"} · {acct.isDemo ? "DEMO account" : "NOT a demo account"} · balance {acct.balance ?? "?"} {acct.currency ?? ""}
          {acct.eurusdSymbol ? ` · ${acct.eurusdSymbol}` : ""}
        </div>
      )}
      <div className="autotrade-actions">
        <button className={`btn ${status?.enabled ? "danger" : "primary"}`} disabled={!status || busy} onClick={toggle}>
          {status?.enabled ? "Turn Auto-Trade OFF (kill switch)" : "Turn Auto-Trade ON"}
        </button>
        <button className="btn" disabled={busy} onClick={testConnection}>
          Test Connection
        </button>
      </div>
      {note && <div className="sub">{note}</div>}
      {status && status.recentExecutions.length > 0 && (
        <div className="autotrade-log">
          {status.recentExecutions.slice(0, 5).map((e, i) => (
            <div key={i} className="sub">
              {londonTime(e.at)} · {e.pair} {e.direction.toUpperCase()} · <b>{e.status}</b>
              {e.volume ? ` · ${e.volume} lots @ ${e.entry} · SL ${e.stopLoss} · TP ${e.takeProfit}` : ""} · {e.reason}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
