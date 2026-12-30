import { describe, expect, it } from "vitest";
import { Portfolio, type PfOrder } from "../src/mmxm/portfolio";
import type { Candle } from "../src/mmxm/types";

const T0 = Date.UTC(2026, 5, 2, 8, 0) / 1000;
const bar = (i: number, o: number, h: number, l: number, c: number): Candle => ({ time: T0 + i * 60, open: o, high: h, low: l, close: c, volume: 0 });

function idea1(id: string, placed: number, entry: number, stop: number, tp: number, winEnd: number, prio = 2) {
  return { id, method: "idea1" as const, direction: "buy" as const, action: "limit" as const, placed, day: "2026-06-02", entry, stop, tp, rr: (tp - entry) / (entry - stop), winEndT: winEnd, prio };
}
function opt2Limit(id: string, placed: number, entry: number, stop: number) {
  return { id, method: "option2" as const, direction: "buy" as const, action: "limit" as const, placed, alertT: placed - 60, day: "2026-06-02", entry, stop, tp: entry + 2 * (entry - stop), rr: 2 };
}

function run(pf: Portfolio, bars: Candle[], from: number, until: number) {
  for (let k = 0; k < bars.length; k++) if (bars[k].time >= from && bars[k].time < until) pf.bar(bars, k);
}

describe("shared portfolio rules", () => {
  it("Idea 1 limit stays open past 30 minutes until the window end", () => {
    const pf = new Portfolio();
    pf.place(idea1("a", T0, 1.1, 1.099, 1.103, T0 + 150 * 60), []);
    const bars = Array.from({ length: 60 }, (_, i) => bar(i, 1.1015, 1.1018, 1.1012, 1.1015));
    run(pf, bars, T0, T0 + 60 * 60);
    expect(pf.orders[0].status).toBe("pending");
    expect(pf.orders[0].expiryT).toBe(T0 + 150 * 60);
  });

  it("pending limits of both methods coexist; when one fills the other is cancelled", () => {
    const pf = new Portfolio();
    pf.place(idea1("a", T0, 1.1, 1.099, 1.103, T0 + 150 * 60), []);
    expect(pf.place(opt2Limit("b", T0 + 60, 1.1005, 1.0995), []).order).not.toBeNull();
    const bars = [bar(0, 1.1015, 1.1016, 1.1012, 1.1015), bar(1, 1.1015, 1.1016, 1.1012, 1.1015), bar(2, 1.1012, 1.1013, 1.1004, 1.1006)];
    run(pf, bars, T0, T0 + 180);
    const a = pf.orders.find((o) => o.id === "a")!;
    const b = pf.orders.find((o) => o.id === "b")!;
    expect(b.status).toBe("open");
    expect(a.status).toBe("cancelled: other filled");
  });

  it("new setups are skipped while a position is open", () => {
    const pf = new Portfolio();
    pf.place(opt2Limit("b", T0, 1.1005, 1.0995), []);
    run(pf, [bar(0, 1.101, 1.101, 1.1004, 1.1006)], T0, T0 + 60);
    expect(pf.position()?.id).toBe("b");
    expect(pf.place(idea1("c", T0 + 120, 1.1, 1.099, 1.103, T0 + 9000), []).reason).toBe("position open");
  });

  it("first losing closed trade of the CET day stops both methods and cancels pending orders", () => {
    const pf = new Portfolio();
    pf.place(opt2Limit("b", T0, 1.1005, 1.0995), []);
    const bars = [bar(0, 1.101, 1.101, 1.1004, 1.1006), bar(1, 1.1006, 1.1007, 1.0994, 1.0995)];
    run(pf, bars, T0, T0 + 120);
    expect(pf.orders[0].status).toBe("closed");
    expect(pf.orders[0].R).toBe(-1);
    expect(pf.dailyStopHit(T0 + 180)).toBe(true);
    pf.place(idea1("p", T0 + 180, 1.099, 1.098, 1.103, T0 + 9000), []);
    expect(pf.orders.find((o) => o.id === "p")).toBeUndefined();
    expect(pf.place(opt2Limit("q", T0 + 180, 1.1, 1.099), []).reason).toBe("daily stop");
  });

  it("expired unfilled orders do not count as losses", () => {
    const pf = new Portfolio();
    pf.place(opt2Limit("b", T0, 1.1, 1.099), []);
    const bars = Array.from({ length: 40 }, (_, i) => bar(i, 1.1015, 1.1016, 1.1012, 1.1015));
    run(pf, bars, T0, T0 + 40 * 60);
    expect(pf.orders[0].status).toBe("expired");
    expect(pf.dailyStopHit(T0 + 41 * 60)).toBe(false);
  });
});
