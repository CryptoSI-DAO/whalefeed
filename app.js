/* WhaleFeed — client-side Polymarket whale tracker. No backend, no keys. */
const WALLET = "0xd218e474776403a330142299f7796e8ba32eb5c9";
const API = "https://data-api.polymarket.com/v2";
const WHALE_LEG = 1000;
const CACHE_KEY = "whalefeed_cache_v1";

const $ = (id) => document.getElementById(id);
const fmtUsd = (n) => {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
};
const fmtPx = (n) => (n == null ? "—" : `${(n * 100).toFixed(1)}¢`);
const num = (v) => (v == null || isNaN(parseFloat(v)) ? 0 : parseFloat(v));
const daysTo = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return Math.max(0, Math.round((d - Date.now()) / 86400000));
};

async function fetchPages(path, params, maxPages) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < maxPages; i++) {
    const u = `${API}/${path}?user=${WALLET}&limit=500&${params}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    let d;
    try {
      const res = await fetch(u, { signal: ctl.signal });
      if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
      d = await res.json();
    } finally {
      clearTimeout(timer);
    }
    const rows = Array.isArray(d) ? d : d.data || [];
    out.push(...rows);
    const pag = d.pagination || {};
    cursor = pag.cursor || pag.next || null;
    if (!cursor || rows.length === 0) break;
  }
  return out;
}

let positions = [];
let trades = [];
let posSort = { key: "current_value", dir: "desc" };
let posFilter = "";
let whaleOnly = false;

function livePositions() {
  return positions
    .filter((p) => num(p.current_size) > 0)
    .map((p) => ({ ...p, days: daysTo(p.end_date) }));
}

function renderStats() {
  const live = livePositions();
  const value = live.reduce((a, p) => a + num(p.current_value), 0);
  const pnl = live.reduce((a, p) => a + num(p.unrealized_pnl), 0);
  const cutoff = Date.now() / 1000 - 86400;
  const v24 = trades
    .filter((t) => num(t.timestamp) >= cutoff)
    .reduce((a, t) => a + num(t.usdcSize || num(t.size) * num(t.price)), 0);
  $("st-value").textContent = fmtUsd(value);
  const pnlEl = $("st-pnl");
  pnlEl.textContent = `${pnl >= 0 ? "+" : ""}${fmtUsd(pnl)}`;
  pnlEl.className = `value ${pnl >= 0 ? "pnl-pos" : "pnl-neg"}`;
  $("st-positions").textContent = live.length;
  $("st-volume").textContent = fmtUsd(v24);
}

function renderPositions() {
  const q = posFilter.toLowerCase();
  let rows = livePositions();
  if (q) rows = rows.filter((p) => `${p.title} ${p.outcome}`.toLowerCase().includes(q));
  const dirMul = posSort.dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const ka = posSort.key === "days" ? (a.days ?? 1e9) : num(a[posSort.key]);
    const kb = posSort.key === "days" ? (b.days ?? 1e9) : num(b[posSort.key]);
    if (typeof ka === "string" || posSort.key === "title") {
      return String(a[posSort.key]).localeCompare(String(b[posSort.key])) * dirMul;
    }
    return (ka - kb) * dirMul;
  });
  document.querySelectorAll("#pos-table th").forEach((th) => {
    th.classList.remove("sorted-asc", "sorted-desc");
    if (th.dataset.sort === posSort.key) th.classList.add(`sorted-${posSort.dir}`);
  });
  const MAX = 100;
  const shown = rows.slice(0, MAX);
  $("pos-count").textContent = `(${rows.length})`;
  $("pos-body").innerHTML = shown
    .map((p) => {
      const pnl = num(p.unrealized_pnl);
      const slug = p.slug ? `https://polymarket.com/event/${p.slug}` : null;
      const sideCls = p.outcome === "Yes" ? "pos-yes" : p.outcome === "No" ? "pos-no" : "";
      const d = p.days;
      const res = d == null ? "—" : d === 0 ? "today" : d > 365 ? "open" : `${d}d`;
      return `<tr>
        <td class="market">${slug ? `<a href="${slug}" target="_blank" rel="noopener">${esc(p.title)}</a>` : esc(p.title)}</td>
        <td class="${sideCls}">${esc(p.outcome || "—")}</td>
        <td class="num">${Math.round(num(p.current_size)).toLocaleString()}</td>
        <td class="num">${fmtPx(num(p.avg_price))}</td>
        <td class="num">${fmtPx(num(p.current_price))}</td>
        <td class="num">${fmtUsd(num(p.current_value))}</td>
        <td class="num ${pnl >= 0 ? "pnl-pos" : "pnl-neg"}">${pnl >= 0 ? "+" : ""}${fmtUsd(pnl)}</td>
        <td class="num muted">${res}</td>
      </tr>`;
    })
    .join("");
  $("pos-more").classList.toggle("hidden", rows.length <= MAX);
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function renderTape() {
  const rows = whaleOnly ? trades.filter((t) => num(t.usdcSize || num(t.size) * num(t.price)) >= WHALE_LEG) : trades;
  const MAXT = 150;
  $("tape").innerHTML = rows
    .slice(0, MAXT)
    .map((t) => {
      const usd = num(t.usdcSize || num(t.size) * num(t.price));
      const whale = usd >= WHALE_LEG;
      const ts = new Date(num(t.timestamp) * 1000);
      const hhmm = isNaN(ts) ? "" : ts.toISOString().slice(5, 16).replace("T", " ");
      const buy = t.side === "BUY";
      const px = num(t.price) * 100;
      const slug = t.event_slug ? `https://polymarket.com/event/${t.event_slug}` : null;
      return `<div class="trade${whale ? " whale" : ""}">
        <span class="t">${hhmm}</span>
        <span class="${buy ? "side-buy" : "side-sell"}">${t.side}</span>
        <span class="px">${esc(t.outcome)} @ ${px.toFixed(1)}¢</span>
        <span class="mkt">${slug ? `<a href="${slug}" target="_blank" rel="noopener">${esc(t.title)}</a>` : esc(t.title)}</span>
        <span class="${whale ? "whale-tag" : "muted"}">${whale ? "🐋 " : ""}${fmtUsd(usd)}</span>
      </div>`;
    })
    .join("");
}

function cache(data) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), positions: data.positions, trades: data.trades })); } catch {}
}
function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY));
    if (c && Date.now() - c.ts < 3600000) return c;
  } catch {}
  return null;
}

async function load({ silent } = {}) {
  const btn = $("refresh");
  btn.disabled = true;
  if (!silent) $("updated").textContent = "refreshing…";
  try {
    const [p, t] = await Promise.all([
      fetchPages("positions", "sizeFilter=true", 4),
      fetchPages("trades", "", 4),
    ]);
    positions = p;
    trades = t;
    cache({ positions, trades });
    renderStats();
    renderPositions();
    renderTape();
    $("error-banner").classList.add("hidden");
    $("updated").textContent = `updated ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    const cached = loadCache();
    if (cached && !positions.length) {
      positions = cached.positions;
      trades = cached.trades;
      renderStats();
      renderPositions();
      renderTape();
    }
    const banner = $("error-banner");
    banner.textContent = `⚠️ Polymarket API hiccup (${e.message}) — showing ${cached ? "cached" : "last"} data. Retry shortly.`;
    banner.classList.remove("hidden");
    if (!silent || !positions.length) $("updated").textContent = `last attempt failed ${new Date().toLocaleTimeString()}`;
  } finally {
    btn.disabled = false;
  }
}

document.querySelectorAll("#pos-table th").forEach((th) =>
  th.addEventListener("click", () => {
    const k = th.dataset.sort;
    posSort = { key: k, dir: posSort.key === k && posSort.dir === "desc" ? "asc" : "desc" };
    renderPositions();
  })
);
$("pos-search").addEventListener("input", (e) => {
  posFilter = e.target.value;
  renderPositions();
});
$("whale-only").addEventListener("change", (e) => {
  whaleOnly = e.target.checked;
  renderTape();
});
$("refresh").addEventListener("click", () => load());

const cached = loadCache();
if (cached) {
  positions = cached.positions;
  trades = cached.trades;
  renderStats();
  renderPositions();
  renderTape();
  $("updated").textContent = `cached ${new Date(cached.ts).toLocaleTimeString()} — refreshing…`;
}
load();
setInterval(() => load({ silent: true }), 60000);
