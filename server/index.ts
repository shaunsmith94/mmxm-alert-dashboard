import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAIRS, TIMEFRAMES, type Pair, type Timeframe } from "../src/mmxm/types";
import fs from "node:fs";
import { handleMarkupRequest } from "./mt5";
import { getAlertSnapshot, getChart, getMt5Context, getState, HistoricalTestError, runScan, sendTestAlert, startPolling } from "./scanner";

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

// Read-only MT5 Desktop markup feed + the Expert Advisor source (no trading, draws chart objects only).
app.get("/api/mt5/markup", async (req, res) => {
  try {
    if (!getState()) await runScan();
    const out = handleMarkupRequest(req.query as Record<string, unknown>, getMt5Context());
    res.status(out.status).set("Cache-Control", "no-store").type(out.contentType).send(out.body);
  } catch (err) {
    console.error("mt5 markup failed", err);
    res.status(500).type("text/plain").send("ERR|Markup unavailable\n");
  }
});

const MQ5_FILE = path.resolve(__dirname, "../mt5/MMXM_Dashboard_Markup.mq5");
app.get("/api/mt5/MMXM_Dashboard_Markup.mq5", (_req, res) => {
  fs.readFile(MQ5_FILE, "utf8", (err, source) => {
    if (err) {
      res.status(404).json({ error: "MQ5 file not found" });
      return;
    }
    res
      .set("Cache-Control", "no-cache")
      .set("Content-Disposition", 'attachment; filename="MMXM_Dashboard_Markup.mq5"')
      .type("text/plain; charset=utf-8")
      .send(source);
  });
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
