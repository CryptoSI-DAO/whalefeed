/* WhaleFeed — client-side Polymarket whale tracker. No backend, no keys. */
const DEFAULT_WALLET = "0xd218e474776403a330142299f7796e8ba32eb5c9"; // cigarettes
const PRESETS = [{ name: "cigarettes 🐋", addr: DEFAULT_WALLET }];
const API = "https://data-api.polymarket.com/v2";
const WHALE_LEG = 1000;
const LS_CUSTOM = "whalefeed_custom_wallets";
const LS_LAST = "whalefeed_last_wallet";

let wallet = resolveWallet();
let walletMeta = null; // {name} from gamma profile search, best-effort

function resolveWallet() {
  const u = new URLSearchParams(location.search).get("wallet");
  if (u && /^0x[a-fA-F0-9]{40}$/.test(u.trim())) return u.trim().toLowerCase();
  try {
    const last = localStorage.getItem(LS_LAST);
    if (last && /^0x[a-fA-F0-9]{40}$/.test(last)) return last;
  } catch {}
  return DEFAULT_WALLET;
}
function customWallets() {
  try { return JSON.parse(localStorage.getItem(LS_CUSTOM)) || []; } catch { return []; }
}
function saveCustom(addr, name) {
  const list = customWallets().filter((w) => w.addr !== addr);
  list.unshift({ addr, name: name || null });
  try { localStorage.setItem(LS_CUSTOM, JSON.stringify(list.slice(0, 10))); } catch {}
}

let NAME_INDEX = null;
async function loadNameIndex() {
  if (NAME_INDEX) return NAME_INDEX;
  try {
    const r = await fetch("names.json");
    if (r.ok) NAME_INDEX = await r.json();
  } catch {}
  return NAME_INDEX || [];
}

async function resolveInput(raw) {
  const input = String(raw || "").trim();
  if (!input) throw new Error("enter a name, 0x address, or polymarket.com/profile/… URL");
  const m = input.match(/0x[a-fA-F0-9]{40}/);
  if (m) return m[0].toLowerCase(); // bare address or extracted from a profile URL
  const idx = await loadNameIndex();
  const q = input.toLowerCase().replace(/^@/, "");
  const hits = idx.filter((e) => e.n.toLowerCase().includes(q)).sort((a, b) => b.v - a.v);
  if (!hits.length) throw new Error(`no wallet named "${input}" in our index — open their polymarket.com/profile page and paste the 0x address`);
  const exact = hits.find((e) => e.n.toLowerCase() === q);
  if (!exact && hits.length > 1) {
    const list = hits.slice(0, 8).map((e) => `• ${e.n} ($${(e.v / 1000).toFixed(0)}K tape)`).join("  ");
    throw new Error(`${hits.length} matches — ${list} …paste the full 0x address to be sure`);
  }
  return (exact || hits[0]).a;
}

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
const usd = (t) => num(t.usdcSize) || num(t.size) * num(t.price);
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
    const u = `${API}/${path}?user=${wallet}&limit=500&${params}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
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
let tapeRange = "today";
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

function tapeWindowCutoff() {
  const nowSec = Date.now() / 1000;
  if (tapeRange === "today") {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).getTime() / 1000;
  }
  if (tapeRange === "7d") return nowSec - 7 * 86400;
  return 0; // "all"
}

function renderTape() {
  const cutoff = tapeWindowCutoff();
  const inRange = trades.filter((t) => num(t.timestamp) >= cutoff);
  const rows = whaleOnly ? inRange.filter((t) => usd(t) >= WHALE_LEG) : inRange;
  const MAXT = 400;
  $("tape-count").textContent = `(${rows.length}${rows.length >= MAXT ? "+" : ""})`;
  const oldestFetched = trades.length ? num(trades[trades.length - 1].timestamp) : 0;
  const note = $("tape-note");
  if (cutoff > 0 && (oldestFetched > cutoff || rows.length >= MAXT)) {
    const missing = oldestFetched > cutoff;
    note.textContent = missing
      ? `coverage note: fetched tape reaches ${new Date(oldestFetched * 1000).toISOString().slice(0, 10)} — earlier ${tapeRange === "today" ? "trades" : "history"} not loaded (Polymarket page cap)`
      : `showing newest ${MAXT} of ${rows.length} trades in range`;
    note.classList.remove("hidden");
  } else {
    note.classList.add("hidden");
  }
  $("tape").innerHTML = rows
    .slice(0, MAXT)
    .map((t) => {
      const usdAmt = usd(t);
      const whale = usdAmt >= WHALE_LEG;
      const ts = new Date(num(t.timestamp) * 1000);
      const full = ts.toISOString().slice(0, 16).replace("T", " ");
      const hhmm = tapeRange === "today" ? full.slice(11) : full;
      const buy = t.side === "BUY";
      const px = num(t.price) * 100;
      const slug = t.event_slug ? `https://polymarket.com/event/${t.event_slug}` : null;
      return `<div class="trade${whale ? " whale" : ""}">
        <span class="t">${hhmm}</span>
        <span class="${buy ? "side-buy" : "side-sell"}">${t.side}</span>
        <span class="px">${esc(t.outcome)} @ ${px.toFixed(1)}¢</span>
        <span class="mkt">${slug ? `<a href="${slug}" target="_blank" rel="noopener">${esc(t.title)}</a>` : esc(t.title)}</span>
        <span class="${whale ? "whale-tag" : "muted"}">${whale ? "🐋 " : ""}${fmtUsd(usdAmt)}</span>
      </div>`;
    })
    .join("");
}

function cacheKey() { return `whalefeed_cache_${wallet}`; }
function cache(data) {
  try { localStorage.setItem(cacheKey(), JSON.stringify({ ts: Date.now(), positions: data.positions, trades: data.trades })); } catch {}
}
function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem(cacheKey()));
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
document.querySelectorAll("#tape-range button").forEach((b) =>
  b.addEventListener("click", () => {
    tapeRange = b.dataset.range;
    document.querySelectorAll("#tape-range button").forEach((x) => x.classList.toggle("active", x === b));
    renderTape();
  })
);
$("whale-only").addEventListener("change", (e) => {
  whaleOnly = e.target.checked;
  renderTape();
});
function shortAddr(a) { return `${a.slice(0, 6)}…${a.slice(-4)}`; }

function renderWalletHeader() {
  const name = displayName();
  const nameEl = $("wallet-name");
  nameEl.textContent = name;
  nameEl.title = "click to rename this whale";
  const link = $("wallet-link");
  link.textContent = `${shortAddr(wallet)} ↗`;
  link.href = `https://polymarket.com/profile/${wallet}`;
}
function displayName() {
  if (walletMeta && walletMeta.name) return walletMeta.name;
  if (wallet === DEFAULT_WALLET) return "cigarettes 🐋";
  const c = customWallets().find((w) => w.addr === wallet);
  return (c && c.name) || shortAddr(wallet);
}
$("wallet-name").addEventListener("click", () => {
  if (wallet === DEFAULT_WALLET) return; // preset keeps its legendary name
  const n = prompt("Nickname for this whale:", displayName());
  if (n && n.trim()) {
    saveCustom(wallet, n.trim());
    walletMeta = { name: n.trim() };
    renderWalletHeader();
    renderPresetSelect();
  }
});

function renderPresetSelect() {
  const sel = $("wallet-preset");
  const all = [...PRESETS, ...customWallets().filter((c) => !PRESETS.some((p) => p.addr === c.addr))];
  sel.innerHTML = `<option value="">saved whales…</option>` +
    all.map((w) => `<option value="${w.addr}" ${w.addr === wallet ? "selected" : ""}>${esc(w.name || shortAddr(w.addr))}</option>`).join("");
}

async function fetchWalletName(addr) {
  // Polymarket auth-gates all name APIs — use OUR tape-harvested index instead
  const idx = await loadNameIndex();
  const hit = idx.find((e) => e.a === addr);
  return hit ? hit.n : null;
}

function setWallet(addr, { fromList } = {}) {
  addr = String(addr).trim().toLowerCase();
  if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) {
    const banner = $("error-banner");
    banner.textContent = "That doesn't look like a Polymarket wallet — paste a 0x + 40 hex characters.";
    banner.classList.remove("hidden");
    return;
  }
  wallet = addr;
  walletMeta = null;
  try { localStorage.setItem(LS_LAST, addr); } catch {}
  const u = new URL(location);
  u.searchParams.set("wallet", addr);
  history.replaceState(null, "", u);
  $("wallet-input").value = "";
  $("error-banner").classList.add("hidden");
  renderPresetSelect();
  renderWalletHeader();
  positions = [];
  trades = [];
  renderStats();
  renderPositions();
  renderTape();
  $("updated").textContent = `loading ${shortAddr(addr)}…`;
  load();
  fetchWalletName(addr).then((n) => {
    if (n) walletMeta = { name: n };
    if (!fromList) saveCustom(addr, n);
    renderWalletHeader();
    renderPresetSelect();
  });
}

$("wallet-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    setWallet(await resolveInput($("wallet-input").value));
  } catch (err) {
    const banner = $("error-banner");
    banner.textContent = err.message;
    banner.classList.remove("hidden");
  }
});
$("wallet-preset").addEventListener("change", (e) => {
  if (e.target.value) setWallet(e.target.value, { fromList: true });
});
$("refresh").addEventListener("click", () => load());
loadNameIndex().then((idx) => {
  $("name-list").innerHTML = idx
    .slice(0, 3000)
    .map((e) => `<option value="${esc(e.n)}">`)
    .join("");
});

const cached = loadCache();
if (cached) {
  positions = cached.positions;
  trades = cached.trades;
  renderStats();
  renderPositions();
  renderTape();
  $("updated").textContent = `cached ${new Date(cached.ts).toLocaleTimeString()} — refreshing…`;
}
renderWalletHeader();
renderPresetSelect();
if (wallet !== DEFAULT_WALLET) {
  fetchWalletName(wallet).then((n) => {
    if (n) {
      walletMeta = { name: n };
      saveCustom(wallet, n);
      renderWalletHeader();
      renderPresetSelect();
    }
  });
}
load();
setInterval(() => load({ silent: true }), 60000);
