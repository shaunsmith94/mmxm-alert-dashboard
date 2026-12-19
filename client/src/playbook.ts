export const PLAYBOOK = [
  {
    title: "Core rules",
    items: [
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
      "Bearish CISD: sweep buy-side, then body close below the last up-closed series before the sweep.",
      "Bullish CISD: sweep sell-side, then body close above the last down-closed series before the sweep.",
      "MSS is an internal break before CISD and only unlocks internal draws.",
    ],
  },
  {
    title: "SMT — both lagging-pair rules",
    items: [
      "EUR/USD and GBP/USD are compared on synced candles. Prefer the lagging pair.",
      "Early SMT CISD (Video 10): close beyond the last opposing closed candles forming the SMT high/low.",
      "Structural CISD (Video 4): close beyond the prior structural swing low/high preceding the SMT high/low.",
      "XAU/USD and BTC/USD run pure MMXM structure. SMT is optional confluence.",
    ],
  },
  {
    title: "Model within a model",
    items: [
      "4H FVG + 1H ERL sweep + 1H CISD sets direction and Overall DOL.",
      "Wait for 1H rebalance to 50% EQ / FVG, then a 15m aligned model or clean 15m Turtle Soup.",
      "5m roadblock: no 1m entry while a structured 5m counter-model is active.",
      "1m trigger: sweep + CISD + 1m FVG/iFVG. Stop beyond the protected 1m swing that caused CISD.",
      "Partial at nearest internal liquidity with at least 1:2 RR. Runner to 15m/1H DOL.",
      "A = aligned trigger. A+ adds iFVG or SMT. A++ needs iFVG plus SMT or full timeframe alignment.",
    ],
  },
];
