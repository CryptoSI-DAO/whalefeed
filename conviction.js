/* WhaleFeed — Market Conviction Panel
 * Search a market → walk full tapes → signed books per wallet →
 * field P&L + credentials (leaderboard top-1000) → conviction score →
 * per-side STRONGEST 5 + FADE-LIST 5 (dumb-money radar).
 *
 * Honest-data rules (from polymarket-whale-tracking skill):
 * - P&L never from v2/user-pnl (polluted 100-1000x). Only market-panel reconstruction.
 * - Closed markets: realized from outcomePrices winners. Open markets: marked "unrealized".
 * - Zero-sum validation on closed subset before showing realized numbers.
 * - Credentials only from v2/leaderboard (top-1000); everyone else = "unproven".
 * - Full 40-char addresses always (Carl rule).
 * - MM-style flow is a flag, never an accusation.
 */
(function () {
  "use strict";

  var DATA = "https://data-api.polymarket.com";
  var GAMMA = "https://gamma-api.polymarket.com";
  var MAX_PAGES_PER_MARKET = 20;   // 500 rows/page → 10k fills cap
  var TAPE_CONC = 2;               // concurrent page fetches (skill: conc 6 got walled)
  var TAPE_DELAY_MS = 150;
  var FADE_FLOOR_USD = 200;        // minimum net flow to appear on any board
  var LB_CACHE_KEY = "wf_lb_cache_v1";
  var LB_CACHE_TTL = 30 * 60 * 1000;
  var currentMode = "live";   // "live" | "closed"
  var lastQuery = null;

  // ---------- pure core (node-testable via module.exports below) ----------

  function bookKey(conditionId, outcome) { return conditionId + "::" + outcome; }

  /** rows: trade rows for one or more markets. Returns Map proxy_wallet → wallet state. */
  function buildBooks(rows) {
    var wallets = new Map();
    function w(addr, name) {
      var k = addr.toLowerCase();
      if (!wallets.has(k)) wallets.set(k, {
        addr: addr, name: name || "", vol: 0, rounds: 0,
        books: new Map(),            // "cid::outcome" → {cash, shares, buyUsd, sellUsd, fills}
        outcomesPerMarket: new Map() // cid → Set(outcome)
      });
      var w0 = wallets.get(k);
      if (!w0.name && name) w0.name = name;
      return w0;
    }
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var size = parseFloat(r.size) || 0;
      var price = parseFloat(r.price) || 0;
      var usd = size * price;
      if (!usd || size <= 0) continue;
      var w0 = w(r.proxy_wallet, r.name || r.pseudonym);
      var cid = r.condition_id;
      var outcome = r.outcome;
      var k = bookKey(cid, outcome);
      var b = w0.books.get(k);
      if (!b) { b = { cash: 0, shares: 0, buyUsd: 0, sellUsd: 0, fills: 0, lots: [] }; w0.books.set(k, b); }
      var buy = r.side === "BUY";
      b.cash += buy ? -usd : usd;
      b.shares += buy ? size : -size;
      if (buy) {
        b.buyUsd += usd;
        b.lots.push([size, price]); // FIFO queue: holds [shares, perSharePrice], oldest first
      } else {
        b.sellUsd += usd;
        var need = size;
        while (need > 0.000001 && b.lots.length) {
          var lot = b.lots[0];
          var take = Math.min(lot[0], need);
          lot[0] -= take;
          need -= take;
          if (lot[0] <= 0.000001) b.lots.shift();
        }
      }
      b.fills++;
      w0.vol += usd;
      w0.rounds++;
      if (!w0.outcomesPerMarket.has(cid)) w0.outcomesPerMarket.set(cid, new Set());
      w0.outcomesPerMarket.get(cid).add(outcome);
    }
    return wallets;
  }

  /** outcomes: [{name, priceNow, winPrice(1|0|null)}] per market; cid → market info */
  function attachMarkets(wallets, marketsByCid) {
    wallets.forEach(function (w0) {
      var fieldVol = 0, fieldPnl = 0, realizedSum = 0, hasClosed = false, hasOpen = false;
      w0.books.forEach(function (b, key) {
        var parts = key.split("::");
        var cid = parts[0], outcome = parts[1];
        var m = marketsByCid[cid];
        if (!m) return;
        fieldVol += b.buyUsd + b.sellUsd;
        var p = m.outcomeMap[outcome]; // {priceNow, win}
        if (!p) return;
        var value = b.cash + b.shares * (m.closed ? p.win : p.priceNow);
        fieldPnl += value;
        if (m.closed) { realizedSum += value; hasClosed = true; }
        else hasOpen = true;
      });
      var mm = false;
      w0.outcomesPerMarket.forEach(function (set) { if (set.size >= 2) mm = true; });
      w0.mm = mm;
      w0.fieldPnl = fieldPnl;
      w0.fieldVol = fieldVol;
      w0.realizedSum = realizedSum;
      w0.hasClosed = hasClosed;
      w0.hasOpen = hasOpen;
    });
  }

  /** Σ realized over all wallets — must be ≈0 on a closed panel (fees residue). */
  function zeroSumCheck(wallets, totalClosedVol) {
    var sum = 0;
    wallets.forEach(function (w0) { sum += w0.realizedSum; });
    var denom = Math.max(totalClosedVol, 1);
    return { sum: sum, ratio: Math.abs(sum) / denom, pass: Math.abs(sum) / denom < 0.02 };
  }

  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }

  /**
   * Conviction score 0-100. Size = share of the wallet's LIVE BOOK (v2/value),
   * not raw dollars — a small roll going all-in outscores a whale's pocket change.
   * s = {netUsd, bankroll, creds:{pnl,volume,rank}|null, fieldPnl, fieldVol, mm}
   */
  function convictionScore(s) {
    var logN = clamp(Math.log10(1 + Math.max(s.netUsd, 0)) / Math.log10(1 + 5000), 0, 1);
    var pctN = 0;
    if (s.bankroll > 0) {
      var pct = s.netUsd / s.bankroll;          // can exceed 1 if their book imploded
      pctN = clamp(pct / 0.15, 0, 1);           // ≥15% of book on one outcome = full marks
    }
    var sizeN = 0.75 * pctN + 0.25 * logN;      // keep a little absolute signal
    var edgeN = 0, fieldN = 0, acctN = 0;
    if (s.creds && s.creds.volume > 0) {
      edgeN = clamp((clamp(s.creds.pnl / s.creds.volume, -0.05, 0.15) + 0.05) / 0.20, 0, 1);
    }
    if (s.fieldVol > 0) {
      fieldN = clamp((clamp(s.fieldPnl / s.fieldVol, -0.3, 0.5) + 0.3) / 0.8, 0, 1);
    }
    if (s.creds) {
      acctN = s.creds.pnl > 0 ? clamp(Math.log10(1 + s.creds.pnl) / 5, 0, 1) : 0;
    }
    var mmN = s.mm ? 0.5 : 1;
    return Math.round(
      35 * sizeN + 20 * edgeN + 20 * fieldN + 15 * acctN + 10 * mmN
    );
  }

  /** Phase 1: collect candidate entries per outcome (no scores yet). */
  function buildBoards(wallets, marketsByCid) {
    var sides = new Map(); // outcome → [entries]
    wallets.forEach(function (w0) {
      w0.books.forEach(function (b, key) {
        var parts = key.split("::");
        var cid = parts[0], outcome = parts[1];
        var m = marketsByCid[cid];
        if (!m) return;
        var netUsd = b.buyUsd - b.sellUsd;
        if (netUsd < FADE_FLOOR_USD) return;
        if (!sides.has(outcome)) sides.set(outcome, []);
        var creds = w0.creds || null;
        var entry = {
          addr: w0.addr, name: w0.name || "unknown", outcome: outcome,
          market: m.question || m.slug || cid.slice(0, 10),
          marketClosed: !!m.closed,
          netUsd: netUsd,
          priceNow: m.outcomeMap[outcome] ? m.outcomeMap[outcome].priceNow : null,
          vol: w0.vol, creds: creds, fieldPnl: w0.fieldPnl, fieldVol: w0.fieldVol, mm: w0.mm,
          hasOpen: w0.hasOpen, hasClosed: w0.hasClosed
        };
        entry.avgEntry = openAvgEntry(b);
        sides.get(outcome).push(entry);
      });
    });
    var boards = {};
    sides.forEach(function (list, outcome) {
      boards[outcome] = { candidates: list };
    });
    return boards;
  }

  /** Phase 2: fetch live-book bankrolls for candidate wallets, score, then slice boards. */
  function scoreBoards(boards, wallets, ui) {
    var need = new Map(); // addr → wallet state
    Object.keys(boards).forEach(function (outcome) {
      boards[outcome].candidates.forEach(function (e) {
        need.set(e.addr.toLowerCase(), wallets.get(e.addr.toLowerCase()));
      });
    });
    var addrs = Array.from(need.keys());
    ui && ui.status("fetching bankrolls for " + addrs.length + " candidate wallets…");
    var BANKROLL_CONC = 3;
    function fetchOne(addr) {
      return getJSON(DATA + "/v2/value?user=" + addr).then(function (d) {
        var w0 = need.get(addr);
        if (w0) w0.bankroll = (d && d.data && parseFloat(d.data.value)) || 0;
      }).catch(function () {
        var w0 = need.get(addr);
        if (w0) w0.bankroll = 0;
      });
    }
    var i = 0;
    function worker() {
      if (i >= addrs.length) return Promise.resolve();
      var addr = addrs[i++];
      return fetchOne(addr).then(function () {
        return new Promise(function (res) { setTimeout(res, 100); }).then(worker);
      });
    }
    var workers = [];
    for (var k = 0; k < BANKROLL_CONC; k++) workers.push(worker());
    return Promise.all(workers).then(function () {
      Object.keys(boards).forEach(function (outcome) {
        var list = boards[outcome].candidates;
        list.forEach(function (e) {
          var w0 = need.get(e.addr.toLowerCase());
          e.bankroll = w0 ? (w0.bankroll || 0) : 0;
          e.bookPct = e.bankroll > 0 ? e.netUsd / e.bankroll : null;
          e.score = convictionScore({
            netUsd: e.netUsd, bankroll: e.bankroll, creds: e.creds,
            fieldPnl: e.fieldPnl, fieldVol: e.fieldVol, mm: e.mm
          });
        });
        list.sort(function (a, b2) { return b2.score - a.score; });
        var strongest = list.slice(0, 5);
        var fadeable = list.filter(function (e) {
          return !e.mm && (!e.creds || e.creds.pnl < 0 || e.fieldPnl < 0);
        });
        fadeable.sort(function (a, b2) { return a.score - b2.score; });
        boards[outcome] = { strongest: strongest, fade: fadeable.slice(0, 5) };
      });
      return boards;
    });
  }

  /**
   * Avg entry of still-held shares via FIFO lot accounting over the tape.
   * b.lots is [shares, perSharePrice] oldest-first; sells consume from the front.
   * Exact cost basis of the open position, not an approximation.
   */
  function openAvgEntry(b) {
    if (b.shares <= 0.000001) return null;
    var cost = 0, sharesLeft = 0;
    for (var i = 0; i < b.lots.length; i++) {
      cost += b.lots[i][0] * b.lots[i][1];
      sharesLeft += b.lots[i][0];
    }
    if (sharesLeft <= 0) return null;
    return cost / sharesLeft;
  }

  // ---------- formatting ----------

  function fmtUsd(v) {
    var a = Math.abs(v), sign = v < 0 ? "-" : "";
    if (a >= 1e6) return sign + "$" + (a / 1e6).toFixed(2) + "M";
    if (a >= 1e3) return sign + "$" + (a / 1e3).toFixed(1) + "K";
    return sign + "$" + a.toFixed(0);
  }
  function fmtPct(x) { return (x * 100).toFixed(1) + "%"; }
  function fullAddr(a) { return a; } // Carl rule: never truncate

  // ---------- network layer ----------

  function getJSON(url) {
    return fetch(url, { headers: { "User-Agent": "whalefeed/1.0" } }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
      return r.json();
    });
  }

  function searchEvents(q) {
    return getJSON(GAMMA + "/public-search?q=" + encodeURIComponent(q) + "&limit_per_type=5")
      .then(function (d) { return (d && d.events) || []; });
  }

  /** Among search hits pick the event matching mode:
   *  "live" → most open markets; "closed" → most completed markets.
   *  Falls back to the other metric (with a note) if no candidate matches. */
  function pickEvent(candidates, mode) {
    var best = null;
    return Promise.all(candidates.slice(0, 4).map(function (c0) {
      return fetchEvent(c0.slug).then(function (full) {
        var ms = full.markets || [];
        var open = ms.filter(function (m) { return !m.closed; }).length;
        return { full: full, open: open, closed: ms.length - open, total: ms.length };
      }).catch(function () { return null; });
    })).then(function (results) {
      results.forEach(function (r) {
        if (!r) return;
        if (!best) { best = r; return; }
        var pri = mode === "closed" ? "closed" : "open";
        var sec = mode === "closed" ? "open" : "closed";
        if (r[pri] > best[pri] ||
            (r[pri] === best[pri] && r[sec] > best[sec]) ||
            (r[pri] === best[pri] && r[sec] === best[sec] && r.total > best.total)) best = r;
      });
      if (!best) return null;
      var matched = mode === "closed" ? best.closed : best.open;
      var note = null;
      if (matched === 0 && best.total > 0) {
        note = mode === "closed"
          ? "no completed markets found for this search — showing the closest live board"
          : "no live markets found for this search — showing the closest completed board";
      }
      return { full: best.full, note: note };
    });
  }

  function fetchEvent(slug) {
    return getJSON(GAMMA + "/events?slug=" + encodeURIComponent(slug)).then(function (evs) {
      if (!evs || !evs.length) throw new Error("event not found: " + slug);
      return evs[0];
    });
  }

  /** Real event start time: startTime (sports kickoff) → market gameStartTime → endDate.
   *  NEVER event.startDate — that's listing time (can be days/weeks early). */
  function eventStartTime(full) {
    var cands = [full.startTime];
    (full.markets || []).forEach(function (m) { if (m.gameStartTime) cands.push(m.gameStartTime); });
    cands.push(full.endDate);
    for (var i = 0; i < cands.length; i++) {
      if (!cands[i]) continue;
      var d = new Date(cands[i]);
      if (!isNaN(d.getTime())) return d;
    }
    return null;
  }

  function marketsIndex(eventObj) {
    var byCid = {}, totalClosedVol = 0;
    (eventObj.markets || []).forEach(function (m) {
      var cid = m.conditionId;
      if (!cid) return;
      var outcomes = JSON.parse(m.outcomes || "[]");
      var prices = JSON.parse(m.outcomePrices || "[]");
      var outcomeMap = {};
      outcomes.forEach(function (name, i) {
        outcomeMap[name] = {
          priceNow: parseFloat(prices[i]) || 0,
          win: m.closed ? (parseFloat(prices[i]) >= 0.999 ? 1 : 0) : null
        };
      });
      byCid[cid] = {
        question: m.question, closed: !!m.closed,
        slug: m.slug, outcomeMap: outcomeMap,
        volumeNum: parseFloat(m.volumeNum) || 0
      };
      if (m.closed) totalClosedVol += parseFloat(m.volumeNum) || 0;
    });
    return { byCid: byCid, totalClosedVol: totalClosedVol };
  }

  function fetchTapePage(cid, cursor) {
    var url = DATA + "/v2/trades?condition=" + cid + "&limit=500&takerOnly=false" +
      (cursor ? "&cursor=" + cursor : "");
    return getJSON(url);
  }

  /** Walks up to MAX_PAGES_PER_MARKET pages with politeness delay.
   * Envelope: {data:[…], pagination:{has_more, next_cursor}} (NOT .cursor). */
  function walkTape(cid, onProgress) {
    var rows = [], cursor = null, pages = 0, more = true;
    function step() {
      if (!more || pages >= MAX_PAGES_PER_MARKET) return Promise.resolve();
      return fetchTapePage(cid, cursor).then(function (d) {
        var batch = (d && d.data) || [];
        rows = rows.concat(batch);
        pages++;
        var pg = (d && d.pagination) || {};
        cursor = pg.next_cursor || null;
        more = !!cursor && !!pg.has_more && batch.length > 0;
        if (onProgress) onProgress(pages, rows.length);
        return new Promise(function (res) { setTimeout(res, TAPE_DELAY_MS); }).then(step);
      });
    }
    return step().then(function () { return { rows: rows, truncated: more }; });
  }

  function loadLeaderboard() {
    try {
      var c = JSON.parse(localStorage.getItem(LB_CACHE_KEY) || "null");
      if (c && Date.now() - c.ts < LB_CACHE_TTL && c.map) return Promise.resolve(c.map);
    } catch (e) { /* ignore */ }
    return getJSON(DATA + "/v2/leaderboard?window=all&limit=1000").then(function (d) {
      var map = {};
      ((d && d.data) || []).forEach(function (r) {
        map[(r.user_id || "").toLowerCase()] = { pnl: r.pnl || 0, volume: r.volume || 0, rank: r.rank || null, name: r.user_name || "" };
      });
      try { localStorage.setItem(LB_CACHE_KEY, JSON.stringify({ ts: Date.now(), map: map })); } catch (e) { /* quota */ }
      return map;
    });
  }

  // ---------- pipeline ----------

  function runPipeline(query, ui) {
    ui.status("searching markets…");
    lastQuery = query;
    return searchEvents(query).then(function (evs) {
      if (!evs.length) throw new Error("no events matched “" + query + "”");
      ui.status("picking the board (" + currentMode + ") from " + Math.min(evs.length, 4) + " matches…");
      return pickEvent(evs, currentMode).then(function (picked) {
        if (!picked) throw new Error("could not load any matching event");
        var full = picked.full;
        var ev = full;
        var idx = marketsIndex(full);
        var cids = Object.keys(idx.byCid);
        if (!cids.length) throw new Error("event has no resolvable markets");
        var allRows = [], truncated = false;
        ui.status("walking tape 0/" + cids.length + " markets…");
        // polite concurrency: two markets at a time
        function pairRun(a, b) {
          var jobs = [];
          if (a < cids.length) jobs.push(walkTape(cids[a], function (pages, n) {
            ui.status("walking tape — market " + (a + 1) + ": " + pages + "p / " + n + " fills");
          }).then(function (t) { allRows = allRows.concat(t.rows); truncated = truncated || t.truncated; }));
          if (b < cids.length) jobs.push(walkTape(cids[b], function (pages, n) {
            ui.status("walking tape — market " + (b + 1) + ": " + pages + "p / " + n + " fills");
          }).then(function (t) { allRows = allRows.concat(t.rows); truncated = truncated || t.truncated; }));
          return Promise.all(jobs).then(function () { return Math.max(a, b) + 1; });
        }
        var truncated = false;
        function loop(i) {
          if (i >= cids.length) return Promise.resolve();
          return pairRun(i, i + 1).then(function (nxt) {
            ui.status("tape walk " + Math.min(nxt, cids.length) + "/" + cids.length + " markets — " + allRows.length + " fills");
            return loop(nxt);
          });
        }
        return loop(0).then(function () {
          return loadLeaderboard().then(function (lbMap) {
            ui.status("building books — " + allRows.length + " fills…");
            var wallets = buildBooks(allRows);
            wallets.forEach(function (w0) { w0.creds = lbMap[w0.addr.toLowerCase()] || null; });
            attachMarkets(wallets, idx.byCid);
            var zs = zeroSumCheck(wallets, idx.totalClosedVol);
            var boards = buildBoards(wallets, idx.byCid);
            return scoreBoards(boards, wallets, ui).then(function (scored) {
              return {
                event: { title: full.title, slug: full.slug, tags: (full.tags || []).map(function (t) { return t.label; }) },
                startTime: (function () { var d = eventStartTime(full); return d ? d.toISOString() : null; })(),
                mode: currentMode,
                modeNote: picked.note,
                markets: idx.byCid, nMarkets: cids.length,
                nFills: allRows.length, nWallets: wallets.size,
                truncated: truncated, zeroSum: zs,
                boards: scored
              };
            });
          });
        });
      });
    });
  }

  // ---------- UI ----------

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function credsBadge(creds) {
    if (!creds) return el("span", "cred unproven", "unproven");
    var cls = creds.pnl > 0 ? "cred pos" : "cred neg";
    var txt = "#" + creds.rank + " · " + fmtUsd(creds.pnl) + " pnl · " + fmtUsd(creds.volume) + " vol";
    return el("span", cls, txt);
  }

  function fmtUsdFull(v) {
    var sign = v < 0 ? "-" : "";
    return sign + "$" + Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 2 });
  }

  function convDetailRow(e0) {
    var tr = el("tr", "conv-detail");
    var td = el("td");
    td.colSpan = 10;
    var dl = el("dl");
    function kv(k, v) { dl.appendChild(el("dt", null, k)); dl.appendChild(el("dd", null, v)); }
    kv("Side", e0.outcome);
    kv("Market", String(e0.market || "") + (e0.marketClosed ? " (closed)" : " (open)"));
    kv("Net flow", fmtUsdFull(e0.netUsd));
    kv("Wallet book", e0.bankroll ? fmtUsdFull(e0.bankroll) : "no live book data");
    kv("Share of book", e0.bookPct != null ? (e0.bookPct * 100).toFixed(1) + "%" : "n/a");
    kv("Avg entry", e0.avgEntry != null ? fmtPct(e0.avgEntry) : "n/a");
    kv("Price now", e0.priceNow != null ? fmtPct(e0.priceNow) : "n/a");
    kv("Wallet tape volume", fmtUsd(e0.vol));
    var fp = fmtUsd(e0.fieldPnl) + (e0.hasOpen && !e0.hasClosed ? " (unrealized)" : "");
    kv("Field P&L", fp);
    kv("Field volume", fmtUsd(e0.fieldVol));
    kv("Credentials", e0.creds
      ? "#" + e0.creds.rank + " · " + fmtUsdFull(e0.creds.pnl) + " pnl · " + fmtUsd(e0.creds.volume) + " vol"
      : "unproven (outside leaderboard top 1000)");
    kv("Flags", e0.mm ? "MM-style flow (two-sided books)" : "none");
    td.appendChild(dl);
    td.appendChild(el("code", "addr-full", e0.addr));
    tr.appendChild(td);
    return tr;
  }

  function boardTable(list, kind) {
    var wrap = el("div", "conv-table-wrap");
    var tbl = el("table", "conv-table");
    tbl.appendChild(el("thead", null, null));
    tbl.tHead.innerHTML = "<tr><th>#</th><th>Wallet</th><th>Address</th><th class='num'>Net</th><th class='num'>% of Book</th><th class='num'>Avg→Now</th><th class='num'>Score</th><th>Credentials</th><th class='num'>Field P&L</th><th>Flags</th></tr>";
    var tb = el("tbody");
    if (!list.length) {
      var tr0 = el("tr"); var td0 = el("td", "muted", kind === "fade" ? "no fade candidates on this side" : "no qualifying positions");
      td0.colSpan = 10; tr0.appendChild(td0); tb.appendChild(tr0);
    }
    list.forEach(function (e0, i) {
      var tr = el("tr", "conv-row" + (kind === "fade" ? " fade-row" : ""));
      tr.setAttribute("role", "button");
      tr.setAttribute("tabindex", "0");
      tr.setAttribute("aria-expanded", "false");
      tr.setAttribute("title", "click for full address and raw numbers");
      function toggleRow() {
        var next = tr.nextElementSibling;
        var isOpen = next && next.classList.contains("conv-detail");
        if (isOpen) { next.remove(); tr.setAttribute("aria-expanded", "false"); tr.classList.remove("open"); }
        else { tr.after(convDetailRow(e0)); tr.setAttribute("aria-expanded", "true"); tr.classList.add("open"); }
      }
      tr.addEventListener("click", toggleRow);
      tr.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggleRow(); }
      });
      tr.appendChild(el("td", null, String(i + 1)));
      var nameTd = el("td", null, e0.name);
      nameTd.appendChild(el("div", "mkt-sub muted", (e0.marketClosed ? "" : "⏳ ") + String(e0.market || "").slice(0, 44)));
      tr.appendChild(nameTd);
      var addrTd = el("td", "addr", fullAddr(e0.addr));
      tr.appendChild(addrTd);
      tr.appendChild(el("td", "num" + (e0.netUsd >= 0 ? " up" : " down"), fmtUsd(e0.netUsd)));
      tr.appendChild(el("td", "num", e0.bookPct != null ? (e0.bookPct > 9.99 ? ">999%" : fmtPct(e0.bookPct)) : "n/a"));
      var pn = (e0.avgEntry != null ? fmtPct(e0.avgEntry) : "n/a") + " → " + (e0.priceNow != null ? fmtPct(e0.priceNow) : "n/a");
      tr.appendChild(el("td", "num", pn));
      var scoreTd = el("td", "num");
      var bar = el("div", "scorebar" + (kind === "fade" ? " fadebar" : ""));
      bar.appendChild(el("div", "scorefill", "")).style.width = e0.score + "%";
      scoreTd.appendChild(bar);
      scoreTd.appendChild(el("span", "scorenum", String(e0.score)));
      tr.appendChild(scoreTd);
      var credTd = el("td"); credTd.appendChild(credsBadge(e0.creds)); tr.appendChild(credTd);
      var fp = e0.hasOpen && !e0.hasClosed ? "~" : "";
      tr.appendChild(el("td", "num" + (e0.fieldPnl >= 0 ? " up" : " down"), fp + fmtUsd(e0.fieldPnl)));
      var flags = el("td");
      if (e0.mm) flags.appendChild(el("span", "flag mm", "MM-style"));
      if (!e0.creds) flags.appendChild(el("span", "flag", "no leaderboard"));
      tr.appendChild(flags);
      tb.appendChild(tr);
    });
    tbl.appendChild(tb);
    wrap.appendChild(tbl);
    return wrap;
  }

  function renderResult(res, container) {
    container.innerHTML = "";
    var head = el("div", "conv-head");
    var modeTag = res.mode === "closed" ? " ✅ completed board" : " ⏳ live board";
    var t = el("h3", null, "🔥 " + res.event.title + modeTag);
    head.appendChild(t);
    if (res.startTime) {
      var start = new Date(res.startTime);
      var now = new Date();
      var mins = (start - now) / 60000;
      var timeStr;
      if (res.mode !== "closed" && mins > 0 && mins < 24 * 60) {
        timeStr = mins < 1 ? "starting now" : mins < 90 ? "starts in " + Math.round(mins) + " min" : "starts in " + (mins / 60).toFixed(1) + " h";
      } else {
        timeStr = start.toLocaleString(undefined, {
          weekday: "short", month: "short", day: "numeric",
          hour: "2-digit", minute: "2-digit"
        });
      }
      var utc = " (" + start.toUTCString().slice(17, 22) + " UTC)";
      head.appendChild(el("div", "conv-start", "kickoff " + timeStr + utc));
    }
    var meta = el("div", "muted conv-meta",
      res.nMarkets + " markets · " + res.nFills.toLocaleString() + " fills · " + res.nWallets.toLocaleString() + " wallets" +
      (res.truncated ? " · tape truncated at page cap" : ""));
    head.appendChild(meta);
    if (res.modeNote) {
      head.appendChild(el("div", "conv-note", "ℹ️ " + res.modeNote));
    }
    var zs = res.zeroSum;
    var val = el("div", "conv-validate " + (zs.pass ? "ok" : "bad"),
      zs.pass
        ? "✓ zero-sum check passed (Σ realized " + fmtUsd(zs.sum) + ", " + (zs.ratio * 100).toFixed(2) + "% of closed volume)"
        : "⚠ zero-sum check FAILED (Σ realized " + fmtUsd(zs.sum) + ") — realized numbers below may be unreliable");
    head.appendChild(val);
    container.appendChild(head);

    Object.keys(res.boards).forEach(function (outcome) {
      var b = res.boards[outcome];
      var sec = el("div", "conv-side");
      var sideTitle = el("h4", null, "Side: " + outcome);
      sec.appendChild(sideTitle);
      sec.appendChild(el("div", "conv-board-label strong", "🟢 Strongest 5"));
      sec.appendChild(boardTable(b.strongest, "strong"));
      sec.appendChild(el("div", "conv-board-label fade", "🔴 Fade-list 5 (weak money on this side)"));
      sec.appendChild(boardTable(b.fade, "fade"));
      container.appendChild(sec);
    });
  }

  function init() {
    var host = document.getElementById("conviction");
    if (!host) return;
    host.innerHTML = "";
    var head = el("div", "panel-head");
    var h2 = el("h2", null, "Market conviction");
    head.appendChild(h2);
    var form = el("form", "conv-form");
    form.setAttribute("id", "conv-form");
    var input = el("input");
    input.type = "search"; input.placeholder = "search a market — e.g. fed rate december…"; input.autocomplete = "off";
    form.appendChild(input);
    var btn = el("button", null, "Analyze");
    form.appendChild(btn);
    head.appendChild(form);
    var seg = el("div", "seg conv-seg");
    seg.setAttribute("id", "conv-mode");
    seg.setAttribute("title", "Live = boards with open markets · Completed = resolved boards (realized P&L)");
    var bLive = el("button", null, "Live");
    bLive.type = "button"; bLive.setAttribute("data-mode", "live"); bLive.className = "active";
    var bDone = el("button", null, "Completed");
    bDone.type = "button"; bDone.setAttribute("data-mode", "closed");
    seg.appendChild(bLive); seg.appendChild(bDone);
    head.appendChild(seg);
    host.appendChild(head);
    var status = el("div", "conv-status muted", "search a market to build the conviction panel");
    host.appendChild(status);
    var out = el("div", "conv-out");
    host.appendChild(out);

    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var q = input.value.trim();
      if (!q) return;
      startRun(q, status, out);
    });

    function startRun(q, statusEl, outEl) {
      statusEl.textContent = "starting…";
      outEl.innerHTML = "";
      runPipeline(q, { status: function (s) { statusEl.textContent = s; } })
        .then(function (res) {
          statusEl.textContent = "";
          renderResult(res, outEl);
        })
        .catch(function (e2) {
          statusEl.textContent = "❌ " + (e2 && e2.message ? e2.message : e2);
        });
    }

    seg.addEventListener("click", function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest("button[data-mode]") : null;
      if (!b) return;
      var mode = b.getAttribute("data-mode");
      if (mode === currentMode) return;
      currentMode = mode;
      Array.prototype.forEach.call(seg.querySelectorAll("button"), function (x) {
        x.className = x === b ? "active" : "";
      });
      if (lastQuery) startRun(lastQuery, status, out);   // re-run the same search on the other board type
    });
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
  }

  // node-testable core export
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      buildBooks: buildBooks, attachMarkets: attachMarkets, zeroSumCheck: zeroSumCheck,
      convictionScore: convictionScore, buildBoards: buildBoards, scoreBoards: scoreBoards,
      marketsIndex: marketsIndex, openAvgEntry: openAvgEntry, fmtUsd: fmtUsd
    };
  }
})();
