# AI Trading Lab

An autonomous, multi-agent stock-trading platform. AI agents research stocks, build and backtest strategies, pick trades, place orders through **Alpaca**, manage exits, and grade their own results. A **deterministic risk engine** that the AI cannot change checks every order.

- **Paper mode**: simulated money in your Alpaca paper account. Fully autonomous.
- **Live mode**: real money. **Locked by default.** It needs a server switch, account verification, risk-limit sign-off and a typed confirmation.

> ⚠️ This is software, not financial advice. Automated trading can lose money, including more than expected when prices gap past stop orders. Backtests do not predict future results. Run paper mode for weeks before you consider live mode, and only use money you can afford to lose.

---

## What it costs

| Service | Needed for | Cost |
|---|---|---|
| **Alpaca** (alpaca.markets) | Brokerage, paper trading, market data | Free. Paper trading needs no deposit. Free data = IEX real-time quotes plus ≥15-min-delayed consolidated history. Optional "Algo Trader Plus" adds full real-time SIP data (paid). |
| **OpenAI** (platform.openai.com) | AI reasoning for the Research, Strategy, Critic, Portfolio and Performance agents | Pay-as-you-go. The default `gpt-4o-mini` model typically costs cents to a few dollars a month at the default limit of 12 calls per cycle. Set a monthly spending cap in OpenAI Billing. **Optional**: without it, agents fall back to rule-based logic, clearly labelled "rules". |
| **Hosting** (e.g. Railway) | Keeps the agents running 24/7 so you can use them from your iPhone | About $5/month on Railway's Hobby plan, including a storage volume for the database. |

---

## Setup (about 20 minutes, no coding)

### 1. Get Alpaca paper keys (free)
1. Sign up at **https://app.alpaca.markets**.
2. Use the account switcher in the top-left corner to choose **Paper Trading**.
3. On the Home page find **API Keys** and select **Generate New Keys**.
4. Copy the **Key ID** (starts with `PK`) and the **Secret Key**. The secret is shown only once, so paste both into your Notes app for now.
5. (Recommended) To simulate with $10,000: in the paper account menu choose **Reset Account** and enter `10000`.

### 2. Get an OpenAI key (optional, paid)
1. Go to **https://platform.openai.com/api-keys** and select **Create new secret key**.
2. Under **Billing**, add a small credit (for example $5) and set a monthly usage limit.

### 3. Put the app online with Railway
1. Create an account at **https://railway.com** and connect your GitHub account.
2. Select **New Project → Deploy from GitHub repo** and pick this repository. Railway finds the `Dockerfile` automatically.
3. In the service, open **Settings → Volumes → Add Volume** and set the mount path to `/data`. Your trading records live here; without a volume they are erased on every redeploy.
4. Open **Variables** and add the following (these are where your keys live, securely on the server, never on your phone):

   | Variable | Value |
   |---|---|
   | `APP_PASSWORD` | A long password you will type to log in (10+ characters) |
   | `SESSION_SECRET` | Any long random text (mash the keyboard for 40+ characters) |
   | `ALPACA_PAPER_KEY_ID` | Your paper Key ID (`PK...`) |
   | `ALPACA_PAPER_SECRET_KEY` | Your paper Secret Key |
   | `OPENAI_API_KEY` | Your OpenAI key (optional) |
   | `DATA_DIR` | `/data` |

5. Under **Settings → Networking**, select **Generate Domain**. That gives you your app's web address.

### 4. Open it on your iPhone
1. Open the address in **Safari** and log in with your `APP_PASSWORD`.
2. Tap **Share → Add to Home Screen** so it opens like an app.
3. Go to **Settings** (≡ menu or *More*) and tap **Test Alpaca connection**. All checks should be green.

### 5. Start paper trading
1. On the **Dashboard**, make sure the top switch says **PAPER**, then tap **Turn on** next to Autopilot.
2. Tap **Run strategy lab** (on the AI Agents page) to start strategy research immediately. Otherwise it runs automatically.
3. Watch the **AI Agents** page. Every agent's real decisions are logged there.

**What to expect:** the system trades only when (a) a strategy has passed out-of-sample backtesting, (b) that strategy signals, (c) the Critic approves, and (d) every risk check passes. Many days it will correctly do nothing. If no strategy qualifies, it will not trade at all. That is the safety design working.

---

## Live mode (real money): only after a long paper trial

1. In Alpaca, switch to your **live** account (funded), generate **live** keys (start with `AK`).
2. In Railway Variables add `ALPACA_LIVE_KEY_ID`, `ALPACA_LIVE_SECRET_KEY`, and `ALLOW_LIVE_TRADING=true`.
3. In the app, switch the top toggle to **LIVE** (the screen turns red). Then go to **Settings → Live trading activation**:
   1. **Verify live account.** The app checks the keys belong to a real, active, unblocked account (not paper).
   2. **Review live risk limits** and accept them with your password. Live limits are separate from paper limits.
   3. **Enable live trading** by typing `ENABLE LIVE TRADING` and your password.
4. On the Dashboard (LIVE), turn on Autopilot (password required).

Live orders are blocked again automatically if you change live risk limits, swap live keys, remove `ALLOW_LIVE_TRADING`, or press **Disable live trading**. To switch everything off instantly, set `ALLOW_LIVE_TRADING=false` in Railway.

---

## Safety controls

**Default risk limits** (per mode; change them on the Risk page with your password, within hard bounds):

| Limit | Default |
|---|---|
| Max per position | 5% of equity |
| Max total exposure | 50% of equity |
| Daily loss halt | 1% (new orders stop for the rest of the day) |
| Max drawdown halt | 5% from peak (new orders stop until you review and reset) |
| Max risk per trade | 0.5% of equity if the stop is hit |
| Max open positions / entries per day | 10 / 6 |
| Minimum price / liquidity | $5 / $20M average daily traded value |
| Margin, leverage, short selling, options, leveraged ETFs | **Never** |

- **■ STOP** (top of every screen) immediately blocks new orders, turns autopilot off and cancels open buy orders. It does **not** sell your positions or remove their protective stops.
- **Sell all positions** (Risk page) is a separate action. It needs your password and the typed phrase `SELL EVERYTHING`.
- Every entry is a bracket order with a broker-side **stop-loss** and **take-profit**, so positions stay protected even if the server is down.
- AI agents can only propose. Sizing, risk checks, limits and live activation are deterministic code that no agent can call.

---

## How it works

| Agent | Job | AI? |
|---|---|---|
| Scout | Scans ~90 large caps plus Alpaca's most-active stocks; filters by price, liquidity and history; ranks them and measures the market regime | Deterministic |
| Research | Studies technicals, trend, volume and recent news for signalled stocks | OpenAI (rules fallback) |
| Strategy | Proposes rule sets from 5 templates (incl. long-only pairs reversion) within fixed parameter ranges | OpenAI (random-variant fallback) |
| Backtesting | Tests on ~4 years of daily data for 30 stocks with slippage and fees; last 30% held out as out-of-sample | Deterministic |
| Critic | Rejects weak trades and overfit strategies; can only reduce position size | OpenAI plus hard rules |
| Portfolio Manager | Sizing, time stops, moving stops to breakeven, re-reviewing positions | Deterministic plus optional AI exit review |
| Risk Manager | 20+ checks on every order | Deterministic only |
| Execution | Idempotent orders, duplicate prevention, broker reconciliation | Deterministic |
| Performance | Live stats per strategy; retires deteriorating strategies; daily report | Deterministic plus AI summary |

**Built-in edge protections (free, no setup):**
- *Trailing stops*: once a trade is up by its initial risk (1R), the stop follows the highest price at a 1R distance and never moves down. The backtester simulates the exact same rule, so tested and live behaviour match.
- *Robustness checks*: besides the out-of-sample test, a strategy must be profitable in at least 2 of 3 separate out-of-sample periods, and stay profitable in at least 60% of variants with each setting nudged ±20%. This rejects curve-fitted strategies that only worked by luck.
- *Correlation filter*: a new buy is skipped if its last 60 days of returns are more than 80% correlated with a stock already held (adjustable in Settings), so one move can't hit several positions at once.
- *Weekly re-test*: about once a week (when the market is closed), every deployed strategy is re-run on fresh data with all the checks above. One that no longer passes is retired; its open positions keep their stops and exit normally. Tapping "Run strategy lab" also runs the re-test.
- *Your own ideas*: on the Strategies page, "Suggest a strategy" lets you describe an idea in plain English (needs OpenAI). The Strategy agent maps it to the closest strategy type, says exactly how and what it left out, and refuses ideas the app cannot trade. Without OpenAI, pick a type and settings on the Backtesting page and tap "Send to strategy lab". Your ideas face the same tests and Critic as the AI's.
- *Pairs reversion (long-only statistical arbitrage)*: for 13 fixed pairs of similar companies (KO/PEP, V/MA, HD/LOW, XOM/CVX, ...), buys the stock that has fallen unusually far behind its partner while the two still move together, and sells when the gap closes. It never shorts the partner, so unlike classic stat-arb it is **not** protected from market-wide drops.
- *Pre-registered Strategy Search (paper only, menu: Strategy Search)*: a fixed list of 12 strategies, two standard versions in each of six families (RSI(2) is one, with no special treatment) is tested on data through 2018 only, as a whole portfolio that runs every simulated order through the real risk engine (position size, total exposure, open positions, risk per trade, entries per day, daily loss and drawdown halts). Every test is logged and counted across all searches. Finalists need a plausible reason, 100+ trades, profit factor above 1.3 after costs, and a t-statistic that clears a Bonferroni bar based on the total number of strategies ever tested, so the bar rises with every search. Ranked by expectancy per unit of drawdown (not win rate); at most 3 finalists, one per family; each tested once on 2019+ with frozen settings; those still profitable after costs are paper traded. If nothing passes, nothing is deployed. The stock list is the large caps of early 2016 plus large companies delisted since (acquired, failed), with a point-in-time price and liquidity filter, to reduce survivorship bias. When more stocks signal than there is room for, the lowest RSI(2) goes first, in the search and in live paper trading. The AI lab no longer deploys strategies on its own unless you turn that on in Settings.
- *Research data: insider buying, company quality, short selling, combined score (Strategy Search page)*: tap "Download research data" once. It pulls free public data and stores each item with the date it became public, so backtests can't peek ahead:
  - **Insider buying**: SEC Form 4 filings, where executives and directors report open-market purchases of their own company's stock (the same data OpenInsider shows). The SEC's quarterly data sets go back to 2015, plus recent filings per company. Only real purchases count (code P); option exercises, grants and sales are ignored. New strategy type: *Insider buying*.
  - **Company quality**: yearly revenue and net income from SEC 10-K filings (XBRL "company facts"), using the first-reported numbers. A company "passes" when its latest yearly report shows a profit and sales that didn't shrink.
  - **Short selling**: FINRA's free daily short-sale volume, compared with each stock's own past year. This is short-sale *volume*, not official short interest (FINRA publishes that twice a month, but not as a free bulk history).
  - **Combined score**: fixed, equal weights decided in advance (nothing fitted): oversold RSI(2) (−1…+1), insiders buying in the last 30 days (+1, or +2 for 2+ insiders), quality (−1/0/+1), short selling (−1 heavy / 0 / +1 light). Used to rank signals when there are more than there's room for.
  - These enter the **Strategy Search** as a second fixed set of 6 candidates (*insider buying* ×2, *insider buying + quality*, *RSI(2) + quality*, *RSI(2) + heavy-shorting filter*, *RSI(2) + both filters, ranked by combined score*). They count toward the same rising bar (12 + 6 = 18 strategies → t ≥ 2.77). Strategies deployed from it trade in paper with exactly the filters they were tested with, and the data refreshes daily by itself.
  - **Needs one Railway variable for SEC data**: `SEC_USER_AGENT`, e.g. `AI-Trading-Lab yourname@gmail.com`. The SEC requires automated programs to identify themselves with a contact email; it's never shown in the app's pages. FINRA data works without it.
- *ICT 2022-mentorship model (Strategy Search → "Run search: ICT ...")*: the core long-side setup written as exact rules on daily bars: price sweeps below an old low (sell-side liquidity) and closes back above it; a strong up candle (displacement, body ≥ 1 ATR) breaks the last short-term high (market structure shift) and leaves a fair value gap; the app buys the first pullback into that gap, only in discount (lower half of the range since the sweep). Stop ~2 ATR, target ~4 ATR (2R), out after 20 days. Two fixed versions (old low = 20-day or 40-day low), tested under the same rising bar. **Not included**, because the app trades daily bars and long only: killzones, the Silver Bullet hour, Judas swing, intraday/NDOG gaps, short setups, and the discretionary "reading" of daily bias. Fixed rules are a translation, not ICT himself trading; the search will tell whether this version has an edge on stocks.
- *ICT Silver Bullet, intraday (Strategy Search → "Run search: ICT Silver Bullet")*: the app's first intraday strategy, on QQQ (stand-in for NQ futures) and SPY (for ES), long side only. Between **10:00 and 11:00 New York time**: price takes out the session low so far (sell-side liquidity sweep); a strong up bar (body ≥ the average bar range) closes above the last short-term high (market structure shift) and leaves a fair value gap. The app places a **limit buy at the top of the gap** with a bracket: stop 1¢ below the sweep low, target the morning high (only if that is at least 2× the risk away). Unfilled entries are cancelled at 11:00; positions are always **closed at 15:55**, never held overnight. Two fixed versions (1-minute and 5-minute charts), tested on 1-minute SIP bars from 2016 under the same rules and rising bar, with your risk limits (with the 5% position cap and a tight stop, the position cap usually binds). Live, it checks every minute using only completed bars, never chases a setup that already ran, uses the same risk engine and duplicate-proof orders, and trades one setup per symbol per day. With autopilot off it places no new entries but still cancels at 11:00 and closes at 15:55. Not included: short setups, the London and 2–3pm windows, and futures.
- *Calibrated Critic*: the automated tests decide whether a strategy qualifies. The AI Critic then looks for problems they could miss, and can block a strategy or trade only for a *critical* issue backed by specific numbers. Generic doubts ("markets can change") are logged as notes, and specific concerns about a trade shrink its size instead of blocking it.

**Reliability:** deterministic client order IDs plus a unique database constraint prevent duplicate orders. After a network error the app looks the order up instead of resending it. Each cycle reconciles local records against Alpaca. Interrupted cycles are flagged on restart. Paper and live use separate credentials, endpoints, database rows and settings, and each cycle checks that the account number matches the mode.

**Data honesty:** prices, balances, fills and P&L always come from Alpaca. Missing data is shown as "—" or "unavailable", never estimated. Earnings dates are not available and are not analyzed. Company financials, insider purchases and short-sale volume come only from the SEC and FINRA research data above, and only for strategies tested with them. If a download fails, the Strategy Search page shows the problem instead of using partial data silently.

---

## Development

```bash
npm install
cp .env.example .env      # fill in keys (paper only!)
npm run dev               # API on :8080, web UI on :5173
npm test                  # risk, mode separation, live lock, duplicates, emergency stop, reconciliation, end-to-end cycle
npm run build && npm start
```

Tech: React + TypeScript (Vite), Node/Express + TypeScript, SQLite (better-sqlite3), Alpaca REST API, OpenAI Chat Completions API.

## Known limitations
- Long-only swing trading on daily bars; no intraday strategies.
- The free IEX feed covers only part of US volume; real-time prices can differ slightly from the consolidated market.
- Backtests use today's list of large companies (survivorship bias) and assume fills at the next open plus slippage.
- A single server instance is assumed (don't run two copies against the same account).
- Fractional positions opened outside the app can't be liquidated in-app; close them in the Alpaca app.
