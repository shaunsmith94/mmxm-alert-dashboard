import type { CisdMode, Pair } from "../../src/mmxm/types";

export function px(_pair: Pair, value: number): string {
  return value.toFixed(5);
}

export function cisdLabel(mode: CisdMode): string {
  if (mode === "early_smt") return "Early SMT CISD (Vid 10)";
  if (mode === "structural") return "Structural CISD (Vid 4)";
  return "Standard CISD";
}
