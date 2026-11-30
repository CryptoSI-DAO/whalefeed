# WhaleFeed 🐋

Live dashboard tracking the Polymarket whale wallet **cigarettes** (`0xd218…eb5c9`) — the wallet that made **$10.7M realised P&L on Fed decision markets at a 96.4% win rate** (see our companion analysis: [polymarket-fed-leaderboard](https://github.com/CryptoSI-DAO/polymarket-fed-leaderboard)).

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
