# Prediction Market Scout — Architecture / Handoff Notes

This file is written for another AI model or developer who needs to understand the project quickly.

## Goal

Build a local Polymarket/Kalshi portfolio cockpit that:

- scans live markets every minute and ranks next-entry candidates,
- suggests compact top trades while filtering stale/near-expiry markets unless the wallet/edge signal is exceptional,
- tracks paper and real-money/manual portfolios separately,
- records open/closed trade history and PnL,
- shows close signals,
- uses Polymarket wallet intelligence to bias recommendations toward profitable wallets / sharp flow,
- persists data across restarts.

This app has a paper-trading bot plus optional guarded Polymarket live mode. Live mode is disabled by default, requires local credentials, and should be treated as experimental/risk-controlled.

## Run

```bash
cd ~/prediction-market-scout
./start.sh
./status.sh
./stop.sh
```

Open `http://localhost:8787`.

## Main files

- `server.mjs` — Node HTTP server, API routes, market fetchers, portfolio persistence, recommendation scoring, wallet intelligence.
- `public/index.html` — single-page dashboard shell.
- `public/app.js` — frontend rendering, mode toggle, PnL chart, top trade list, wallet panel, open/close trade actions.
- `public/styles.css` — dashboard styling.
- `data/portfolio.json` — local persisted portfolio state. Git-ignored.
- `start.sh`, `stop.sh`, `status.sh` — simple standalone lifecycle commands.

No build step is required. The app uses only Node built-ins and browser JS.

## Data sources

### Polymarket

- Gamma markets: `https://gamma-api.polymarket.com/markets`
- Public Data API: `https://data-api.polymarket.com`
  - `/v1/market-positions` for profitable/current holders on a market
  - `/trades` for recent buy/sell flow

The wallet intelligence button beside each top Polymarket bet calls `/api/wallets?marketId=...`, which returns:

- most profitable wallets currently on that side,
- position size/current value/total PnL,
- recent buy/sell flow,
- a wallet score,
- a close-signal string.

Important: official public data gives market PnL, leaderboard PnL, and trades, but not a perfect resolved win-rate metric in the same endpoint. The current implementation approximates “smart wallets” with market-specific total PnL, current value, and recent flow. If a better win-rate/leaderboard source is added later, plug it into `fetchPolymarketWalletIntel()`.

### Kalshi

- Public open markets: `https://api.elections.kalshi.com/trade-api/v2/markets`

Kalshi authenticated orderbooks/portfolio sync are not implemented yet.

## Recommendation flow

1. `buildSnapshot()` loads portfolio and fetches market data.
2. Markets are normalized into common objects.
3. `recommendationFor()` computes base score using:
   - market price,
   - liquidity,
   - 24h volume,
   - momentum,
   - time to close,
   - fee/spread estimates,
   - bankroll/risk settings.
4. `attachWalletSignals()` enriches the top Polymarket candidates using public wallet/flow data.
5. Wallet score adjusts recommendation score, then top 10 are returned.

## Close signals

Each recommendation includes base close rules:

- take-profit price,
- cut-loss price,
- liquidity/spread/news warning.

For Polymarket markets with wallet intelligence, it also adds:

- wallet-flow close warning if profitable wallets or recent flow are selling/fading,
- supportive/neutral wallet-flow signal otherwise.

Open trades store their close rules at entry time. Future improvement: refresh each open trade’s wallet close signal live even if the market no longer appears in the top/active feed.

## Paper bot

The paper bot state lives inside `data/portfolio.json` under `bot`. It supports:

- `enabled`: whether background paper trading is active.
- `profiles`: conservative/balanced/aggressive settings.
- `activeProfile`: current profile.
- `autoTune`: rotates/chooses profiles based on bot trade results.
- `takeProfitPct`, `stopLossPct`, `cooldownMinutes`.

The bot runs from `buildSnapshot()` and also from a server-side interval every `REFRESH_MS` while the program is running, so it keeps working even if the browser tab is closed. If the app is stopped, open trades and bot state persist; after restart, it continues from the saved portfolio.

It opens paper trades only when a top candidate has an OPEN signal, including tracked-wallet OPEN signals, and closes when an open trade has a CLOSE signal or when the tracked wallet exits. Signals are derived from score, edge, seasoned-wallet flow, freshness/expiry, take-profit, stop-loss, score deterioration, and market expiry.

## Portfolio model

`data/portfolio.json` stores:

- `currentMode`: `paper` or `real`
- separate `modes.paper` and `modes.real` cash balances
- `openTrades` and `closedTrades`, each tagged with mode
- `equityHistory` for the PnL chart

Real mode supports tracking and optional guarded Polymarket CLOB execution when explicitly enabled via local `.env`. Do not expand real order placement without explicit safety prompts and exchange authentication handling.

## Good next steps

1. Add a stronger wallet-win-rate provider or indexer, then replace/extend `fetchPolymarketWalletIntel()`.
2. Refresh wallet close signals for every open Polymarket trade on each snapshot.
3. Add notifications when wallet flow flips against an open trade.
4. Add Kalshi signed APIs for orderbooks/private portfolio.
5. Add tests around portfolio open/close/mode switching.


## Crypto short-term lane

The app now scans short-term Polymarket crypto markets (BTC/ETH/SOL/XRP/DOGE/up-down style, especially markets near expiry) and keeps a separate Crypto feed. The paper bot can open crypto bets only when profitable tracked wallets create an OPEN copy signal, and closes when the tracked wallet signal disappears or normal CLOSE rules fire. Existing event-bet behavior is unchanged.
## Guarded Polymarket live mode

Live mode is optional and disabled unless `.env` sets `POLY_LIVE_TRADING=1`. Keep secrets local: copy `.env.example` to `.env` and fill keys there only.

Behavior:
- Switch the dashboard to `REAL` mode.
- Top-list opens become `Approve live` buttons.
- Every live open requires a browser confirmation dialog.
- The app refuses live opens unless the signal is Polymarket, wallet-backed, within live limits, and has a token ID.
- After a live trade is opened, the server tracks it in `data/portfolio.json`.
- If `POLY_LIVE_AUTO_CLOSE=1`, tracked live positions can be sold automatically when the existing bot close logic says `CLOSE` (take-profit, stop-loss, wallet exit, score deterioration, expiry/resolution, etc.). No second confirmation is requested for closes.

Safety defaults:
- `POLY_MAX_TRADE_USDC=2`
- `POLY_MAX_ACTIVE_TRADES=3`
- `POLY_MAX_DAILY_LOSS=10`
- `POLY_SLIPPAGE_BPS=150`
- Live opens still require at least one smart/profitable wallet backing the side.

Current limitation: live order execution is Polymarket CLOB only. Real balances/fills may differ from local estimates, so start tiny and manually verify on Polymarket.
### Entering credentials from the dashboard

Open **Live trading access** in the dashboard. It writes the needed CLOB values to local `.env`:

- `POLY_PRIVATE_KEY`
- `POLY_API_KEY`
- `POLY_API_SECRET`
- `POLY_API_PASSPHRASE`
- `POLY_SIGNATURE_TYPE`
- `POLY_FUNDER_ADDRESS` when needed
- live safety limits

Blank password fields keep the previously saved secret. Saved secrets are masked in the UI and are not returned in full by the API. Restart the app after saving because live trading config is loaded at server start.

Portfolio sync:
- Add `POLY_WALLET_ADDRESS` / Portfolio wallet in the Live trading access panel to let the app read current Polymarket positions.
- Use **Sync positions** to import existing live positions into REAL mode. Synced positions are marked `live-sync` and can be auto-closed when live auto-close is enabled.
- Authenticated CLOB keys allow order placement/cancels and open-order/balance lookups; the wallet address powers public position discovery.

Automatic live sync:
- When `POLY_WALLET_ADDRESS`/funder is set, the server refreshes live positions, open orders, and balance/allowance on a background cadence.
- Default `POLY_ACCOUNT_SYNC_MS=60000` (60 seconds); dashboard minimum is 15 seconds to avoid hammering APIs.
- Sync keeps REAL-mode positions updated for auto-close logic, but it does not guarantee profitable trading.
## Separate paper bot and live bot

The dashboard now has two independent bots:

- **Paper bot**: uses paper cash only and never touches real funds.
- **Live bot**: uses the same signal/close logic on REAL mode with authenticated Polymarket CLOB trading.

Live bot rules:
- Separate Start/Stop/Profile/Risk/Score/Edge/Cooldown controls.
- Uses the same wallet-first entry rules as the paper bot: tracked copy signals or seasoned/profitable wallet-backed signals.
- Can auto-close live-bot, live-approved, and live-sync positions with the existing close logic.
- Still respects global live safety rails: `POLY_MAX_TRADE_USDC`, `POLY_MAX_ACTIVE_TRADES`, `POLY_MAX_DAILY_LOSS`, slippage, and account sync.
- Starting the live bot requires a browser confirmation because it can place real-money orders.
Live bot smart-wallet behavior update:
- Live bot still uses the same scoring/open/close logic family as the paper bot, but follows the same wallet-first entry rules as the paper bot.
- Copy candidates are sorted by copy strength plus the best backing wallet's profitability/activity score.
- For copied live trades, auto-close now checks whether the exact wallet(s) copied at entry are still backing that same side. If the copied smart wallet exits/disappears, the bot treats it as `copied smart wallet exited` even if another wallet later appears in the aggregate feed.

