# Prediction Market Scout

Standalone local dashboard for scanning Polymarket + Kalshi markets, ranking trade ideas, and tracking paper/real-mode portfolios.

## Simple start / stop

```bash
cd ~/prediction-market-scout
./start.sh
./stop.sh
./status.sh
```

Then open:

```text
http://localhost:8787
```

You can also run it directly with:

```bash
npm start
# stop with Ctrl+C
```

## Data safety

Portfolio data is saved to `data/portfolio.json`. It survives closing/reopening the program. The app has also been copied outside OpenClaw to:

```text
~/prediction-market-scout
```

So if OpenClaw is uninstalled later, this program remains on the PC unless you delete that folder yourself.

## Handoff to another model/developer

Give them the folder and point them to `ARCHITECTURE.md` first. It explains the files, APIs, scoring flow, wallet-intelligence layer, portfolio persistence, and next steps.

## What it does now

- Pulls active Polymarket Gamma markets and open Kalshi markets every minute.
- Shows the exact **last refreshed** time.
- Compact top-10 trades list so the recommendations do not take too much space.
- Button beside each top Polymarket bet showing seasoned profitable wallets currently on that bet/side.
- Explicit OPEN/CLOSE signal scoring using a wallet-first tracked feed plus seasoned Polymarket positions/recent flow, with stale and near-expiry markets filtered unless the edge is exceptional.
- Close-signal text that includes wallet-flow warnings when sharp/profitable wallets appear to be fading the side.
- Click any bet name to open the market on Polymarket/Kalshi.
- Paper trading mode and real-money tracking mode, switchable with one button.
- Paper bot controls: Start bot, Stop bot, max active trades, risk per trade, min score/edge, and auto-tune profiles.
- When the program is running, the paper bot keeps scanning/opening/closing even if the browser is closed; when the program is stopped, it resumes from saved state after restart.
- Tracks open trades, closed trades, trade history, cash/equity/open value, realized/unrealized/total PnL.
- Draws a live equity/PnL chart from saved refresh history.
- Updates open-trade live prices on each refresh when the market is still in the scanned feed.
- Supports paper trading and optional guarded Polymarket live mode when local credentials are configured. It does **not** guarantee profitability.

## Important limitations

- “Real money mode” currently means real-money **tracking**, not automated exchange trading. It does not place orders.
- Private exchange portfolio sync and order placement require authenticated APIs and extra safety checks.
- The current profitable-wallet layer uses Polymarket public market positions/trades. True resolved win-rate per wallet is approximated by PnL/position/flow unless a stronger indexer is added.
- Fee math is conservative/approximate and should be verified against the exchange rules for the exact product/account.

## Next build steps

1. Add `.env` support for Kalshi API credentials and signed orderbook/portfolio reads.
2. Add Polymarket wallet/account tracking adapter.
3. Add notifications for new top-10 entries and close triggers.
4. Add a safer manual confirmation flow before any real order placement.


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

