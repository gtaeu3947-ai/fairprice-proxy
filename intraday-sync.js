/**
 * 장중 전 종목 스캔 — 토스증권 Open API 현재가 × fairprice-proxy 적정주가(B안)
 *
 * 평일 장중(09:00~15:30 KST)에 Lightsail 크론에서 주기적으로 실행하는 스크립트.
 *
 *   1) fairprice-proxy에서 미리 계산해 둔 종목별 재무 기초데이터(자기자본·ROE 3년·주식수)로
 *      적정주가를 계산한다. 국면 기본값은 B안(상승장 kAdj=-0.5, w=0.9 / flat·down 유지)
 *      이며, 기준 요구수익률 기본값은 계산기와 같은 AA 4.64%다.
 *   2) 토스 API getPrices로 전 종목(최대 200종목씩 배치) 현재가를 받아 대조한다.
 *   3) ① 현재 저평가 종목(현재가 < 적정주가, 괴리율 기준)과 신규 진입,
 *      ② 이전 스캔 대비 적정주가에 도달한 종목을 뽑아 data/intraday-state.json에 저장한다.
 *      — 개인 보유주식·계좌 정보는 일절 저장하지 않는다(공개 가능한 시세 데이터만).
 *   4) FAIRPRICE_SERVER_URL이 있으면 결과를 Render 서버(PUT /api/intraday/signals)로 밀어 넣는다.
 *
 * 실행:
 *   node intraday-sync.js                        # 장중 스캔 1회
 *   node intraday-sync.js --force                # 장외 시간에도 강제 스캔(테스트·수동)
 *   node intraday-sync.js --refresh-stocks       # 종목 목록 캐시 강제 갱신
 *   node intraday-sync.js --refresh-fundamentals --limit 200   # 적정주가 기초데이터만 갱신
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { fairValue, gapPct } = require('./public/fairvalue-core.js');
const tossApi = require('./toss-api.js');

const ROOT = __dirname;

/* ───────────────────────── 경로·환경 ───────────────────────── */

function dataDir() { return process.env.FAIRPRICE_DATA_DIR || path.join(ROOT, 'data'); }
function stateFile() { return process.env.INTRADAY_STATE_FILE || path.join(dataDir(), 'intraday-state.json'); }
function fundamentalsFile() { return process.env.INTRADAY_FUNDAMENTALS_FILE || path.join(dataDir(), 'fairvalue-fundamentals.json'); }
function stocksFile() { return process.env.INTRADAY_STOCKS_FILE || path.join(dataDir(), 'toss-stocks.json'); }
function watchlistFile() { return process.env.WATCHLIST_FILE || path.join(ROOT, 'watchlist.json'); }

const DEFAULT_OPTIONS = {
  regime: 'up',          // B안: REGIME.up { kAdj: -0.5, w: 0.9 }
  kbasePct: 4.64,        // AA 5년물 — 계산기·스크리너 기본값
  entryGapPct: 0,        // 저평가 진입 기준 괴리율(%). 0이면 "현재가 < 적정주가"
  reachBandPct: 0,       // 적정주가 도달 기준 괴리율(%). 0이면 "현재가 >= 적정주가"
  maxSignals: 150,       // 신호 목록 최대 저장 개수
  fundamentalsRefreshLimit: 25,
  fundamentalsMaxAgeDays: 7,
};

function numOr(v, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function optionsFromEnv(overrides = {}) {
  const o = overrides && typeof overrides === 'object' ? overrides : {};
  const regimeRaw = o.regime || process.env.FAIRPRICE_REGIME || DEFAULT_OPTIONS.regime;
  const regime = ['up', 'flat', 'down'].includes(regimeRaw) ? regimeRaw : 'up';
  return {
    regime,
    kbasePct: numOr(o.kbasePct ?? process.env.FAIRPRICE_KBASE, DEFAULT_OPTIONS.kbasePct),
    entryGapPct: Math.max(0, numOr(o.entryGapPct ?? process.env.INTRADAY_ENTRY_GAP_PCT, DEFAULT_OPTIONS.entryGapPct)),
    reachBandPct: numOr(o.reachBandPct ?? process.env.INTRADAY_REACH_BAND_PCT, DEFAULT_OPTIONS.reachBandPct),
    maxSignals: Math.max(1, Math.floor(numOr(o.maxSignals ?? process.env.INTRADAY_MAX_SIGNALS, DEFAULT_OPTIONS.maxSignals))),
    fundamentalsRefreshLimit: Math.max(0, Math.floor(numOr(o.fundamentalsRefreshLimit ?? process.env.INTRADAY_FUNDAMENTALS_REFRESH_LIMIT, DEFAULT_OPTIONS.fundamentalsRefreshLimit))),
    fundamentalsMaxAgeDays: Math.max(0.01, numOr(o.fundamentalsMaxAgeDays ?? process.env.INTRADAY_FUNDAMENTALS_MAX_AGE_DAYS, DEFAULT_OPTIONS.fundamentalsMaxAgeDays)),
  };
}

function round2(v) { return Math.round(v * 100) / 100; }

/** 6자리 숫자 코드는 앞자리 0을 채우고, 영숫자 심볼은 대문자로 맞춘다. */
function normCode(raw) {
  const s = String(raw == null ? '' : raw).trim().toUpperCase();
  if (!s) return '';
  return /^\d{1,6}$/.test(s) ? s.padStart(6, '0') : s;
}

function kstParts(d) {
  const kst = new Date(d.getTime() + 9 * 3600 * 1000);
  return {
    date: kst.toISOString().slice(0, 10),
    day: kst.getUTCDay(),
    minutes: kst.getUTCHours() * 60 + kst.getUTCMinutes(),
    stamp: kst.toISOString().slice(0, 16).replace('T', ' '),
  };
}
function kstDate(d) { return kstParts(d instanceof Date ? d : new Date(d)).date; }
function kstStamp(d) { return kstParts(d instanceof Date ? d : new Date(d)).stamp + ' KST'; }

/** 평일 09:00~15:30 KST 인지. 공휴일은 판단하지 않는다(휴장일엔 직전 시세가 그대로 온다). */
function isTradingTime(now, { force = false } = {}) {
  if (force) return true;
  const t = now instanceof Date ? now : new Date(now);
  const p = kstParts(t);
  return p.day >= 1 && p.day <= 5 && p.minutes >= 9 * 60 && p.minutes <= 15 * 60 + 30;
}

/** 아주 작은 .env 로더 — 이미 있는 환경변수는 덮지 않는다. */
function loadDotEnv(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined && process.env[key] !== '') continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    process.env[key] = val;
  }
}

/* ───────────────────────── 파일 입출력 ───────────────────────── */

function loadJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

/* ───────────────────────── 관심종목 ───────────────────────── */

function normalizeWatchlist(raw) {
  const cats = raw && Array.isArray(raw.categories) ? raw.categories : [];
  return {
    updatedAt: (raw && raw.updatedAt) || null,
    categories: cats.map((c, i) => {
      const stocks = (Array.isArray(c.stocks) ? c.stocks : []).map(s => {
        const code = normCode(typeof s === 'object' && s ? (s.code ?? s.symbol) : s);
        const name = (typeof s === 'object' && s && s.name) ? String(s.name) : null;
        return { code, name };
      }).filter(s => s.code);
      return { id: c.id || ('cat-' + (i + 1)), name: String(c.name || c.id || ('카테고리 ' + (i + 1))), stocks };
    }),
  };
}

function loadWatchlist(file = watchlistFile()) {
  const raw = loadJsonSafe(file, { categories: [] });
  return normalizeWatchlist(raw);
}

/** 관심종목 카테고리에서 종목을 평평하게 펼친다. 같은 종목이 여러 카테고리에 있으면 첫 이름을 쓴다. */
function collectWatchlistStocks(watchlist) {
  const map = new Map();
  for (const cat of (watchlist && watchlist.categories) || []) {
    for (const s of cat.stocks || []) {
      const code = normCode(s.code);
      if (!code) continue;
      if (!map.has(code)) map.set(code, { code, name: s.name || null, categories: [cat.name] });
      else if (!map.get(code).name && s.name) map.get(code).name = s.name;
      if (map.has(code) && !map.get(code).categories.includes(cat.name)) map.get(code).categories.push(cat.name);
    }
  }
  return [...map.values()];
}

async function fetchRemoteWatchlist(serverUrl, { fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const base = String(serverUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('serverUrl 없음');
  const res = await fetchImpl(`${base}/api/watchlist?raw=1`, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = JSON.parse(text);
  if (!j || !Array.isArray(j.categories)) throw new Error('categories 없음');
  return normalizeWatchlist(j);
}

/* ───────────────────────── 적정주가 ───────────────────────── */

/**
 * 재무 기초데이터 → 종목별 적정주가(B안 기본).
 * fundamentalsByCode: { "005930": { equityEok, roe:[3년전,2년전,전년], shares, treasury, ok? } }
 * 반환: { "005930": { fairPrice, roeW, kPct, w, positiveExcess } }
 */
function computeFairMap(fundamentalsByCode, opts = {}) {
  const o = optionsFromEnv(opts);
  const out = {};
  for (const [rawCode, f] of Object.entries(fundamentalsByCode || {})) {
    if (!f || f.ok === false) continue;
    const code = normCode(rawCode);
    if (!code) continue;
    const equityEok = Number(f.equityEok);
    const shares = Number(f.shares);
    const treasury = Number(f.treasury) || 0;
    const sharesOut = shares - treasury;
    if (!(equityEok > 0) || !(shares > 0) || !(sharesOut > 0)) continue;
    const roe = Array.isArray(f.roe) ? f.roe.map(v => (v == null || v === '') ? null : Number(v)) : [];
    if (roe.length < 3) continue;
    const last3 = roe.slice(-3);
    if (last3.some(v => v == null || !Number.isFinite(v))) continue;

    const fv = fairValue(equityEok, last3[0], last3[1], last3[2], o.kbasePct, o.regime, sharesOut);
    if (fv.fairPrice == null || !Number.isFinite(fv.fairPrice) || fv.fairPrice <= 0) continue;

    out[code] = {
      fairPrice: Math.round(fv.fairPrice),
      roeW: round2(fv.roeW),
      kPct: Math.round(fv.k * 10000) / 100,
      w: fv.w,
      // 초과이익(ROE > 요구수익률)이 양수인 종목만 신호 대상으로 삼는다 — 스크리너와 같은 기준.
      positiveExcess: fv.roeW > fv.k * 100,
    };
  }
  return out;
}

/** 서버 /api/stock/:code 응답을 캐시 항목으로 바꾼다. */
function toFundamentalEntry(resp, now = new Date()) {
  const at = now instanceof Date ? now : new Date(now);
  const fetchedAt = at.toISOString();
  if (!resp || typeof resp !== 'object') return { ok: false, fetchedAt };
  const equityEok = Number(resp.equityEok);
  const shares = Number(resp.shares);
  const treasury = Number(resp.treasury) || 0;
  const roe = Array.isArray(resp.roe) ? resp.roe.slice(-3).map(v => (v == null || v === '') ? null : Number(v)) : [];
  while (roe.length < 3) roe.unshift(null);
  const ok = equityEok > 0 && shares > 0 && shares - treasury > 0 && roe.every(v => v != null && Number.isFinite(v));
  return {
    ok,
    name: resp.name || null,
    equityEok: Number.isFinite(equityEok) && equityEok > 0 ? equityEok : null,
    roe: roe.map(v => (v != null && Number.isFinite(v)) ? v : null),
    shares: Number.isFinite(shares) && shares > 0 ? shares : null,
    treasury: Number.isFinite(treasury) && treasury > 0 ? treasury : 0,
    bps: resp.bps != null && Number.isFinite(Number(resp.bps)) ? Number(resp.bps) : null,
    warnings: Array.isArray(resp.warnings) ? resp.warnings.slice(0, 3) : [],
    fetchedAt,
  };
}

async function fetchFundamentalsFromServer(code, { serverUrl, fetchImpl = (...a) => globalThis.fetch(...a), now = () => new Date() } = {}) {
  const base = String(serverUrl || '').replace(/\/+$/, '');
  const res = await fetchImpl(`${base}/api/stock/${encodeURIComponent(code)}`);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('JSON 응답이 아님'); }
  return toFundamentalEntry(j, typeof now === 'function' ? now() : now);
}

/**
 * 오래됐거나 없는 종목의 기초데이터를 limit개까지 순차 갱신한다.
 * 관심종목 코드를 먼저 처리한다 (매일 신선하게).
 */
async function refreshFundamentals(byCode, codes, { limit = 25, maxAgeMs = 7 * 86400000, watchlistMaxAgeMs = 86400000, watchlistCodes = [], fetchOne, now = Date.now() } = {}) {
  if (!byCode || typeof byCode !== 'object') byCode = {};
  const watch = new Set((watchlistCodes || []).map(normCode));
  const unique = [...new Set((codes || []).map(normCode).filter(Boolean))];
  const isStale = (code) => {
    const f = byCode[code];
    if (!f || !f.fetchedAt) return true;
    const age = now - new Date(f.fetchedAt).getTime();
    const maxAge = watch.has(code) ? Math.min(maxAgeMs, watchlistMaxAgeMs) : maxAgeMs;
    return !(age >= 0 && age < maxAge);
  };
  const stale = unique.filter(isStale).sort((a, b) => {
    const aw = watch.has(a) ? 1 : 0, bw = watch.has(b) ? 1 : 0;
    return bw - aw;   // 관심종목 먼저
  });
  const targets = stale.slice(0, Math.max(0, Math.floor(limit)));
  let updated = 0, failed = 0;
  for (const code of targets) {
    try {
      const entry = await fetchOne(code);
      if (entry && entry.ok) { byCode[code] = entry; updated++; }
      else if (entry) { byCode[code] = entry; failed++; }   // 실패도 fetchedAt을 남겨 매 실행 재시도를 막는다
      else failed++;
    } catch (e) {
      failed++;
    }
  }
  return { attempted: targets.length, updated, failed, staleRemaining: Math.max(0, stale.length - targets.length) };
}

/* ───────────────────────── 현재가·스냅샷·신호 ───────────────────────── */

function quotesToPriceMap(quotes) {
  const map = {};
  if (Array.isArray(quotes)) {
    for (const q of quotes) {
      if (!q) continue;
      const code = normCode(q.symbol ?? q.code);
      const price = Number(q.lastPrice ?? q.price);
      if (code && Number.isFinite(price) && price > 0) map[code] = price;
    }
  } else if (quotes && typeof quotes === 'object') {
    for (const [rawCode, v] of Object.entries(quotes)) {
      const code = normCode(rawCode);
      const price = Number(v && typeof v === 'object' ? (v.lastPrice ?? v.price) : v);
      if (code && Number.isFinite(price) && price > 0) map[code] = price;
    }
  }
  return map;
}

/**
 * 스캔 결과 스냅샷. 값은 { price, fairPrice, eligible }.
 *  - 관심종목 코드는 시세만 있어도(적정가 없어도) 포함해 화면에 현재가를 보여준다.
 *  - 그 외 종목은 현재가·적정주가가 둘 다 있을 때만 저장한다.
 */
function buildSnapshot(priceMap, fairMap, watchlistCodes = []) {
  const watch = new Set((watchlistCodes || []).map(normCode).filter(Boolean));
  const symbols = new Set([...Object.keys(priceMap || {}), ...watch]);
  const snapshot = {};
  for (const code of [...symbols].sort()) {
    const p = Number(priceMap ? priceMap[code] : null);
    const price = Number.isFinite(p) && p > 0 ? p : null;
    const fv = fairMap ? fairMap[code] : null;
    const fairPrice = fv && fv.fairPrice != null && Number.isFinite(Number(fv.fairPrice)) && Number(fv.fairPrice) > 0
      ? Math.round(Number(fv.fairPrice)) : null;
    const isWatch = watch.has(code);
    if (!isWatch && (price == null || fairPrice == null)) continue;
    if (isWatch && price == null && fairPrice == null) continue;
    snapshot[code] = { price, fairPrice, eligible: !!(fv && fv.positiveExcess) };
  }
  return snapshot;
}

/**
 * 신호 판정.
 *  - undervalued  : 지금 저평가 종목 (괴리율 gap < -entryGapPct)
 *  - newlyEntered : 그중 이번 스캔에 새로 저평가권에 들어온 종목
 *                   (이전 스캔에 없었거나, 이전 괴리율이 기준 이상이었음)
 *  - reachedFair  : 이전 스캔엔 적정주가 미만(gap < reachBandPct)이었는데
 *                   이번 스캔엔 적정주가 이상(gap >= reachBandPct)에 도달한 종목
 * 첫 스캔(prevSnapshot 없음)은 기준선만 잡고 newlyEntered·reachedFair는 비운다.
 */
function detectSignals(prevSnapshot, snapshot, opts = {}) {
  const entryGapPct = Math.max(0, numOr(opts.entryGapPct, DEFAULT_OPTIONS.entryGapPct));
  const reachBandPct = numOr(opts.reachBandPct, DEFAULT_OPTIONS.reachBandPct);
  const maxSignals = Math.max(1, Math.floor(numOr(opts.maxSignals, DEFAULT_OPTIONS.maxSignals)));
  const names = opts.names || {};
  const baseline = !prevSnapshot || typeof prevSnapshot !== 'object' || Object.keys(prevSnapshot).length === 0;

  const undervalued = [];
  const newlyEntered = [];
  const reachedFair = [];

  for (const [rawCode, s] of Object.entries(snapshot || {})) {
    if (!s || s.eligible === false) continue;
    const code = normCode(rawCode);
    const g = gapPct(s.price, s.fairPrice);
    if (g == null) continue;
    const gap = round2(g);
    const prev = (!baseline && prevSnapshot[rawCode]) ? prevSnapshot[rawCode] : null;
    const prevGapRaw = prev ? gapPct(prev.price, prev.fairPrice) : null;
    const prevGap = prevGapRaw == null ? null : round2(prevGapRaw);
    const name = names[code] || names[rawCode] || code;

    if (gap < -entryGapPct) {
      const prevWasUndervalued = prevGap != null && prevGap < -entryGapPct;
      const isNew = !baseline && !prevWasUndervalued;
      const entry = {
        code, name,
        price: s.price,
        fairPrice: s.fairPrice,
        gapPct: gap,
        isNew,
        prevGapPct: prevGap,
      };
      undervalued.push(entry);
      if (isNew) newlyEntered.push(entry);
    }

    if (gap >= reachBandPct && prevGap != null && prevGap < reachBandPct) {
      reachedFair.push({
        code, name,
        price: s.price,
        fairPrice: s.fairPrice,
        gapPct: gap,
        prevPrice: prev ? prev.price : null,
        prevFairPrice: prev ? prev.fairPrice : null,
        prevGapPct: prevGap,
      });
    }
  }

  const byGap = (a, b) => (a.gapPct - b.gapPct) || a.code.localeCompare(b.code);
  undervalued.sort(byGap);
  newlyEntered.sort(byGap);
  reachedFair.sort(byGap);

  return {
    baseline,
    undervalued: undervalued.slice(0, maxSignals),
    newlyEntered: newlyEntered.slice(0, maxSignals),
    reachedFair: reachedFair.slice(0, maxSignals),
    counts: {
      undervalued: undervalued.length,
      newlyEntered: newlyEntered.length,
      reachedFair: reachedFair.length,
    },
  };
}

/**
 * 한 번의 스캔을 계산해 state 객체를 만든다(순수 함수 — 테스트용).
 */
function scanOnce({ stocks = [], quotes = [], fundamentalsByCode = {}, watchlist = null, prevState = null, options = {}, now = new Date() } = {}) {
  const opt = optionsFromEnv(options);
  const names = {};
  for (const s of stocks || []) {
    const code = normCode(s.symbol ?? s.code);
    if (code) names[code] = s.name || names[code] || code;
  }
  const wlStocks = collectWatchlistStocks(watchlist);
  for (const s of wlStocks) {
    if (s.name) names[s.code] = s.name;
  }
  for (const [rawCode, f] of Object.entries(fundamentalsByCode || {})) {
    const code = normCode(rawCode);
    if (code && f && f.name && !names[code]) names[code] = f.name;
  }

  const fairMap = computeFairMap(fundamentalsByCode, opt);
  const priceMap = quotesToPriceMap(quotes);
  const snapshot = buildSnapshot(priceMap, fairMap, wlStocks.map(s => s.code));
  const prevSnapshot = prevState && prevState.snapshot ? prevState.snapshot : null;
  const signals = detectSignals(prevSnapshot, snapshot, { ...opt, names });

  const entries = Object.values(snapshot);
  const summary = {
    stocksTotal: (stocks && stocks.length) || Object.keys(priceMap).length,
    quotes: Object.keys(priceMap).length,
    fairValued: entries.filter(e => e.price != null && e.fairPrice != null).length,
    eligible: entries.filter(e => e.eligible).length,
    watchlistStocks: wlStocks.length,
    fundamentalsCached: Object.keys(fundamentalsByCode || {}).length,
    undervaluedCount: signals.counts.undervalued,
    newlyEnteredCount: signals.counts.newlyEntered,
    reachedFairCount: signals.counts.reachedFair,
  };

  return {
    version: 1,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    options: {
      regime: opt.regime,
      kbasePct: opt.kbasePct,
      entryGapPct: opt.entryGapPct,
      reachBandPct: opt.reachBandPct,
    },
    baseline: signals.baseline,
    summary,
    signals: {
      undervalued: signals.undervalued,
      newlyEntered: signals.newlyEntered,
      reachedFair: signals.reachedFair,
    },
    snapshot,
  };
}

/* ───────────────────────── 서버 푸시 ───────────────────────── */

async function pushStateToServer(state, { serverUrl, user, pass, fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const base = String(serverUrl || '').replace(/\/+$/, '');
  if (!base) return { pushed: false, reason: 'FAIRPRICE_SERVER_URL 없음' };
  if (!user || !pass) return { pushed: false, reason: 'FAIRPRICE_STATS_USER/FAIRPRICE_STATS_PASS(또는 STATS_USER/STATS_PASS) 없음' };
  const auth = Buffer.from(`${user}:${pass}`).toString('base64');
  const res = await fetchImpl(`${base}/api/intraday/signals`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
    body: JSON.stringify(state),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`상태 푸시 실패 (HTTP ${res.status}): ${text.slice(0, 200)}`);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { pushed: true, response: parsed };
}

/* ───────────────────────── CLI ───────────────────────── */

const USAGE = `사용법: node intraday-sync.js [옵션]
  --force                       장외 시간이어도 스캔 실행
  --refresh-stocks              토스 전체 종목 목록 캐시를 오늘 날짜로 강제 갱신
  --refresh-fundamentals        적정주가 기초데이터만 갱신하고 종료
  --limit N                     --refresh-fundamentals 시 갱신할 종목 수 (기본 200)
  --regime up|flat|down         적정주가 국면 (기본 up = B안)
  --kbase 4.64                  기준 요구수익률 % (기본 4.64)
  --help                        이 도움말`;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') out.force = true;
    else if (a === '--refresh-fundamentals') out.refreshFundamentals = true;
    else if (a === '--refresh-stocks') out.refreshStocks = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--limit') out.limit = Number(argv[++i]);
    else if (a.startsWith('--limit=')) out.limit = Number(a.slice(8));
    else if (a === '--regime') out.regime = argv[++i];
    else if (a.startsWith('--regime=')) out.regime = a.slice(9);
    else if (a === '--kbase') out.kbase = Number(argv[++i]);
    else if (a.startsWith('--kbase=')) out.kbase = Number(a.slice(8));
  }
  return out;
}

async function main(argv = process.argv.slice(2), overrides = {}) {
  const log = overrides.log || ((...a) => console.log(...a));
  if (!overrides.skipDotEnv) loadDotEnv(path.join(ROOT, '.env'));
  const args = parseArgs(argv);
  if (args.help) { log(USAGE); return 0; }

  const now = overrides.now instanceof Date ? overrides.now : new Date();
  const opts = optionsFromEnv({
    regime: args.regime,
    kbasePct: args.kbase,
    ...(overrides.options || {}),
  });
  const serverUrl = String(overrides.serverUrl ?? process.env.FAIRPRICE_SERVER_URL ?? '').replace(/\/+$/, '');
  const fetchImpl = overrides.fetch || ((...a) => globalThis.fetch(...a));
  // 기본은 모듈 전역 토스 클라이언트(환경변수 자격증명). 테스트에서 fetch를 주입하면 그걸 쓰는 클라이언트로 대체한다.
  const toss = overrides.tossClient || (overrides.fetch ? tossApi.createClient({ fetch: overrides.fetch }) : tossApi);

  // 1) 관심종목 — 서버에 저장된 최신 목록(관리자가 PUT으로 수정했을 수 있음)을 우선 읽는다.
  let watchlist = null;
  if (serverUrl) {
    try { watchlist = await fetchRemoteWatchlist(serverUrl, { fetchImpl }); }
    catch (e) { log('[intraday] 원격 관심종목을 못 읽어 로컬 watchlist.json을 씁니다: ' + e.message); }
  }
  if (!watchlist) watchlist = loadWatchlist(watchlistFile());
  const wlStocks = collectWatchlistStocks(watchlist);
  const wlCodes = wlStocks.map(s => s.code);

  // 2) 기초데이터 캐시
  const fundFile = fundamentalsFile();
  const fundCache = loadJsonSafe(fundFile, { updatedAt: null, byCode: {} });
  if (!fundCache.byCode || typeof fundCache.byCode !== 'object') fundCache.byCode = {};

  // 3) 종목 목록 (하루 단위 캐시)
  const cached = loadJsonSafe(stocksFile(), null);
  const todayKst = kstDate(now);
  let stocks = (cached && Array.isArray(cached.stocks)) ? cached.stocks : [];
  const needStocksFetch = !args.refreshFundamentals
    && (args.refreshStocks || !cached || cached.date !== todayKst || !Array.isArray(cached.stocks));
  if (needStocksFetch) {
    try {
      const all = await toss.getAllStocks({ status: 'ACTIVE', securityType: 'STOCK' });
      stocks = all.map(s => ({ symbol: s.symbol, name: s.name, market: s.market, isCommonShare: s.isCommonShare }));
      saveJsonAtomic(stocksFile(), { date: todayKst, fetchedAt: now.toISOString(), count: stocks.length, stocks });
      log(`[intraday] 토스 전체 종목 목록 ${stocks.length}개 갱신`);
    } catch (e) {
      // 토스 일시 오류면 어제 받아둔 종목 목록이라도 써서 스캔을 이어간다.
      if (!stocks.length) throw e;
      log(`[intraday] 종목 목록 갱신 실패(${e.message}) — 캐시된 ${stocks.length}개로 진행`);
    }
  }

  // 4) 기초데이터 갱신 (fairprice-proxy 서버 /api/stock/:code 재사용)
  const refreshLimit = args.refreshFundamentals
    ? Math.max(0, Math.floor(numOr(args.limit, numOr(process.env.INTRADAY_FUNDAMENTALS_LIMIT, 200))))
    : opts.fundamentalsRefreshLimit;
  if (refreshLimit > 0) {
    if (!serverUrl) {
      log('[intraday] FAIRPRICE_SERVER_URL이 없어 기초데이터 갱신을 건너뜁니다(기존 캐시만 사용).');
    } else {
      const allCodes = [...new Set([
        ...wlCodes,
        ...stocks.map(s => normCode(s.symbol)),
        ...Object.keys(fundCache.byCode).map(normCode),
      ].filter(Boolean))];
      const res = await refreshFundamentals(fundCache.byCode, allCodes, {
        limit: refreshLimit,
        maxAgeMs: opts.fundamentalsMaxAgeDays * 86400000,
        watchlistCodes: wlCodes,
        fetchOne: (code) => fetchFundamentalsFromServer(code, { serverUrl, fetchImpl, now: () => now }),
        now: now.getTime(),
      });
      if (res.attempted > 0) {
        fundCache.updatedAt = now.toISOString();
        saveJsonAtomic(fundFile, fundCache);
      }
      log(`[intraday] 적정주가 기초데이터 갱신: 시도 ${res.attempted} (성공 ${res.updated}, 실패 ${res.failed}, 남은 ${res.staleRemaining})`);
    }
  }

  if (args.refreshFundamentals) return 0;

  if (!args.force && !isTradingTime(now)) {
    log(`[intraday] ${kstStamp(now)} 장외 시간(KST 평일 09:00~15:30 아님) — 스캔을 건너뜁니다.`);
    return 0;
  }

  // 5) 현재가 — 전 종목 + 기초데이터 보유 종목 + 관심종목 (getPrices가 200종목씩 배치 호출)
  const symbols = [...new Set([
    ...stocks.map(s => normCode(s.symbol)),
    ...Object.keys(fundCache.byCode).map(normCode),
    ...wlCodes,
  ].filter(Boolean))];
  if (!symbols.length) throw new Error('조회할 종목이 없습니다. 토스 전체 종목 목록을 받지 못했습니다.');
  const quotes = await toss.getPrices(symbols);

  // 6) 신호 판정·저장
  const sFile = stateFile();
  const prevState = loadJsonSafe(sFile, null);
  const state = scanOnce({
    stocks,
    quotes,
    fundamentalsByCode: fundCache.byCode,
    watchlist,
    prevState,
    options: opts,
    now,
  });
  saveJsonAtomic(sFile, state);

  // 7) Render 서버로 상태 푸시
  const pushUser = overrides.statsUser ?? process.env.FAIRPRICE_STATS_USER ?? process.env.STATS_USER;
  const pushPass = overrides.statsPass ?? process.env.FAIRPRICE_STATS_PASS ?? process.env.STATS_PASS;
  if (serverUrl) {
    try {
      const r = await pushStateToServer(state, { serverUrl, user: pushUser, pass: pushPass, fetchImpl });
      if (r.pushed) log('[intraday] 서버 상태 푸시 완료');
      else log('[intraday] 서버 상태 푸시 생략: ' + r.reason);
    } catch (e) {
      log('[intraday] 서버 상태 푸시 실패: ' + e.message);
    }
  }

  const s = state.summary;
  log(`[intraday] ${kstStamp(now)} 스캔 완료 — 종목 ${s.stocksTotal}, 시세 ${s.quotes}, 적정가 ${s.fairValued}, 저평가 ${s.undervaluedCount}(신규 ${s.newlyEnteredCount}), 적정가 도달 ${s.reachedFairCount}`);
  return 0;
}

if (require.main === module) {
  main().then(code => process.exit(code || 0)).catch((e) => {
    console.error('[intraday] 오류: ' + (e && e.message ? e.message : e));
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_OPTIONS,
  USAGE,
  dataDir, stateFile, fundamentalsFile, stocksFile, watchlistFile,
  optionsFromEnv, numOr, round2, normCode, kstDate, kstStamp, isTradingTime,
  loadDotEnv, loadJsonSafe, saveJsonAtomic,
  normalizeWatchlist, loadWatchlist, collectWatchlistStocks, fetchRemoteWatchlist,
  computeFairMap, toFundamentalEntry, fetchFundamentalsFromServer, refreshFundamentals,
  quotesToPriceMap, buildSnapshot, detectSignals, scanOnce,
  pushStateToServer, parseArgs, main,
};
