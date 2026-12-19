import type { AlertSnapshot, ChartPayload, DashboardState, Pair, Timeframe } from "../../src/mmxm/types";

export async function fetchState(): Promise<DashboardState> {
  const res = await fetch("/api/state");
  if (!res.ok) throw new Error("Failed to load desk state");
  return res.json();
}

export async function scanNow(): Promise<DashboardState> {
  const res = await fetch("/api/scan", { method: "POST" });
  if (!res.ok) throw new Error("Scan failed");
  return res.json();
}

export async function fetchChart(pair: Pair, tf: Timeframe): Promise<ChartPayload> {
  const res = await fetch(`/api/chart?pair=${encodeURIComponent(pair)}&tf=${encodeURIComponent(tf)}`);
  if (!res.ok) throw new Error("Chart unavailable");
  return res.json();
}

export async function sendTestTelegram(): Promise<{ telegram: string; message: string }> {
  const res = await fetch("/api/telegram/test", { method: "POST" });
  if (!res.ok) throw new Error("Test alert failed");
  return res.json();
}

export async function fetchAlertSnapshot(id: string, mode: "live" | "snapshot" = "live"): Promise<AlertSnapshot> {
  const res = await fetch("/api/alerts/snapshot?id=" + encodeURIComponent(id) + "&mode=" + mode);
  if (!res.ok) throw new Error("Snapshot unavailable");
  return res.json();
}
