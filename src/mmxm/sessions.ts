import type { Session } from "./types";

const LONDON = "Europe/London";

export function londonParts(unixSec: number): {
  weekday: string;
  hour: number;
  minute: number;
  label: string;
} {
  const date = new Date(unixSec * 1000);
  const weekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: LONDON,
    weekday: "short",
  }).format(date);
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: LONDON,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(date),
  );
  const minute = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: LONDON,
      minute: "2-digit",
    }).format(date),
  );
  const label = new Intl.DateTimeFormat("en-GB", {
    timeZone: LONDON,
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return { weekday, hour, minute, label };
}

/** Session windows in Europe/London. Overlap is tagged separately from London and New York. */
export function sessionAt(unixSec: number): Session {
  const { hour } = londonParts(unixSec);
  if (hour >= 13 && hour < 17) return "London/NY Overlap";
  if (hour >= 8 && hour < 13) return "London";
  if (hour >= 17 && hour < 22) return "New York";
  return "Asia";
}

export function isFxWeekend(unixSec: number): boolean {
  const { weekday, hour } = londonParts(unixSec);
  if (weekday === "Sat") return true;
  if (weekday === "Sun" && hour < 22) return true;
  if (weekday === "Fri" && hour >= 22) return true;
  return false;
}

export function formatLondon(unixSec: number): string {
  return `${londonParts(unixSec).label} London`;
}
