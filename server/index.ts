import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAIRS, TIMEFRAMES, type Grade, type Pair, type Timeframe } from "../src/mmxm/types";
import { backscanWindow, evaluatePostAlertOutcome } from "../src/mmxm/backscan";
import { fetchOandaHistoryPage, loadOandaHistoryWindow, oandaConfigured } from "./feeds";
import { getAlertSnapshot, getChart, getState, HistoricalTestError, runScan, sendTestAlert, startPolling } from "./scanner";
import { getAutoTradeStatus, setAutoTradeEnabled, testAutoTradeConnection } from "./metaapi";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 8787);

app.use(express.json());

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "mmxm-alert-dashboard" });
});

app.get("/api/state", async (_req, res) => {
  const current = getState() ?? (await runScan());
  res.json(current);
});

app.post("/api/scan", async (_req, res) => {
  const next = await runScan();
  res.json(next);
});

app.get("/api/chart", (req, res) => {
  const pair = String(req.query.pair || "") as Pair;
  const timeframe = String(req.query.tf || "15m") as Timeframe;
  if (!PAIRS.includes(pair) || !TIMEFRAMES.includes(timeframe)) {
    res.status(400).json({ error: "Unknown pair or timeframe" });
    return;
  }
  const chart = getChart(pair, timeframe);
  if (!chart) {
    res.status(503).json({ error: "Scanner warming up" });
    return;
  }
  res.json(chart);
});

app.get("/api/alerts/snapshot", (req, res) => {
  const mode = req.query.mode === "snapshot" ? "snapshot" : "live";
  const snapshot = getAlertSnapshot(String(req.query.id || ""), mode);
  if (!snapshot) {
    res.status(404).json({ error: "No snapshot for this alert" });
    return;
  }
  res.json(snapshot);
});

app.get("/api/backscan", async (req, res) => {
  if (!oandaConfigured()) {
    res.status(503).json({ error: "OANDA is not configured" });
    return;
  }
  const toSec = Number(req.query.to) > 0 ? Math.floor(Number(req.query.to)) : Math.floor(Date.now() / 1000);
  const bars = Math.min(5000, Math.max(600, Number(req.query.bars) || 4320));
  const rawGrades = String(req.query.grades || "A,A+,A++")
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is Grade => s === "A" || s === "A+" || s === "A++");
  const grades: Grade[] = rawGrades.length ? rawGrades : ["A", "A+", "A++"];
  try {
    const books = await loadOandaHistoryWindow(["EUR/USD", "GBP/USD"], toSec, bars);
    const result = backscanWindow(books, { grades, deadlineMs: Date.now() + 25_000 });
    if (result.found) {
      const { plan, atSec } = result.found;
      const forwardEnd = Math.min(Math.floor(Date.now() / 1000), atSec + 12 * 3600);
      const forwardAll = await fetchOandaHistoryPage(plan.pair, "1m", 720, forwardEnd);
      const postCandles = forwardAll.filter((c) => c.time > atSec);
      const outcome = evaluatePostAlertOutcome(plan, postCandles);
      res.json({ ...result, outcome, postCandles });
      return;
    }
    res.json({ ...result, outcome: null, postCandles: [] });
  } catch (err) {
    console.error("backscan failed", err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Backscan failed" });
  }
});

app.post("/api/telegram/test", async (_req, res) => {
  try {
    const record = await sendTestAlert();
    const { snapshot: _snapshot, ...rest } = record;
    res.json(rest);
  } catch (err) {
    console.error("test alert failed", err);
    if (err instanceof HistoricalTestError) {
      res.status(err.detail.timedOut ? 504 : 404).json({ error: err.message, ...err.detail });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : "Test alert failed" });
  }
});

// Demo auto-trade status + kill switch. Never returns METAAPI_TOKEN.
app.get("/api/autotrade", async (_req, res) => {
  res.json(await getAutoTradeStatus());
});

app.post("/api/autotrade/toggle", async (req, res) => {
  const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
  if (typeof enabled !== "boolean") {
    res.status(400).json({ error: "Body must be { enabled: boolean }" });
    return;
  }
  setAutoTradeEnabled(enabled);
  res.json(await getAutoTradeStatus());
});

// Read-only: checks the MetaApi connection, demo lock, balance and EURUSD symbol. Never places an order.
app.post("/api/autotrade/test-connection", async (_req, res) => {
  res.json(await testAutoTradeConnection());
});

const dist = path.resolve(__dirname, "../dist");
app.use(express.static(dist));
app.use((req, res, next) => {
  if (req.path.startsWith("/api")) return next();
  res.sendFile(path.join(dist, "index.html"), (err) => {
    if (err) next();
  });
});

startPolling();
app.listen(port, "0.0.0.0", () => {
  console.log(`MMXM desk listening on http://127.0.0.1:${port}`);
});
