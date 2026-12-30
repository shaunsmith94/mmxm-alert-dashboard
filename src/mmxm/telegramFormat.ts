/**
 * Simplified Telegram alert format (Shaun, 30 Dec 2026): Method, Entry, TP, RR, SL only.
 * Telegram only; the dashboard keeps its detailed messages.
 */
export type AlertMethod = "option2" | "idea1";

export const METHOD_LABEL: Record<AlertMethod, string> = {
  option2: "Option 2 (1H EQ + 15m soup)",
  idea1: "Idea 1 (session open)",
};

export const AUTO_PLACED_LINE = "Auto-placed on demo";
export const DAILY_STOP_MESSAGE = "Daily stop hit, no more Idea 1 trades today";

function px(n: number): string {
  return n.toFixed(5);
}

/** RR text: Option 2 is the fixed 1:2; Idea 1 is the actual RR to the DOL, 1 decimal. */
export function rrText(method: AlertMethod, rr: number): string {
  return method === "option2" ? "1:2" : `1:${rr.toFixed(1)}`;
}

export function formatSimpleAlert(a: {
  pair: string;
  direction: "buy" | "sell";
  method: AlertMethod;
  entry: number;
  tp: number;
  sl: number;
  rr: number;
  autoPlaced?: boolean;
}): string {
  const lines = [
    `${a.pair} ${a.direction === "buy" ? "BUY" : "SELL"}`,
    `Method: ${METHOD_LABEL[a.method]}`,
    `Entry: ${px(a.entry)}`,
    `TP: ${px(a.tp)}`,
    `RR: ${rrText(a.method, a.rr)}`,
    `SL: ${px(a.sl)}`,
  ];
  if (a.autoPlaced) lines.push(AUTO_PLACED_LINE);
  return lines.join("\n");
}

export function formatSimpleHeadsUp(h: { pair: string; direction: "buy" | "sell"; method: AlertMethod }): string {
  const label = h.method === "option2" ? "Option 2" : "Idea 1";
  return `Heads-up: ${h.pair} ${h.direction === "buy" ? "BUY" : "SELL"} setup forming (${label})`;
}

/** One-line auto-trade result messages. */
export function formatAutoTradeResult(e: {
  status: "placed" | "skipped" | "failed" | "refused";
  pair: string;
  direction: string;
  reason: string;
  action?: string;
  volume?: number | null;
  entry?: number | null;
}): string {
  const tag = `${e.pair} ${e.direction.toUpperCase()}`;
  if (e.status === "placed") {
    const kind = e.action === "market" ? "market" : "limit";
    return `Auto-placed on demo: ${tag} ${kind}${e.volume != null ? ` ${e.volume} lots` : ""}${e.entry != null ? ` @ ${px(e.entry)}` : ""}`;
  }
  const word = e.status === "refused" ? "refused" : e.status === "failed" ? "failed" : "skipped";
  return `Demo auto-trade ${word}: ${tag} (${e.reason})`;
}

/** One-line Idea 1 outcome message. */
export function formatIdea1Outcome(a: {
  direction: "buy" | "sell";
  status: "win" | "loss" | "expired";
  r: number | null;
}): string {
  const side = a.direction === "buy" ? "BUY" : "SELL";
  if (a.status === "win") return `Idea 1 result: EUR/USD ${side} WIN +${(a.r ?? 0).toFixed(1)}R`;
  if (a.status === "loss") return `Idea 1 result: EUR/USD ${side} LOSS -1R`;
  return `Idea 1 result: EUR/USD ${side} expired unfilled`;
}
