# Gaafarypto Telegram Worker

This is the Gaafarypto Telegram Worker. The radar page at the repository root is separate.

## One-time deployment connection

In this repository, open Settings → Secrets and variables → Actions. Add these repository secrets:

- `CLOUDFLARE_ACCOUNT_ID`: the account containing the existing `gaafarypto` Worker.
- `CLOUDFLARE_API_TOKEN`: a Cloudflare token scoped to that account with Workers Scripts Edit permission. Keep it private; never paste it into chat or code.

The deployment reads the existing Worker's settings and schedules first. It reuses the existing `STATE` KV namespace and exact cron schedule, and keeps dashboard variables and secrets. It refuses to deploy if required settings, storage, schedule, or supported binding types are missing. The first Square deployment adds the SQLite-backed `SQUARE_LEDGER` Durable Object using a Wrangler migration. The workflow verifies the existing `SQUARE_API_KEY` and `COINDESK_API_KEY` secret bindings without reading their values.

After adding secrets, open Actions → Deploy Gaafarypto Worker → Run workflow on main. Subsequent pushes changing `worker/` deploy automatically after checks pass. Read the workflow result; an uploaded code file alone does not prove a production deployment.

## Verification

In Telegram, `/status` should report `2026-12-02.6`. `/search KII` should show `KiiChain (KII/USDT) — ALPHA_1088USDT`. `/price KII alpha` and `/analyze KII alpha` test price and candle access. `/square KII alpha` creates a private preview in the owner chat. `/square` shows whether automatic publishing is off.

## Binance Square

The Worker sends Arabic short text posts using the [official Binance Square publishing client contract](https://github.com/binance/binance-skills-hub/tree/main/skills/binance/square-post). Commands are limited to the owner's private Telegram chat.

| Command | Purpose |
| --- | --- |
| `/squarecopy` or `/squarecopy KII alpha` | Copy an analysis for manual posting straight from Telegram |
| `/square` | View current previews, API-key presence, and automatic posting status |
| `/square BTCUSDT spot` or `/square ALPHA_1156USDT alpha` | Prepare an analysis with current closed candles on the configured timeframe |
| `/publish ID` | Publish the preview with that ID |
| `/posts` | View recent publishing attempts, Binance post IDs or links, and tracked outcomes |
| `/autopost on` or `/autopost off` | Enable or disable automatic publishing |

- The scanner prepares previews for new signals. An owner-requested analysis can be neutral and will omit entry, stop, and targets if its conditions fail.
- A preview expires at the next timeframe close or 30 minutes after the analyzed close, whichever comes first, and at Cairo midnight. Before publishing a signal, the Worker checks minute candles and a ticker snapshot for a stop or first target already touched. Missing data blocks publication.
- Preparation and publication attempts each have a cap of four per Cairo calendar day. A reservation is committed before calling Binance. Timeouts and ambiguous responses count toward the cap and require checking the Square profile. The Worker never resends the same reserved post.
- Confirmed signal posts are tracked from the first complete minute after publication for up to 24 hours. The existing candle tracker records stop and targets using its trailing-stop logic. These are observations from candles.
- Automatic publishing starts off. After deploying, review a preview and use `/publish ID` to confirm the live API. Then use `/autopost on` if desired. Automatic publishing follows the scanner's market, timeframe, and pause state.

Run local tests from the repository root with `node --test worker/alpha-tokens.test.mjs worker/square.test.mjs worker/scripts/prepare-config.test.mjs`.

The scheduled handler updates the official Binance Alpha token catalog every 24 hours in the existing KV namespace. It retains the last valid names when Binance is unavailable and keeps historical IDs available for display. Duplicate tickers require the exact internal pair. Alpha candles and prices continue through the existing authenticated Google Apps Script relay.

## Current limits

- Alpha scans two rotating pairs each cycle; Spot watchlist contains four pairs.
- The production Spot feed uses Binance market data from CoinDesk. `/diagnosespot` also reports whether the official Binance Spot public endpoints are reachable. Spot copy previews try the official public Binance market data host if CoinDesk has a network failure or temporary server error.
- Prices are request-time snapshots, not a persistent stream.
- Signals are experimental; no order execution or profitability guarantee.
- No Sharia filter is enabled, as requested for this stage.
- Cloudflare authorization is separate from the ChatGPT GitHub connection. GitHub connection alone cannot deploy to Cloudflare.
