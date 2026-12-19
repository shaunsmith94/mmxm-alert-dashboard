# MMXM Dashboard Markup for MT5 Desktop (read-only)

`MMXM_Dashboard_Markup.mq5` draws the dashboard's live MMXM setup natively on your MT5 Desktop charts
(EURUSD, GBPUSD, XAUUSD/GOLD, BTCUSD). It is a **100% read-only visual markup Expert Advisor**: it places no orders,
touches no positions or funds, needs no trading permission, and deletes everything it drew (objects prefixed `MMXM_`)
when removed.

Why an EA and not an indicator: MQL5 indicators cannot call `WebRequest()`; Expert Advisors can.

## Install (3 steps)
1. **Download** the file from the dashboard header (**MT5 Desktop (.mq5)**) or `https://mmxm-alert-dashboard.onrender.com/api/mt5/MMXM_Dashboard_Markup.mq5`.
   In MT5: **File -> Open Data Folder -> MQL5 -> Experts**, drop the file in, then open it in MetaEditor and press **Compile (F7)**.
2. **Allow the URL:** MT5 **Tools -> Options -> Expert Advisors -> tick "Allow WebRequest for listed URL"** and add
   `https://mmxm-alert-dashboard.onrender.com`.
3. **Attach:** drag **MMXM_Dashboard_Markup** from the Navigator onto each chart you want marked up (best on M1/M5).
   The symbol is auto-detected (EURUSD.m, GOLD, XAUUSD.raw, BTCUSDT ... are all recognised). If the Algo Trading button is off and
   nothing draws, switch it on - the EA still cannot trade.

## What you will see
- Shaded entry FVG (green BUY / pink SELL) and CISD series (amber) boxes.
- Dashed lines with right-hand labels: Protected SL, Entry zone, 50% EQ (current leg), TP1 Partial, TP2 DOL Runner; dotted Swept / CISD levels.
- Numbered markers on the exact candles: Sweep, SMT, CISD, FVG displacement, iFVG, 50% EQ pullback, ALERT, plus live Entry / TP / SL events.
- HUD (top-left): session, 1H bias + DOL, setup (e.g. BUY A++ | RR 1:2.08 | Early SMT CISD), trade status, SMT and last sync.
- With no active setup it shows the 1H dealing range and 50% EQ so there is always HTF context.
- If the dashboard is on replay/demo data for a pair, markup is paused (demo prices don't match your broker).

## Inputs
DashboardUrl, PollSeconds (10), PairOverride (blank = auto), BrokerOffsetOverrideHours (99 = auto-detect broker time vs UTC),
ShowHudPanel, HudOnRight, ShowZones, ShowLevels, ShowMarkers, ForceChartShift, zone colours.

## Endpoint
`GET /api/mt5/markup?symbol=EURUSD.m&format=mt5` (pipe-delimited) or `&format=json` (default).
Lines: `META|pair|source|marketOpen|session|londonTime|h1Bias|h1Dol|h1Eq|updatedAt|h1EqLow|h1EqHigh|h1Zone|price|dataSource|alertId`,
`SETUP|id|direction|grade|cisdMode|rr|rrOk|tradeStatus|tradeStatusLabel|entryLow|entryHigh|sl|tp1|tp2|legEq|legLow|legHigh|sweptLevel|cisdLevel|smtSummary`,
`ZONE|kind|label|startTime|endTime|low|high`, `MARKER|num|role|label|time|price|position|detail`, `NOTE|text`.
Times are unix UTC seconds; ids are URL-encoded. `source` is alert | setup | watching | context | demo.
Unknown symbols return HTTP 400.
