import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALERT_ENABLED_PAIRS, isAlertEnabledPair, PAIRS } from "../src/mmxm/types";

describe("GBP/USD alert mute", () => {
  it("only EUR/USD is alert-enabled; GBP/USD stays in the scanned pair list for SMT", () => {
    expect([...ALERT_ENABLED_PAIRS]).toEqual(["EUR/USD"]);
    expect(isAlertEnabledPair("EUR/USD")).toBe(true);
    expect(isAlertEnabledPair("GBP/USD")).toBe(false);
    expect(PAIRS).toContain("GBP/USD");
  });

  it("scanner gates both trade alerts and heads-ups on alert-enabled pairs", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../server/scanner.ts"), "utf8");
    expect(src).toMatch(/async function recordSetup[\s\S]*?if \(!isAlertEnabledPair\(plan\.pair\)\) return;/);
    expect(src).toMatch(/async function recordHeadsUp[\s\S]*?if \(!isAlertEnabledPair\(h\.pair\)\) return;/);
  });

  it("dashboard marks GBP/USD as SMT only", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../client/src/App.tsx"), "utf8");
    expect(src).toContain("SMT only (alerts muted)");
  });
});
