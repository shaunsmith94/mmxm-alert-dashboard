import type { CisdMode, Pair } from "../../src/mmxm/types";

export function px(pair: Pair, value: number): string {
  if (pair === "BTC/USD") return value.toFixed(1);
  if (pair === "XAU/USD") return value.toFixed(2);
  return value.toFixed(5);
}

export function cisdLabel(mode: CisdMode): string {
  if (mode === "early_smt") return "Early SMT CISD (Vid 10)";
  if (mode === "structural") return "Structural CISD (Vid 4)";
  return "Standard CISD";
}
