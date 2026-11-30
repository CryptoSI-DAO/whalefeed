# WhaleFeed 🐋

Live dashboard tracking the Polymarket wallet **cigarettes** (`0xd218…eb5c9`) — Polymarket's volume king: **$628M lifetime volume across 187K markets** (per Polymarket's own stats ≈breakeven net P&L; biggest single win $2.6M on the Xi Jinping market). Famous for constant neg-risk board sweeps and near-certain yield farming. Works with ANY wallet — paste any 0x address to track it. Companion analysis (incl. a published erratum on earlier P&L claims): [polymarket-fed-leaderboard](https://github.com/CryptoSI-DAO/polymarket-fed-leaderboard).

**Live: https://whalefeed-seven.vercel.app**

## What it shows

- **Portfolio** — current value + unrealized P&L across all live positions
- **Positions table** — sortable (value, P&L, resolves…), filterable, each row links to the market
- **Trade tape** — latest 150 trades (UTC), with 🐋 highlighting on any leg ≥ $1,000 and a "whale legs only" toggle
- Auto-refresh every 60s, localStorage cache fallback when the API hiccups

## How it works

Pure static site — no backend, no API keys, no secrets. The browser talks directly to Polymarket's public Data API v2 (`data-api.polymarket.com/v2`, CORS `*`). Zero hosting cost on Vercel.

```
index.html   markup
style.css    neon-on-black (Lisa Kim brand)
app.js       fetching, pagination (cursor-based), rendering — vanilla JS, no deps
```

## Companion tooling

- `whale_watch.py` (in ops) — server-side watchdog, pings Telegram when cigarettes makes a single-market move ≥ $1K or sweeps ≥ $5K.

## Not financial advice

Copying a whale is inherently late — entries shown are *their* prices, not yours. Probabilities, not promises.

Auto-deploys from GitHub via Vercel git integration — push to `main` = production.
