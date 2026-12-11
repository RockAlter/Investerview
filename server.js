'use strict';
// InvestorView local server: serves the app and proxies free market data (Yahoo Finance
// public chart endpoints) so the browser does not hit CORS limits. No dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');

// command-line options: --port=5178  --ibkr=https://localhost:5000  --mcp  --browser (open in the default browser instead of the app window)  --no-open
const argVal = (name) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const PORT = Number(argVal('port') || process.env.PORT) || 5178;
const PUB = path.join(__dirname, 'public');
const YH = 'https://query1.finance.yahoo.com';
// A complete browser-style header set: Yahoo turns away requests with a bare or unusual User-Agent on some networks.
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*', 'Accept-Language': 'en-US,en;q=0.9',
};
const INTERVALS = new Set(['1m', '5m', '15m', '60m', '1d', '1wk', '1mo']);
const RANGES = new Set(['1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'max']);
const SYMBOL_RE = /^[A-Za-z0-9.\-=^]{1,20}$/;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };

// ---- tiny promise cache -------------------------------------------------
const cache = new Map();
function cached(key, ttlMs, fn) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.exp > now) return hit.p;
  if (cache.size > 800) for (const [k, v] of cache) if (v.exp <= now) cache.delete(k);
  const p = fn();
  cache.set(key, { exp: now + ttlMs, p, at: now });
  p.catch(() => cache.delete(key));
  return p;
}
// refresh button: forget these symbols' cached Yahoo bars so the next request fetches new ones. Entries younger than
// 5 s are kept (repeated clicks cost nothing), and so are backup-source entries (no `at`), which are asked less often on purpose.
function freshen(symbols) {
  const now = Date.now(), want = new Set(symbols);
  for (const [k, v] of cache) if (k.startsWith('c|') && v.at && now - v.at > 5000 && want.has(k.split('|')[1])) cache.delete(k);
}

// Yahoo refuses some requests (HTTP 401/403/429) depending on the network they come from.
// So each request can be tried four ways: two server names, each without and then with a
// session cookie + "crumb" token, the way Yahoo's own web pages call it. The first way that
// works is remembered. If every way is refused, further requests fail fast for 30 seconds
// instead of hammering Yahoo.
const YH_HOSTS = [YH, 'https://query2.finance.yahoo.com'];
const YH_STEPS = [[0, false], [1, false], [0, true], [1, true]]; // [host index, use cookie + crumb]
const REFUSED = new Set([401, 403, 429]);
const YH_TEST_FAIL = Number(argVal('yahoo-test-fail') || process.env.YH_TEST_FAIL) || 0; // testing only: pretend the first N ways are refused
let yhStart = 0, yhBlockedUntil = 0, yhBlockedMsg = '', yhAuth = null;
// an error meaning "Yahoo itself is unavailable" (as opposed to "Yahoo answered: unknown symbol"): candles() then tries the backup sources
const down = (msg) => Object.assign(new Error(msg), { unavailable: true });

async function yhSession() {
  if (yhAuth && yhAuth.exp > Date.now()) return yhAuth;
  const r = await fetch('https://fc.yahoo.com/', { headers: HEADERS, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const cookie = (r.headers.getSetCookie ? r.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error('no session cookie');
  let crumb = '';
  for (const host of YH_HOSTS) {
    try {
      const c = await fetch(host + '/v1/test/getcrumb', { headers: { ...HEADERS, Cookie: cookie }, signal: AbortSignal.timeout(10000) });
      const text = c.ok ? (await c.text()).trim() : '';
      if (text && text.length < 40 && !text.includes('<')) { crumb = text; break; }
    } catch { /* try the other host */ }
  }
  yhAuth = { cookie, crumb, exp: Date.now() + 3600e3 };
  return yhAuth;
}
async function yhAttempt(step, pathname) {
  const [hostI, useAuth] = YH_STEPS[step];
  if (step < YH_TEST_FAIL) return { status: 403, json: null, text: 'simulated refusal' };
  let url = YH_HOSTS[hostI] + pathname, headers = HEADERS;
  if (useAuth) {
    const a = await yhSession();
    headers = { ...HEADERS, Cookie: a.cookie };
    if (a.crumb) url += (pathname.includes('?') ? '&' : '?') + 'crumb=' + encodeURIComponent(a.crumb);
  }
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* an error page, not data */ }
  return { status: r.status, json, text };
}
async function yahoo(pathname) {
  if (Date.now() < yhBlockedUntil) throw down(yhBlockedMsg);
  let lastStatus = 0, lastMsg = '', refusedAll = true, netFails = 0;
  for (let k = 0; k < YH_STEPS.length; k++) {
    const step = (yhStart + k) % YH_STEPS.length;
    let a;
    try { a = await yhAttempt(step, pathname); } catch (e) {
      lastMsg = e.message || 'network error'; refusedAll = false;
      if (++netFails >= 2) break; // both servers unreachable: the cookie routes use the same servers
      continue;
    }
    const err = a.json && a.json.chart && a.json.chart.error;
    if (err) throw new Error(err.description || 'Data source error'); // a real answer, e.g. unknown symbol
    if (a.status >= 200 && a.status < 300 && a.json) { yhStart = step; return a.json; }
    lastStatus = a.status;
    if (!REFUSED.has(a.status)) { refusedAll = false; if (a.status < 500) break; }
  }
  const msg = lastStatus ? `Data source returned ${lastStatus}` : `Could not reach the data source (${lastMsg})`;
  if (lastStatus ? refusedAll : netFails >= 2) { yhBlockedUntil = Date.now() + (lastStatus ? 30000 : 60000); yhBlockedMsg = msg; }
  throw down(msg);
}

// ---- backup data sources --------------------------------------------------
// Used only when Yahoo refuses or cannot be reached. All are public endpoints that need no key:
// Binance and Coinbase (crypto) and Nasdaq (US stocks and ETFs: daily, weekly, monthly). Each returns bars in the shape candles() uses,
// or null when it does not cover the symbol.
const RANGE_DAYS = { '1d': 1, '5d': 5, '1mo': 31, '3mo': 92, '6mo': 183, '1y': 366, '2y': 731, '5y': 1827, '10y': 3653 };
const STEP = { '1m': 60, '5m': 300, '15m': 900, '60m': 3600 };
async function getJson(url, headers) {
  const r = await fetch(url, { headers: { ...HEADERS, ...headers }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
// weekly bars are stamped with their Monday and monthly bars with the 1st, as Yahoo does, so drawings line up whichever source is in use
const weekStart = (t) => t - ((new Date(t * 1000).getUTCDay() + 6) % 7) * 86400;
const monthStart = (t) => { const d = new Date(t * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000; };
function regroup(bars, interval) { // daily bars -> weekly or monthly
  if (interval === '1d') return bars;
  const key = interval === '1wk' ? weekStart : monthStart, out = [];
  for (const b of bars) {
    const t = key(b.time), last = out[out.length - 1];
    if (last && last.time === t) { last.high = Math.max(last.high, b.high); last.low = Math.min(last.low, b.low); last.close = b.close; last.volume += b.volume; }
    else out.push({ ...b, time: t });
  }
  return out;
}

const BN_IV = { '1m': '1m', '5m': '5m', '15m': '15m', '60m': '1h', '1d': '1d', '1wk': '1w', '1mo': '1M' };
const CRYPTO_RE = /^([A-Z0-9]{2,10})-USD$/;
async function binance(symbol, interval, days) {
  const m = CRYPTO_RE.exec(symbol);
  if (!m) return null;
  const secs = STEP[interval] || { '1d': 86400, '1wk': 604800, '1mo': 2592000 }[interval];
  const need = days ? Math.ceil(days * 86400 / secs) : 3000;
  const rows = [];
  let end = '';
  for (let page = 0; page < 3 && rows.length < need; page++) { // 1000 bars a page, newest first
    const j = await getJson(`https://data-api.binance.vision/api/v3/klines?symbol=${m[1]}USDT&interval=${BN_IV[interval]}&limit=1000${end}`);
    if (!Array.isArray(j) || !j.length) break;
    rows.unshift(...j);
    if (j.length < 1000) break;
    end = '&endTime=' + (j[0][0] - 1);
  }
  return { type: 'CRYPTOCURRENCY', currency: 'USD', exchange: 'Binance', bars: rows.map((k) => ({ time: k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] })) };
}
async function coinbase(symbol, interval) {
  const m = CRYPTO_RE.exec(symbol);
  if (!m) return null;
  const j = await getJson(`https://api.exchange.coinbase.com/products/${m[1]}-USD/candles?granularity=${STEP[interval] || 86400}`);
  if (!Array.isArray(j)) return null;
  const bars = j.map((k) => ({ time: k[0], open: k[3], high: k[2], low: k[1], close: k[4], volume: k[5] })).sort((a, b) => a.time - b.time);
  return { type: 'CRYPTOCURRENCY', currency: 'USD', exchange: 'Coinbase', bars: STEP[interval] ? bars : regroup(bars, interval) };
}

const US_RE = /^[A-Z]{1,5}(-[A-Z]{1,2})?$/;
async function nasdaq(symbol, interval, days) {
  if (STEP[interval] || !US_RE.test(symbol)) return null;
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const n = (s) => parseFloat(String(s).replace(/[$,]/g, ''));
  for (const cls of ['stocks', 'etf']) {
    const j = await getJson(`https://api.nasdaq.com/api/quote/${symbol.replace('-', '.')}/historical?assetclass=${cls}&fromdate=${iso(Date.now() - (days || 3653) * 86400e3)}&todate=${iso(Date.now() + 86400e3)}&limit=9999`);
    const rows = j && j.data && j.data.tradesTable && j.data.tradesTable.rows;
    if (!rows || !rows.length) continue;
    const bars = [];
    for (const r of rows) {
      const [mo, da, yr] = String(r.date).split('/').map(Number);
      const bar = { time: Date.UTC(yr, mo - 1, da) / 1000, open: n(r.open), high: n(r.high), low: n(r.low), close: n(r.close), volume: n(r.volume) || 0 };
      if (isFinite(bar.time) && bar.open > 0 && bar.high > 0 && bar.low > 0 && bar.close > 0) bars.push(bar);
    }
    bars.sort((a, b) => a.time - b.time);
    return { type: cls === 'etf' ? 'ETF' : 'EQUITY', currency: 'USD', exchange: '', bars: regroup(bars, interval) };
  }
  return null;
}
// The overnight session (9 pm - 4 am ET, on Nasdaq and NYSE Arca since 6 December 2026; the trading day now starts at
// 9 pm the evening before). Yahoo has no bars for it, but Nasdaq's intraday chart has one price and volume per minute
// for the current trading day, overnight included, for US stocks and ETFs. Only the latest night is available.
// Each point: { t: ET wall-clock time in seconds (the convention the charts use), p: price, v: volume }.
function overnightMinutes(symbol) {
  return cached('night|' + symbol, 60000, async () => {
    if (!US_RE.test(symbol)) return [];
    for (const cls of ['stocks', 'etf']) {
      let j = null;
      try {
        const r = await fetch(`https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol.replace('-', '.'))}/chart?assetclass=${cls}&charttype=rs`,
          { headers: { ...HEADERS, Origin: 'https://www.nasdaq.com', Referer: 'https://www.nasdaq.com/' }, signal: AbortSignal.timeout(5000) }); // short: a chart must not wait long for this
        if (r.ok) j = await r.json();
      } catch { return []; } // unreachable: no overnight bars this time (remembered for a minute)
      const pts = j && j.data && Array.isArray(j.data.chart) ? j.data.chart : null;
      if (!pts || !pts.length) continue; // not this asset class: try the other
      const out = [];
      for (const q of pts) {
        const t = Math.round(q.x / 1000), h = Math.floor((t % 86400) / 3600), p = Number(q.y);
        if ((h >= 20 || h < 4) && p > 0) out.push({ t, p, v: Number(q.w) || 0 });
      }
      return out;
    }
    return [];
  });
}
const BACKUPS = [['Binance', binance], ['Coinbase', coinbase], ['Nasdaq', nasdaq]];
async function backupCandles(symbol, interval, range) {
  const days = RANGE_DAYS[range] || 0;
  for (const [source, fn] of BACKUPS) {
    let r;
    try { r = await fn(symbol, interval, days); } catch { continue; }
    if (!r || !r.bars.length) continue;
    let bars = r.bars;
    if (STEP[interval] && days && days <= 5) { // "1d"/"5d" mean the last 1 or 5 trading days, as on Yahoo
      const keep = new Set();
      for (let i = bars.length - 1; i >= 0 && keep.size <= days; i--) keep.add(Math.floor(bars[i].time / 86400));
      const first = [...keep].sort((a, b) => a - b).slice(-days)[0];
      bars = bars.filter((b) => Math.floor(b.time / 86400) >= first);
    } else if (days) {
      const cutoff = Date.now() / 1000 - (days + 1) * 86400;
      bars = bars.filter((b) => b.time >= cutoff);
    }
    if (!bars.length) continue;
    return { symbol, name: symbol, currency: r.currency, exchange: r.exchange, type: r.type, price: bars[bars.length - 1].close, bars, source };
  }
  return null;
}
// What each way of calling Yahoo returns from this computer - for troubleshooting a user's connection.
async function diagnose() {
  const test = '/v8/finance/chart/AAPL?interval=1d&range=5d', tries = [];
  for (let step = 0; step < YH_STEPS.length; step++) {
    const [hostI, useAuth] = YH_STEPS[step], t0 = Date.now(), row = { server: YH_HOSTS[hostI].slice(8), withCookie: useAuth };
    try {
      const a = await yhAttempt(step, test);
      Object.assign(row, { status: a.status, gotData: !!(a.json && a.json.chart && a.json.chart.result), reply: a.json ? undefined : a.text.replace(/\s+/g, ' ').slice(0, 140) });
    } catch (e) { row.error = e.message || 'network error'; }
    row.ms = Date.now() - t0; tries.push(row);
  }
  const working = tries.filter((x) => x.gotData).length;
  const backups = await Promise.all(BACKUPS.map(async ([source, fn]) => {
    const t0 = Date.now(), row = { source };
    try { const r = await fn(/^(Binance|Coinbase)$/.test(source) ? 'BTC-USD' : 'AAPL', '1d', 31); row.working = !!(r && r.bars.length); } catch (e) { row.working = false; row.error = e.message || 'network error'; }
    row.ms = Date.now() - t0;
    return row;
  }));
  return {
    app: 'InvestorView ' + VERSION, time: new Date().toISOString(), node: process.version, platform: process.platform,
    proxyEnvSet: !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy),
    cookieObtained: !!(yhAuth && yhAuth.cookie), crumbObtained: !!(yhAuth && yhAuth.crumb),
    summary: working ? `${working} of ${tries.length} ways of reaching Yahoo Finance work from this computer.` : 'Yahoo Finance is refusing or unreachable from this computer on every route tried.',
    tries,
    backupSummary: 'Backup sources reachable (used only when Yahoo is not): ' + (backups.filter((b) => b.working).map((b) => b.source).join(', ') || 'none'),
    backups,
  };
}

// ---- candles ------------------------------------------------------------
// ext = include pre-market and after-hours bars (intraday only); those bars get x: 1, and overnight-session bars x: 2
function candles(symbol, interval, range, ext = false) {
  const intraday = interval.endsWith('m');
  ext = ext && intraday;
  const key = `c|${symbol}|${interval}|${range}|${ext ? 1 : 0}`;
  return cached(key, intraday ? 15000 : 60000, async () => {
    let j;
    try { j = await yahoo(`/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}${ext ? '&includePrePost=true' : ''}`); } catch (e) {
      const b = e.unavailable ? await backupCandles(symbol, interval, range) : null; // regular-session bars only
      if (!b) throw e;
      cache.set(key, { exp: Date.now() + (intraday ? 60000 : 300000), p: Promise.resolve(b) }); // backup sources are asked less often
      return b;
    }
    const res = j.chart && j.chart.result && j.chart.result[0];
    if (!res) throw new Error('No data for ' + symbol);
    const m = res.meta || {};
    const ts = res.timestamp || [];
    const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
    const off = m.gmtoffset || 0; // shift so the chart shows exchange-local time
    // regular session as seconds-of-day in exchange time, used to flag extended-hours bars
    const reg = m.currentTradingPeriod && m.currentTradingPeriod.regular;
    const hasSessions = ext && reg && (m.instrumentType === 'EQUITY' || m.instrumentType === 'ETF');
    const tod = (s) => (((s + off) % 86400) + 86400) % 86400;
    const regStart = hasSessions ? tod(reg.start) : 0, regEnd = hasSessions ? tod(reg.end) : 0;
    const byTime = new Map();
    for (let i = 0; i < ts.length; i++) {
      const o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i];
      let c = q.close && q.close[i];
      // Since the 23-hour schedule, Yahoo leaves today's daily close empty once the overnight session starts at 9 pm ET;
      // the latest regular-session price is that close
      if (c == null && !intraday && i === ts.length - 1 && o != null && m.regularMarketPrice != null) c = m.regularMarketPrice;
      if (o == null || h == null || l == null || c == null) continue;
      let t = ts[i] + off;
      if (!intraday) t = Math.floor(t / 86400) * 86400;
      const bar = { time: t, open: o, high: h, low: l, close: c, volume: (q.volume && q.volume[i]) || 0 };
      if (hasSessions) { const s = t % 86400; if (s < regStart || s >= regEnd) bar.x = 1; }
      byTime.set(t, bar);
    }
    // US stocks and ETFs: add the overnight session's bars, built from Nasdaq's one-minute prices
    if (hasSessions && STEP[interval] && m.exchangeTimezoneName === 'America/New_York') {
      const step = STEP[interval], made = new Set();
      for (const pt of await overnightMinutes(symbol)) {
        const t = Math.floor(pt.t / step) * step;
        let b = byTime.get(t);
        if (b && !made.has(t)) continue; // Yahoo has this bar: keep Yahoo's
        if (!b) { b = { time: t, open: pt.p, high: pt.p, low: pt.p, close: pt.p, volume: 0, x: 2 }; byTime.set(t, b); made.add(t); }
        b.high = Math.max(b.high, pt.p); b.low = Math.min(b.low, pt.p); b.close = pt.p; b.volume += pt.v;
      }
    }
    const bars = [...byTime.values()].sort((a, b) => a.time - b.time);
    return {
      symbol,
      name: m.shortName || m.longName || symbol,
      currency: m.currency || '',
      exchange: m.fullExchangeName || m.exchangeName || '',
      type: m.instrumentType || '',
      price: m.regularMarketPrice != null ? m.regularMarketPrice : (bars.length ? bars[bars.length - 1].close : null),
      bars,
      source: 'Yahoo Finance',
    };
  });
}

// ---- screener metrics ---------------------------------------------------
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
function lastSma(c, p) { return c.length >= p ? mean(c.slice(-p)) : null; }
function lastRsi(c, p = 14) {
  if (c.length <= p) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= p; l /= p;
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p;
    l = (l * (p - 1) + Math.max(-d, 0)) / p;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
const pct = (a, b) => (a != null && b ? (a / b - 1) * 100 : null);

// latest pre-market / after-hours / overnight price, if the most recent 5-minute bar is outside the regular session
async function extQuote(symbol, last) {
  try {
    const e = await candles(symbol, '5m', '1d', true);
    const b = e.bars[e.bars.length - 1];
    return b && b.x ? { extPrice: b.close, extChg: pct(b.close, last), extSession: b.x === 2 ? 'overnight' : 'extended' } : {};
  } catch { return {}; }
}

async function metrics(symbol, ext) {
  const d = await candles(symbol, '1d', '1y');
  const b = d.bars;
  if (b.length < 2) throw new Error('Not enough history');
  const c = b.map((x) => x.close);
  const n = c.length;
  const last = c[n - 1];
  const back = (k) => (n > k ? c[n - 1 - k] : null);
  const vols = b.slice(-21, -1).map((x) => x.volume);
  const avgVol = vols.length ? mean(vols) : 0;
  const sma50 = lastSma(c, 50), sma200 = lastSma(c, 200);
  const hi = Math.max(...b.map((x) => x.high)), lo = Math.min(...b.map((x) => x.low));
  return {
    symbol, name: d.name === symbol ? '' : d.name, type: d.type, currency: d.currency,
    last, chg: pct(last, c[n - 2]), chgAbs: last - c[n - 2],
    volume: b[n - 1].volume, relVol: avgVol ? b[n - 1].volume / avgVol : null,
    rsi: lastRsi(c), sma50, sma200,
    vs50: pct(last, sma50), vs200: pct(last, sma200),
    fromHigh: pct(last, hi), fromLow: pct(last, lo),
    w1: pct(last, back(5)), m1: pct(last, back(21)), m3: pct(last, back(63)),
    spark: c.slice(-30),
    ...(ext && (d.type === 'EQUITY' || d.type === 'ETF') ? await extQuote(symbol, last) : {}),
  };
}

async function screen(symbols, ext) {
  const rows = [], errors = [];
  let next = 0;
  const worker = async () => {
    while (next < symbols.length) {
      const s = symbols[next++];
      try { rows.push(await metrics(s, ext)); } catch (e) { errors.push({ symbol: s, error: e.message }); }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  const order = new Map(symbols.map((s, i) => [s, i]));
  rows.sort((a, b) => order.get(a.symbol) - order.get(b.symbol));
  return { rows, errors };
}

function search(q) {
  return cached('s|' + q.toLowerCase(), 300000, async () => {
    const j = await yahoo(`/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`);
    return (j.quotes || []).filter((x) => x.symbol).map((x) => ({
      symbol: x.symbol, name: x.shortname || x.longname || '', type: x.typeDisp || '', exchange: x.exchDisp || '',
    }));
  });
}

// ---- http ---------------------------------------------------------------
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}
const cleanSymbol = (s) => { s = String(s || '').trim().toUpperCase(); return SYMBOL_RE.test(s) ? s : null; };

async function handleApi(url, req, res) {
  const p = url.searchParams;
  // Only this machine's own page may call the API: blocks other websites and DNS-rebinding tricks.
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/;
  const origin = req.headers.origin;
  if (!local.test(req.headers.host || '') || (origin && !local.test(origin.replace(/^https?:\/\//, '')))) return send(res, 403, { error: 'Forbidden' });
  if (url.pathname === '/api/state') {
    if (req.method === 'GET') return send(res, 200, readState() || {});
    if (req.method !== 'PUT') return send(res, 405, { error: 'Method not allowed' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON required' });
    let state;
    try { state = cleanState(JSON.parse(await readBody(req, 2e6))); } catch (e) { return send(res, 400, { error: e.message }); }
    writeState(state);
    return send(res, 200, { ok: true });
  }
  if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
  if (url.pathname === '/api/alive') return aliveStream(req, res); // an open app window (stays open)
  if (url.pathname === '/api/version') return send(res, 200, { version: VERSION });
  if (url.pathname === '/api/diag') return send(res, 200, await cached('diag', 10000, diagnose));
  if (url.pathname === '/api/ibkr') {
    const want = p.get('account') || '';
    return send(res, 200, await ibkrSnapshot(/^[A-Za-z0-9]{1,20}$/.test(want) ? want : ''));
  }
  if (url.pathname === '/api/candles') {
    const symbol = cleanSymbol(p.get('symbol'));
    const interval = p.get('interval'), range = p.get('range');
    if (!symbol || !INTERVALS.has(interval) || !RANGES.has(range)) return send(res, 400, { error: 'Invalid symbol, interval or range' });
    if (p.get('fresh') === '1') freshen([symbol]);
    return send(res, 200, await candles(symbol, interval, range, p.get('ext') === '1'));
  }
  if (url.pathname === '/api/screen') {
    const symbols = [...new Set((p.get('symbols') || '').split(',').map(cleanSymbol).filter(Boolean))].slice(0, 120);
    if (!symbols.length) return send(res, 200, { rows: [], errors: [] });
    if (p.get('fresh') === '1') freshen(symbols);
    return send(res, 200, await screen(symbols, p.get('ext') === '1'));
  }
  if (url.pathname === '/api/search') {
    const q = (p.get('q') || '').trim().slice(0, 40);
    return send(res, 200, q ? await search(q) : []);
  }
  send(res, 404, { error: 'Not found' });
}

// ---- user data file -------------------------------------------------------
// The page keeps the watchlist, drawings and indicators in browser storage and mirrors
// them here, so they survive a cleared browser and can be read by the MCP server.
const os = require('os');
const DATA_FILE = process.env.INVESTERVIEW_DATA
  || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'Investerview', 'data.json'); // the folder keeps the app's earlier name, so existing data is still found
function readState() { try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return null; } }
function writeState(s) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(s));
  fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
}
const isNum = (v) => typeof v === 'number' && isFinite(v);
const isPoint = (p) => p && isNum(p.time) && isNum(p.price);
// The practice (paper trading) account: virtual cash, positions, working orders and the trade history.
function cleanPaper(p) {
  if (!p || typeof p !== 'object' || !isNum(p.cash) || !isNum(p.start)) return null;
  const pos = {}, side = (x) => x === 'BUY' || x === 'SELL';
  for (const [sym, v] of Object.entries(p.pos && typeof p.pos === 'object' ? p.pos : {})) if (SYMBOL_RE.test(sym) && v && isNum(v.qty) && v.qty && isNum(v.avg)) pos[sym] = { qty: v.qty, avg: v.avg };
  const rows = (a) => (Array.isArray(a) ? a : []).filter((o) => o && SYMBOL_RE.test(o.sym) && side(o.side) && isNum(o.qty) && o.qty > 0 && isNum(o.price) && ['MKT', 'LMT', 'STP'].includes(o.type));
  const orders = rows(p.orders).filter((o) => o.type !== 'MKT').slice(0, 100).map((o) => ({ id: isNum(o.id) ? o.id : 0, sym: o.sym, side: o.side, qty: o.qty, type: o.type, price: o.price, time: isNum(o.time) ? o.time : 0 }));
  const trades = rows(p.trades).slice(-300).map((o) => ({ time: isNum(o.time) ? o.time : 0, sym: o.sym, side: o.side, qty: o.qty, price: o.price, type: o.type, pnl: isNum(o.pnl) ? o.pnl : null }));
  const eq = (Array.isArray(p.eq) ? p.eq : []).filter((x) => Array.isArray(x) && isNum(x[0]) && isNum(x[1])).slice(-2000).map((x) => [x[0], x[1]]); // account value over time
  return { start: p.start, cash: p.cash, realized: isNum(p.realized) ? p.realized : 0, pos, orders, trades, eq };
}
function cleanState(s) {
  if (!s || typeof s !== 'object') throw new Error('Invalid data');
  const str = (a, max) => (Array.isArray(a) ? a : []).filter((x) => typeof x === 'string' && x.length <= 40).slice(0, max);
  const drawings = {};
  for (const [sym, list] of Object.entries(s.drawings && typeof s.drawings === 'object' ? s.drawings : {})) {
    if (!SYMBOL_RE.test(sym) || !Array.isArray(list)) continue;
    const ok = list.filter((d) => d && typeof d.type === 'string' && d.type.length <= 12 && isPoint(d.a) && isPoint(d.b)).slice(0, 200)
      .map((d) => {
        const o = { type: d.type, a: { time: d.a.time, price: d.a.price }, b: { time: d.b.time, price: d.b.price } };
        if (isPoint(d.c)) o.c = { time: d.c.time, price: d.c.price }; // third point: channels, pitchforks, triangles, positions
        if (typeof d.text === 'string' && d.text) o.text = d.text.slice(0, 200);
        // style picked in the app (2.4): colour, line width, line pattern
        if (typeof d.color === 'string' && /^#[0-9a-f]{6}$/i.test(d.color)) o.color = d.color;
        if (isNum(d.w) && d.w >= 1 && d.w <= 4) o.w = d.w;
        if (d.dash === 'dash' || d.dash === 'dot') o.dash = d.dash;
        return o;
      });
    if (ok.length) drawings[sym] = ok;
  }
  const indicators = (Array.isArray(s.indicators) ? s.indicators : []).filter((i) => i && typeof i.type === 'string' && i.type.length <= 8).slice(0, 20)
    .map((i) => (isNum(i.period) ? { id: i.id, type: i.type, period: i.period } : { id: i.id, type: i.type }));
  const out = { watch: str(s.watch, 200), collapsed: str(s.collapsed, 100), drawings, indicators, updated: Date.now() };
  const paper = cleanPaper(s.paper); if (paper) out.paper = paper;
  // alerts: waiting ones, and the last ones that triggered (hit = when, hitPrice = at what price)
  out.alerts = (Array.isArray(s.alerts) ? s.alerts : []).map(cleanAlert).filter(Boolean).slice(-150);
  return out;
}
const LINE_ALERT_TYPES = new Set(['trend', 'ray', 'extline', 'arrow', 'hline', 'hray']);
// One alert; its kind decides which fields it needs (see checkAlerts in public/app.js). Alerts saved before 2.2 have no kind: price.
function cleanAlert(a) {
  if (!a || !SYMBOL_RE.test(a.sym) || (a.op !== 'above' && a.op !== 'below')) return null;
  const kind = a.kind || 'price', o = { id: isNum(a.id) ? a.id : 0, sym: a.sym, kind, op: a.op, time: isNum(a.time) ? a.time : 0, hit: isNum(a.hit) ? a.hit : 0, hitPrice: isNum(a.hitPrice) ? a.hitPrice : 0 };
  if (kind === 'price') { if (!isNum(a.price) || a.price <= 0) return null; o.price = a.price; }
  else if (kind === 'pct') { if (!isNum(a.value) || !a.value || Math.abs(a.value) > 1000) return null; o.value = a.value; }
  else if (kind === 'rsi') { if (!isNum(a.value) || a.value <= 0 || a.value >= 100) return null; o.value = a.value; }
  else if (kind === 'ma') { if (a.period !== 50 && a.period !== 200) return null; o.period = a.period; }
  else if (kind === 'line') {
    if (!LINE_ALERT_TYPES.has(a.lt) || !Object.prototype.hasOwnProperty.call(TF, a.tf) || !isPoint(a.a) || !isPoint(a.b)) return null;
    Object.assign(o, { lt: a.lt, tf: a.tf, a: { time: a.a.time, price: a.a.price }, b: { time: a.b.time, price: a.b.price } });
  } else return null;
  if (isNum(a.hitValue)) o.hitValue = a.hitValue;
  if (isNum(a.hitLevel)) o.hitLevel = a.hitLevel;
  return o;
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('Too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---- Interactive Brokers (read-only) ----------------------------------------
// Reads positions, balances and open orders from IBKR's Client Portal Gateway, which the
// user runs and logs into on this computer. Nothing here can place, change or cancel an
// order: ib() refuses every request that is not on the read-only list below.
let IB_URL = null;
try { IB_URL = new URL(argVal('ibkr') || process.env.IBKR_GATEWAY || 'https://localhost:5000'); } catch { /* invalid URL: stay off */ }
// The gateway uses a self-signed certificate, so it is only trusted on the loopback address.
const IB_LOCAL = !!IB_URL && /^(localhost|127\.0\.0\.1)$/.test(IB_URL.hostname);
const IB_READONLY = [
  ['POST', /^\/tickle$/],                                   // keep-alive ping, also reports session status
  ['GET', /^\/portfolio\/accounts$/],
  ['GET', /^\/portfolio\/[A-Za-z0-9]+\/positions\/\d+$/],
  ['GET', /^\/portfolio\/[A-Za-z0-9]+\/summary$/],
  ['GET', /^\/iserver\/account\/orders$/],
  ['GET', /^\/iserver\/account\/pnl\/partitioned$/],
];
function ib(method, p) {
  if (!IB_LOCAL) return Promise.reject(new Error('IBKR gateway must run on this computer'));
  if (!IB_READONLY.some(([m, re]) => m === method && re.test(p))) return Promise.reject(new Error('Blocked: not a read-only IBKR request'));
  return new Promise((resolve, reject) => {
    const secure = IB_URL.protocol === 'https:';
    const req = (secure ? require('https') : http).request({
      hostname: IB_URL.hostname, port: IB_URL.port || (secure ? 443 : 80), path: '/v1/api' + p, method, rejectUnauthorized: false, timeout: 8000,
      headers: { 'User-Agent': 'InvestorView', Accept: 'application/json', ...(method === 'POST' ? { 'Content-Length': 0 } : {}) },
    }, (res) => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 5e6) body += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(body); } catch { /* login page or empty */ } resolve({ status: res.statusCode, json }); });
    });
    req.on('timeout', () => req.destroy(new Error('IBKR gateway timed out')));
    req.on('error', reject);
    req.end();
  });
}
// IBKR listing exchange -> Yahoo suffix, so a position can be opened on the chart
const IB_EXCH = { SEHK: '.HK', TSEJ: '.T', LSE: '.L', LSEETF: '.L', IBIS: '.DE', IBIS2: '.DE', FWB: '.F', TSE: '.TO', VENTURE: '.V', ASX: '.AX', SGX: '.SI', SBF: '.PA', AEB: '.AS', BVME: '.MI', BM: '.MC', EBS: '.SW', SFB: '.ST', KSE: '.KS', NSE: '.NS', TWSE: '.TW', SEHKNTL: '.SS', SEHKSZSE: '.SZ' };
function ibChartSymbol(assetClass, ticker, exchange) {
  let s = String(ticker || '').trim().toUpperCase();
  if (!s) return null;
  if (assetClass === 'CRYPTO') return cleanSymbol(s.split(/[.\s]/)[0] + '-USD');
  if (assetClass === 'CASH') return cleanSymbol(s.replace(/[.\s/]/g, '') + '=X');
  if (assetClass !== 'STK') return null; // options, futures, bonds: no chart mapping
  const ex = String(exchange || '').split('.')[0].toUpperCase();
  s = s.replace(/\.$/, '').replace(/[.\s]/g, '-');
  if (IB_EXCH[ex]) { if (ex === 'SEHK' && /^\d+$/.test(s)) s = s.padStart(4, '0'); return cleanSymbol(s + IB_EXCH[ex]); }
  return cleanSymbol(s);
}
const amount = (summary, key) => { const v = summary && summary[key]; return v && isNum(v.amount) ? v.amount : null; };
const WORKING = /^(submitted|presubmitted|pendingsubmit|pendingcancel)$/i;
function ibkrSnapshot(wantAccount) {
  return cached('ibkr|' + wantAccount, 5000, async () => {
    if (!IB_LOCAL) return { state: 'off' };
    const accounts = async () => { const r = await ib('GET', '/portfolio/accounts'); return Array.isArray(r.json) ? r.json.filter((a) => a && (a.accountId || a.id)) : []; };
    let list;
    try {
      list = await accounts();
      // While the gateway refreshes its session it can briefly answer with no accounts: wake it and ask once more.
      if (!list.length) { await ib('POST', '/tickle').catch(() => {}); list = await accounts(); }
    } catch { return { state: 'unreachable' }; }
    if (!list.length) return { state: 'login' };
    const acct = list.find((a) => (a.accountId || a.id) === wantAccount) || list[0];
    const id = String(acct.accountId || acct.id);
    if (!/^[A-Za-z0-9]{1,20}$/.test(id)) return { state: 'login' };
    const out = {
      state: 'ok', brokerage: false, accounts: list.map((a) => String(a.accountId || a.id)),
      account: { id, alias: acct.accountAlias || null, currency: acct.currency || '', paper: acct.type === 'DEMO' || /^D/i.test(id) },
      summary: {}, positions: [], orders: [],
    };
    try { const tk = await ib('POST', '/tickle'); out.brokerage = !!(tk.json && tk.json.iserver && tk.json.iserver.authStatus && tk.json.iserver.authStatus.authenticated); } catch { /* keep false */ }
    for (let page = 0; page < 5; page++) { // 100 positions per page
      const r = await ib('GET', `/portfolio/${id}/positions/${page}`);
      const rows = Array.isArray(r.json) ? r.json : [];
      for (const p of rows) {
        if (!p || !isNum(p.position) || p.position === 0) continue;
        const ticker = p.ticker || String(p.contractDesc || '').split(' ')[0];
        out.positions.push({
          conid: p.conid, symbol: ticker, desc: p.contractDesc || ticker, name: p.name || '', assetClass: p.assetClass || '', currency: p.currency || '',
          qty: p.position, avgPrice: isNum(p.avgPrice) ? p.avgPrice : null, mktPrice: isNum(p.mktPrice) ? p.mktPrice : null,
          mktValue: isNum(p.mktValue) ? p.mktValue : null, unrealizedPnl: isNum(p.unrealizedPnl) ? p.unrealizedPnl : null,
          chart: ibChartSymbol(p.assetClass, ticker, p.listingExchange),
        });
      }
      if (rows.length < 100) break;
    }
    try {
      const s = (await ib('GET', `/portfolio/${id}/summary`)).json;
      out.summary = { netLiq: amount(s, 'netliquidation'), cash: amount(s, 'totalcashvalue'), buyingPower: amount(s, 'buyingpower'), unrealizedPnl: amount(s, 'unrealizedpnl'), dayPnl: null };
    } catch { /* summary is optional */ }
    if (out.brokerage) { // these two need an active trading session; this app never starts one
      try {
        const o = (await ib('GET', '/iserver/account/orders')).json;
        for (const x of (o && Array.isArray(o.orders) ? o.orders : [])) {
          if (!WORKING.test(String(x.status || ''))) continue;
          if (x.acct && x.acct !== id) continue;
          const price = Number(x.price);
          out.orders.push({ id: x.orderId, symbol: x.ticker || x.description1 || '', side: String(x.side || '').toUpperCase(), type: x.orderType || '', desc: x.orderDesc || '',
            status: x.status, remaining: x.remainingQuantity, filled: x.filledQuantity, price: isFinite(price) && price > 0 ? price : null, tif: x.timeInForce || '',
            chart: ibChartSymbol(x.secType || 'STK', x.ticker, x.listingExchange) });
        }
      } catch { /* optional */ }
      try {
        const u = (await ib('GET', '/iserver/account/pnl/partitioned')).json;
        const row = u && u.upnl && (u.upnl[id + '.Core'] || Object.values(u.upnl)[0]);
        if (row) { if (isNum(row.dpl)) out.summary.dayPnl = row.dpl; if (isNum(row.upl)) out.summary.unrealizedPnl = row.upl; if (out.summary.netLiq == null && isNum(row.nl)) out.summary.netLiq = row.nl; }
      } catch { /* optional */ }
    }
    return out;
  });
}

// ---- MCP server (run with --mcp) --------------------------------------------
// Speaks the Model Context Protocol over stdin/stdout so an AI app can read market
// data, run screens and read the saved watchlist and drawings. Read-only.
const VERSION = '2.6.1'; // keep in step with package.json; shown in the app, the console and the MCP handshake
const TF = { '1m': ['1m', '5d'], '5m': ['5m', '1mo'], '15m': ['15m', '1mo'], '1h': ['60m', '6mo'], '1D': ['1d', '5y'], '1W': ['1wk', '10y'], '1M': ['1mo', 'max'] };
const UNIVERSES = {
  us_large_caps: 'AAPL MSFT NVDA GOOGL AMZN META TSLA AVGO BRK-B LLY JPM V UNH XOM MA COST HD PG JNJ WMT NFLX ABBV BAC CRM ORCL KO CVX MRK AMD PEP ADBE TMO LIN CSCO ACN MCD ABT WFC IBM GE QCOM DIS INTC CAT VZ TXN PFE UBER BA',
  etfs: 'SPY QQQ IWM DIA VTI EFA EEM XLK XLF XLE XLV XLY XLP XLI XLU XLB XLRE XLC GLD SLV TLT HYG ARKK SMH',
  crypto: 'BTC-USD ETH-USD SOL-USD BNB-USD XRP-USD ADA-USD DOGE-USD AVAX-USD LINK-USD DOT-USD LTC-USD BCH-USD TRX-USD ATOM-USD',
  fx_commodities: 'EURUSD=X GBPUSD=X USDJPY=X AUDUSD=X USDCAD=X USDCHF=X NZDUSD=X GC=F SI=F CL=F NG=F HG=F',
  japan_large_caps: '7203.T 6758.T 9984.T 8306.T 6861.T 9983.T 8035.T 6501.T 7974.T 9432.T 6098.T 4063.T 8058.T 7267.T 6367.T 4502.T 8316.T 6902.T 8001.T 9433.T 7741.T 6954.T 4568.T 8031.T 6273.T',
};
const num = (v) => (v == null || !isFinite(v) ? null : Math.abs(v) < 1 ? +v.toFixed(5) : +v.toFixed(2));
// bar times are exchange-local, stored as if UTC
const fmtTime = (t, intraday) => { const s = new Date(t * 1000).toISOString(); return intraday ? s.slice(0, 16).replace('T', ' ') : s.slice(0, 10); };
const needSymbol = (s) => { const c = cleanSymbol(s); if (!c) throw new Error(`Invalid symbol: ${s}`); return c; };
const needTf = (tf) => { if (!TF[tf]) throw new Error(`Invalid timeframe: ${tf}. Use one of ${Object.keys(TF).join(', ')}`); return TF[tf]; };
function emaSeries(v, p) {
  const o = new Array(v.length).fill(null);
  if (v.length < p) return o;
  const k = 2 / (p + 1); let e = mean(v.slice(0, p)); o[p - 1] = e;
  for (let i = p; i < v.length; i++) { e = v[i] * k + e * (1 - k); o[i] = e; }
  return o;
}
function quoteRow(m) {
  const q = {
    symbol: m.symbol, name: m.name, type: m.type, currency: m.currency,
    last: num(m.last), change: num(m.chgAbs), change_pct: num(m.chg),
    volume: m.volume, relative_volume: num(m.relVol), rsi14: num(m.rsi), sma50: num(m.sma50), sma200: num(m.sma200),
    vs_sma50_pct: num(m.vs50), vs_sma200_pct: num(m.vs200), from_52w_high_pct: num(m.fromHigh), from_52w_low_pct: num(m.fromLow),
    perf_1w_pct: num(m.w1), perf_1m_pct: num(m.m1), perf_3m_pct: num(m.m3),
  };
  if (m.extPrice != null) { q.extended_hours_price = num(m.extPrice); q.extended_hours_change_pct = num(m.extChg); q.extended_hours_session = m.extSession === 'overnight' ? 'overnight (9 pm - 4 am ET)' : 'pre-market / after-hours'; }
  return q;
}
async function quotes(symbols) {
  const r = await screen(symbols, true);
  return { rows: r.rows.map(quoteRow), no_data: r.errors.map((e) => e.symbol) };
}
const DRAWING_NAMES = {
  trend: 'trend_line', ray: 'ray', extline: 'extended_line', arrow: 'arrow', hline: 'horizontal_line', hray: 'horizontal_ray', vline: 'vertical_line', cross: 'cross_line',
  channel: 'parallel_channel', regress: 'regression_channel', pitchfork: 'andrews_pitchfork',
  fib: 'fibonacci_retracement', fibext: 'fibonacci_extension', fibfan: 'fibonacci_fan', fibtime: 'fibonacci_time_zones', gannfan: 'gann_fan',
  rect: 'rectangle', ellipse: 'ellipse', triangle: 'triangle',
  measure: 'measurement', prange: 'price_range', drange: 'date_range', position: 'position', avwap: 'anchored_vwap', text: 'text',
};
function describeDrawing(d) {
  const type = DRAWING_NAMES[d.type] || d.type, at = (p) => ({ time: fmtTime(p.time, true), price: num(p.price) });
  if (d.type === 'hline' || d.type === 'hray') return { type, price: num(d.a.price) };
  if (d.type === 'vline') return { type, time: fmtTime(d.a.time, true) };
  if (d.type === 'avwap') return { type, anchored_at: fmtTime(d.a.time, true) };
  if (d.type === 'cross') return { type, ...at(d.a) };
  if (d.type === 'text') return { type, text: d.text || '', ...at(d.a) };
  if (d.type === 'position' && d.c) {
    const gain = Math.abs(d.b.price - d.a.price), risk = Math.abs(d.c.price - d.a.price);
    return { type, side: d.b.price >= d.a.price ? 'long' : 'short', entry: num(d.a.price), target: num(d.b.price), stop: num(d.c.price), reward_per_risk: risk ? +(gain / risk).toFixed(2) : null, from: fmtTime(d.a.time, true), to: fmtTime(d.b.time, true) };
  }
  const o = { type, from: at(d.a), to: at(d.b) };
  if (d.c) o.third = at(d.c);
  const pct = (f) => +(f * 100).toFixed(1);
  if (d.type === 'fib') o.levels = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1].map((f) => ({ pct: pct(f), price: num(d.b.price + (d.a.price - d.b.price) * f) }));
  if (d.type === 'fibext' && d.c) o.levels = [0, 0.618, 1, 1.272, 1.618, 2, 2.618].map((f) => ({ pct: pct(f), price: num(d.c.price + (d.b.price - d.a.price) * f) }));
  return o;
}
const NO_STATE = 'No saved data yet. Open the InvestorView app once (version 1.2.0 or later) so it can save the watchlist and drawings to disk.';
const symProp = { type: 'string', description: 'Ticker in Yahoo Finance format, e.g. AAPL, BRK-B, 7203.T, 0700.HK, ^GSPC, BTC-USD, EURUSD=X, ES=F' };
const tfProp = { type: 'string', enum: Object.keys(TF), description: 'Bar size. Default 1D.' };

const MCP_TOOLS = [
  {
    name: 'search_symbols',
    description: 'Find ticker symbols by company name or partial ticker.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    run: async (a) => search(String(a.query || '').trim().slice(0, 40)),
  },
  {
    name: 'get_quote',
    description: 'Latest price, daily change, volume, RSI, moving averages, 52-week position and recent performance for up to 25 symbols. Includes the extended-hours price for US stocks when one exists (pre-market, after-hours, or the overnight session 9 pm - 4 am ET). Prices may be delayed.',
    inputSchema: { type: 'object', properties: { symbols: { type: 'array', items: symProp, minItems: 1, maxItems: 25 } }, required: ['symbols'] },
    run: async (a) => quotes([...new Set((Array.isArray(a.symbols) ? a.symbols : [a.symbols]).map(needSymbol))].slice(0, 25)),
  },
  {
    name: 'get_price_history',
    description: 'OHLCV bars for one symbol, oldest first. Times are in the exchange\'s local time.',
    inputSchema: { type: 'object', properties: { symbol: symProp, timeframe: tfProp, limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Most recent bars to return. Default 100.' }, extended_hours: { type: 'boolean', description: 'Include pre-market, after-hours and overnight-session bars (intraday timeframes, US stocks and ETFs). Overnight bars (session: "overnight") are available for the latest night only.' } }, required: ['symbol'] },
    run: async (a) => {
      const tfName = a.timeframe || '1D', [interval, range] = needTf(tfName), intraday = interval.endsWith('m');
      const d = await candles(needSymbol(a.symbol), interval, range, !!a.extended_hours);
      const limit = Math.min(500, Math.max(1, Math.floor(a.limit) || 100));
      return {
        symbol: d.symbol, name: d.name, currency: d.currency, exchange: d.exchange, timeframe: tfName,
        bars: d.bars.slice(-limit).map((b) => ({ time: fmtTime(b.time, intraday), open: num(b.open), high: num(b.high), low: num(b.low), close: num(b.close), volume: b.volume, ...(b.x ? { session: b.x === 2 ? 'overnight' : 'extended' } : {}) })),
      };
    },
  },
  {
    name: 'get_technicals',
    description: 'Current indicator values for one symbol: SMA 20/50/200, EMA 20, RSI 14, MACD (12, 26, 9) and Bollinger Bands (20, 2).',
    inputSchema: { type: 'object', properties: { symbol: symProp, timeframe: tfProp }, required: ['symbol'] },
    run: async (a) => {
      const tfName = a.timeframe || '1D', [interval, range] = needTf(tfName);
      const d = await candles(needSymbol(a.symbol), interval, range);
      const c = d.bars.map((b) => b.close), n = c.length;
      if (n < 2) throw new Error('Not enough history');
      const e12 = emaSeries(c, 12), e26 = emaSeries(c, 26), line = [];
      for (let i = 25; i < n; i++) line.push(e12[i] - e26[i]);
      const macdLine = line.length ? line[line.length - 1] : null, sig = emaSeries(line, 9), signal = sig.length ? sig[sig.length - 1] : null;
      let bb = null;
      if (n >= 20) { const w = c.slice(-20), mid = mean(w), sd = Math.sqrt(mean(w.map((x) => (x - mid) ** 2))); bb = { upper: num(mid + 2 * sd), middle: num(mid), lower: num(mid - 2 * sd) }; }
      return {
        symbol: d.symbol, name: d.name, timeframe: tfName, as_of: fmtTime(d.bars[n - 1].time, interval.endsWith('m')), close: num(c[n - 1]),
        sma20: num(lastSma(c, 20)), sma50: num(lastSma(c, 50)), sma200: num(lastSma(c, 200)), ema20: num(emaSeries(c, 20)[n - 1]), rsi14: num(lastRsi(c)),
        macd: { line: num(macdLine), signal: num(signal), histogram: macdLine != null && signal != null ? num(macdLine - signal) : null }, bollinger: bb,
      };
    },
  },
  {
    name: 'run_screener',
    description: 'Scan a list of symbols on daily data and return those passing the filters. Give either a built-in universe or your own symbols.',
    inputSchema: {
      type: 'object',
      properties: {
        universe: { type: 'string', enum: [...Object.keys(UNIVERSES), 'watchlist'], description: 'Built-in list to scan. "watchlist" is the user\'s saved watchlist. Default us_large_caps.' },
        symbols: { type: 'array', items: symProp, maxItems: 120, description: 'Custom list to scan instead of a universe.' },
        price_min: { type: 'number' }, price_max: { type: 'number' },
        change_pct_min: { type: 'number' }, change_pct_max: { type: 'number' },
        rsi_min: { type: 'number' }, rsi_max: { type: 'number' },
        relative_volume_min: { type: 'number', description: 'Today\'s volume divided by the 20-day average.' },
        within_pct_of_52w_high: { type: 'number', description: 'E.g. 3 keeps symbols within 3% of their 52-week high.' },
        above_sma50: { type: 'boolean' }, above_sma200: { type: 'boolean' },
        sort_by: { type: 'string', enum: ['change_pct', 'rsi14', 'relative_volume', 'from_52w_high_pct', 'perf_1w_pct', 'perf_1m_pct', 'perf_3m_pct'], description: 'Default change_pct.' },
        descending: { type: 'boolean', description: 'Default true.' },
        limit: { type: 'integer', minimum: 1, maximum: 120, description: 'Default 25.' },
      },
    },
    run: async (a) => {
      let symbols;
      if (Array.isArray(a.symbols) && a.symbols.length) symbols = a.symbols.map(needSymbol);
      else if (a.universe === 'watchlist') { const s = readState(); if (!s || !s.watch) throw new Error(NO_STATE); symbols = s.watch.filter((x) => x[0] !== '#').map(cleanSymbol).filter(Boolean); }
      else { const u = UNIVERSES[a.universe || 'us_large_caps']; if (!u) throw new Error(`Unknown universe: ${a.universe}`); symbols = u.split(' '); }
      const r = await quotes([...new Set(symbols)].slice(0, 120));
      const ge = (v, min) => min == null || (v != null && v >= min), le = (v, max) => max == null || (v != null && v <= max);
      const key = a.sort_by || 'change_pct', dir = a.descending === false ? 1 : -1;
      const matches = r.rows.filter((q) => ge(q.last, a.price_min) && le(q.last, a.price_max) && ge(q.change_pct, a.change_pct_min) && le(q.change_pct, a.change_pct_max)
        && ge(q.rsi14, a.rsi_min) && le(q.rsi14, a.rsi_max) && ge(q.relative_volume, a.relative_volume_min)
        && (a.within_pct_of_52w_high == null || (q.from_52w_high_pct != null && q.from_52w_high_pct >= -a.within_pct_of_52w_high))
        && (!a.above_sma50 || q.vs_sma50_pct > 0) && (!a.above_sma200 || q.vs_sma200_pct > 0))
        .sort((x, y) => (x[key] == null ? 1 : y[key] == null ? -1 : (x[key] - y[key]) * dir));
      return { scanned: r.rows.length, matched: matches.length, no_data: r.no_data, results: matches.slice(0, Math.min(120, Math.max(1, Math.floor(a.limit) || 25))) };
    },
  },
  {
    name: 'get_watchlist',
    description: 'The user\'s saved watchlist from the InvestorView app, grouped by their sections, with a current quote for each symbol.',
    inputSchema: { type: 'object', properties: { include_quotes: { type: 'boolean', description: 'Default true. Set false for just the symbols.' } } },
    run: async (a) => {
      const s = readState();
      if (!s || !Array.isArray(s.watch)) throw new Error(NO_STATE);
      const sections = [{ section: null, symbols: [] }];
      for (const x of s.watch) { if (x[0] === '#') sections.push({ section: x.slice(1), symbols: [] }); else sections[sections.length - 1].symbols.push(x); }
      const out = { saved_at: new Date(s.updated || 0).toISOString(), sections: sections.filter((g) => g.section !== null || g.symbols.length) };
      if (a.include_quotes === false) return out;
      const r = await quotes(s.watch.filter((x) => x[0] !== '#').map(cleanSymbol).filter(Boolean));
      const by = new Map(r.rows.map((q) => [q.symbol, q]));
      for (const g of out.sections) g.symbols = g.symbols.map((sym) => by.get(sym) || { symbol: sym, no_data: true });
      return out;
    },
  },
  {
    name: 'get_drawings',
    description: 'Chart drawings the user saved in the InvestorView app: trend lines, rays, horizontal price levels, channels, pitchforks, shapes, text notes, long/short positions (entry, target, stop) and Fibonacci retracements and extensions (with their level prices). Omit symbol to list every symbol that has drawings.',
    inputSchema: { type: 'object', properties: { symbol: symProp } },
    run: async (a) => {
      const s = readState();
      if (!s) throw new Error(NO_STATE);
      const all = s.drawings || {};
      const pick = a.symbol ? { [needSymbol(a.symbol)]: all[needSymbol(a.symbol)] || [] } : all;
      return Object.entries(pick).map(([symbol, list]) => ({ symbol, drawings: list.map(describeDrawing) }));
    },
  },
  {
    name: 'get_alerts',
    description: 'Alerts the user set in the InvestorView app: the ones still waiting and the ones that already triggered (with when and at what price). Kinds: a price level, a daily change in percent, the daily RSI(14), the price crossing its 50- or 200-day average, and the price crossing a trend line or horizontal line drawn on the chart. The app checks alerts only while it is open, so a waiting alert may already have been passed. Read-only: alerts are created in the app.',
    inputSchema: { type: 'object', properties: { symbol: symProp } },
    run: async (a) => {
      const s = readState();
      if (!s) throw new Error(NO_STATE);
      const want = a.symbol ? needSymbol(a.symbol) : null, iso = (sec) => (sec ? new Date(sec * 1000).toISOString() : null);
      const all = (Array.isArray(s.alerts) ? s.alerts : []).filter((x) => !want || x.sym === want);
      const up = (x) => x.op === 'above';
      const row = (x) => {
        const k = x.kind || 'price', r = { symbol: x.sym, kind: k };
        if (k === 'price') Object.assign(r, { condition: up(x) ? 'price rises to' : 'price falls to', price: x.price });
        else if (k === 'pct') Object.assign(r, { condition: up(x) ? 'daily change rises to (%)' : 'daily change falls to (%)', value: x.value });
        else if (k === 'rsi') Object.assign(r, { condition: up(x) ? 'daily RSI(14) rises above' : 'daily RSI(14) falls below', value: x.value });
        else if (k === 'ma') Object.assign(r, { condition: `price crosses ${up(x) ? 'above' : 'below'} its ${x.period}-day average` });
        else if (k === 'line') Object.assign(r, { condition: `price crosses ${up(x) ? 'above' : 'below'} a ${x.lt === 'hline' || x.lt === 'hray' ? 'horizontal' : 'trend'} line drawn on the ${x.tf} chart`,
          line: { from: { date: iso(x.a.time), price: x.a.price }, to: { date: iso(x.b.time), price: x.b.price } } });
        r.created = iso(x.time);
        return r;
      };
      return { waiting: all.filter((x) => !x.hit).map(row), triggered: all.filter((x) => x.hit).map((x) => ({ ...row(x), triggered: iso(x.hit), price_when_triggered: x.hitPrice, ...(x.hitValue != null && (x.kind === 'pct' || x.kind === 'rsi') ? { value_when_triggered: x.hitValue } : {}) })) };
    },
  },
];
const MCP_PROMPTS = [{
  name: 'watchlist_report',
  description: 'Write a market report on the saved InvestorView watchlist.',
  text: 'Write a market report on my InvestorView watchlist.\n\n1. Call get_watchlist for my sections and current quotes.\n2. For the three biggest movers (by absolute change_pct), call get_technicals.\n3. Call get_drawings and note any symbol trading within 2% of a level I saved.\n\nStructure the report as: a short overall summary; one paragraph per watchlist section; notable technical readings (RSI above 70 or below 30, price crossing its 50- or 200-day average, unusual relative volume); and levels to watch. Give figures with each claim. End by noting that prices may be delayed and that this is a summary of data, not investment advice.',
}];

function startMcp() {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
  const handle = async (m) => {
    if (!m || typeof m !== 'object') return;
    const { id, method } = m, params = m.params || {};
    const reply = (result) => { if (id !== undefined) out({ jsonrpc: '2.0', id, result }); };
    const fail = (code, message) => { if (id !== undefined) out({ jsonrpc: '2.0', id, error: { code, message } }); };
    try {
      if (method === 'initialize') {
        return reply({ protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0], capabilities: { tools: {}, prompts: {} },
          serverInfo: { name: 'investorview', version: VERSION }, instructions: 'Read-only market data, screening and the user\'s saved watchlist and chart drawings from the InvestorView app. Data comes from Yahoo Finance and may be delayed. Nothing here places trades.' });
      }
      if (method === 'ping') return reply({});
      if (method === 'tools/list') return reply({ tools: MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema, annotations: { readOnlyHint: true } })) });
      if (method === 'tools/call') {
        const tool = MCP_TOOLS.find((x) => x.name === params.name);
        if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
        try { return reply({ content: [{ type: 'text', text: JSON.stringify(await tool.run(params.arguments || {})) }] }); }
        catch (e) { return reply({ content: [{ type: 'text', text: 'Error: ' + (e.message || 'failed') }], isError: true }); }
      }
      if (method === 'prompts/list') return reply({ prompts: MCP_PROMPTS.map(({ name, description }) => ({ name, description })) });
      if (method === 'prompts/get') {
        const p = MCP_PROMPTS.find((x) => x.name === params.name);
        if (!p) return fail(-32602, `Unknown prompt: ${params.name}`);
        return reply({ description: p.description, messages: [{ role: 'user', content: { type: 'text', text: p.text } }] });
      }
      if (typeof method === 'string' && method.startsWith('notifications/')) return;
      fail(-32601, `Method not found: ${method}`);
    } catch (e) { fail(-32603, e.message || 'Internal error'); }
  };
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      for (const one of Array.isArray(m) ? m : [m]) handle(one);
    }
  });
  process.stdin.on('end', () => process.exit(0));
  console.error(`InvestorView MCP server ${VERSION} ready (data file: ${DATA_FILE})`);
}

let sea = null; // set when running as a packaged single-file executable
try { const s = require('node:sea'); if (s.isSea()) sea = s; } catch { /* plain node */ }

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(url, req, res);
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(PUB, rel);
    if (file !== PUB && !file.startsWith(PUB + path.sep)) return send(res, 403, 'Forbidden', 'text/plain');
    const done = (err, buf) => {
      if (err) return send(res, 404, 'Not found', 'text/plain');
      send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream');
    };
    if (!sea) return fs.readFile(file, done);
    // packaged exe: the page files are embedded in the executable
    try { done(null, Buffer.from(sea.getAsset('public/' + path.relative(PUB, file).split(path.sep).join('/')))); } catch (e) { done(e); }
  } catch (e) {
    send(res, 502, { error: e.message || 'Server error' });
  }
});

// Open app windows: each page keeps a connection to /api/alive open (see app.js), so the server knows when the
// last window is closed, however the browser arranges its processes.
let windows = 0, everWindow = false, windowGoneAt = 0;
function aliveStream(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write(': open\n\n');
  windows++; everWindow = true;
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(ping); windows--; if (!windows) windowGoneAt = Date.now(); });
}
// The packaged app stops when its last window has been closed for 5 seconds (time enough for a reload). If no window
// connects within 45 seconds of starting, the app window did not work: open the default browser instead.
function watchWindows() {
  const started = Date.now();
  const timer = setInterval(() => {
    if (windows > 0) return;
    if (everWindow) { if (Date.now() - windowGoneAt > 5000) process.exit(0); return; }
    if (Date.now() - started > 45000) { clearInterval(timer); openBrowser(); stopWhenIdle(); }
  }, 1000);
}
const URL_LOCAL = `http://localhost:${PORT}`;
const NO_OPEN = !!process.env.NO_OPEN || process.argv.includes('--no-open');
let lastRequest = Date.now();
server.on('request', () => { lastRequest = Date.now(); });
function openBrowser() {
  const cmd = process.platform === 'win32' ? `start "" ${URL_LOCAL}` : process.platform === 'darwin' ? `open ${URL_LOCAL}` : `xdg-open ${URL_LOCAL}`;
  require('child_process').exec(cmd, () => {});
}
// The packaged app shows the page in a window of its own: Microsoft Edge (part of Windows) or Chrome in "app" mode,
// which has no tabs or address bar. It uses its own browser profile, so the window is separate from normal browsing.
function findAppBrowser() {
  if (process.platform !== 'win32') return null;
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const rel of ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe']) {
    for (const r of roots) { const p = path.join(r, rel); if (fs.existsSync(p)) return p; }
  }
  return null;
}
// Opens the window. owner = this process runs the server and stops when the window is closed.
function openApp(owner) {
  if (!sea || NO_OPEN) return; // only the packaged exe opens anything by itself
  const exe = process.argv.includes('--browser') ? null : findAppBrowser();
  if (exe) {
    const profile = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'InvestorView', 'window');
    try {
      fs.mkdirSync(profile, { recursive: true });
      const child = require('child_process').spawn(exe, [`--app=${URL_LOCAL}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
        '--disable-background-mode', '--disable-features=msEdgeStartupBoost,Translate', '--window-size=1440,900'], { stdio: 'ignore', detached: !owner });
      if (!owner) { child.unref(); return; }
      child.on('error', () => { openBrowser(); stopWhenIdle(); });
      // Not child.on('exit'): when an Edge with this profile is already running (say, one still shutting down),
      // the new Edge process hands the window over to it and exits at once, while the window stays open.
      watchWindows();
      return;
    } catch { /* fall through to the default browser */ }
  }
  openBrowser();
  if (owner) stopWhenIdle();
}
// Shown in a normal browser tab there is no window to watch, and the exe has no console to close, so it stops
// by itself once the page has been closed for ten minutes (an open page asks for prices at least once a minute).
function stopWhenIdle() {
  setInterval(() => { if (!windows && Date.now() - lastRequest > 10 * 60000) process.exit(0); }, 30000);
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { // already running: show its window instead of starting twice
    console.log(`Port ${PORT} is already in use - InvestorView is probably already running. Opening ${URL_LOCAL}`);
    openApp(false);
    return setTimeout(() => process.exit(0), 1500);
  }
  console.error(e.message); process.exit(1);
});
if (process.argv.includes('--mcp')) startMcp(); // AI-tool mode: no web server, talk MCP on stdin/stdout
else server.listen(PORT, '127.0.0.1', () => {
  console.log(`InvestorView ${VERSION} running at ${URL_LOCAL}`);
  openApp(true);
});
