export const PLAYBOOK = [
  {
    title: "Core rules",
    items: [
      "Instruments: EUR/USD and GBP/USD monitored side-by-side on synced candles.",
      "Wicks do the damage, bodies tell the story. Sweeps are wicks; CISD and FVG invalidation need body closes.",
      "Minimum 1:2 RR. Standard 1:3 to 1:4. Runner can extend toward 1:10.",
      "If price is choppy with no clean sweep and CISD, stay out.",
      "Buy only in discount (at or below 50% EQ). Sell only in premium (at or above 50% EQ).",
      "Measure equilibrium on the current leg only. Fibs: 0, 0.5, 1.",
    ],
  },
  {
    title: "Liquidity, FVG, CISD",
    items: [
      "ERL is major swing liquidity. IRL is internal low-hanging fruit.",
      "Bullish FVG: candle 1 high to candle 3 low. Bearish FVG: candle 1 low to candle 3 high.",
      "A wick through an FVG does not invalidate it. Only a body close completely beyond the gap flips it to an IFVG.",
      "Bearish CISD: fresh sweep of buy-side, then body close (on a later candle) below the last up-closed series.",
      "Bullish CISD: fresh sweep of sell-side, then body close (on a later candle) above the last down-closed series.",
      "MSS is an internal break before CISD and only unlocks internal draws.",
    ],
  },
  {
    title: "SMT — both lagging-pair rules",
    items: [
      "EUR/USD and GBP/USD are compared on synced candles across the full swing window. Prefer the lagging pair.",
      "Early SMT CISD (Video 10): close beyond the last opposing closed candles forming the SMT high/low.",
      "Structural CISD (Video 4): close beyond the prior structural swing low/high preceding the SMT high/low.",
    ],
  },
  {
    title: "Model within a model",
    items: [
      "4H FVG POI + fresh 1H ERL sweep into that 4H FVG + 1H CISD sets direction and Overall DOL.",
      "Wait for 1H rebalance to 50% EQ, then require a 15m aligned model or clean 15m Turtle Soup (no 5m-only shortcut).",
      "5m roadblock: no 1m entry while a structured 5m counter-model is active.",
      "Live Option 2 alerts and demo trades need a 1H 50% EQ rebalance and a clean 15m Turtle Soup. Asia (22:00–08:00 London) is skipped.",
      "Strict trigger sequence: CISD → post-CISD internal liquidity (IRL) sweep → rebalance to 50% EQ into the 1m FVG/iFVG.",
      "Stop strictly beyond the protected 1m swing. Partial at nearest internal liquidity; minimum 1:2 RR is measured to the 1H DOL runner (TP2).",
      "A = aligned trigger. A+ adds entry iFVG or SMT. A++ needs entry iFVG plus SMT or 4+ timeframes aligned.",
    ],
  },
];
