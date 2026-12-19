# MMXM Buy/Sell Alert Dashboard

Private trading desk for Shaun Smith's Market Maker Model. The scanner uses only the MMXM playbook: liquidity, FVGs/IFVGs, equilibrium, CISD/MSS, SMT, Turtle Soup, and the model-within-a-model sequence. No RSI, MACD, moving averages, or Bollinger Bands.

## What runs immediately

- `BTC/USD` pulls live public candles from Kraken, with Coinbase as fallback.
- `EUR/USD`, `GBP/USD`, and `XAU/USD` run on replay/demo data until OANDA credentials are added.
- EUR/USD and GBP/USD are compared for SMT. Both lagging-pair CISD rules are tracked:
  - Early SMT CISD (Video 10)
  - Structural CISD (Video 4)
- Valid setups require at least 1:2 RR to the nearest internal liquidity. Weaker setups are flagged and are not sent as alerts.
- Telegram alerts are optional. There is no Discord integration.

## Optional secrets

```bash
OANDA_API_KEY=
OANDA_ACCOUNT_ID=
OANDA_ENV=practice
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
```

## Scripts

```bash
npm install
npm test
npm run build
npm start
```

The desk listens on port `8787`.
