/**
 * 종합 4/5 이상 실전 성과 추적(포워드 테스트) 테스트
 *
 *  1) optimal.html 성과 추적 카드 · terminal-shell.js/CSS 전역 탭 정렬·숨기기(⚙ 탭) 정적 검사
 *  2) 수익률·거래일·벤치마크 계산 단위 검사
 *  3) GET /api/optimal-signals 자동 편입(시드) · 중복 방지(최근 포착일만 갱신) · 초기 시드 경로
 *  4) GET /api/optimal-track — 현재 수익률 · 경과 거래일 · KODEX 200/나스닥100 대비 · 1M/3M 도달 기록 · 요약 통계
 *
 * 실제 네이버에는 접속하지 않는다. 모든 업스트림 응답은 이 파일 안의 mock이다.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-optimal-track-'));
process.env.WATCHLIST_FILE = path.join(tmpDir, 'watchlist.json');
process.env.INTRADAY_STATE_FILE = path.join(tmpDir, 'intraday-state.json');
process.env.FAIRPRICE_DATA_DIR = tmpDir;
process.env.OPTIMAL_TRACK_FILE = path.join(tmpDir, 'optimal-track-log.json');
process.env.STATS_USER = 'owner';
process.env.STATS_PASS = 'testpass';
process.env.PORT = '39994';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.UPSTASH_URL;
delete process.env.UPSTASH_TOKEN;

let fail = 0, pass = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + JSON.stringify(detail === undefined ? null : detail).slice(0, 600)); }
  else { pass++; console.log('  OK    ' + name); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function textRes(status, text) {
  return {
    ok: status >= 200 && status < 300, status,
    text: async () => text,
    arrayBuffer: async () => Buffer.from(text, 'utf8'),
  };
}
function jsonRes(status, obj) { return textRes(status, JSON.stringify(obj)); }
function round2(v) { return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100; }
function pct(cur, base) { return round2((Number(cur) / Number(base) - 1) * 100); }
function avg(arr) { const a = arr.filter(v => v !== null && Number.isFinite(v)); return a.length ? round2(a.reduce((x, y) => x + y, 0) / a.length) : null; }

/* ───────────── mock 일봉 시리즈 ───────────── */

const TRACK_FILE = process.env.OPTIMAL_TRACK_FILE;

const DATES = (() => {
  const out = [];
  let d = new Date(Date.UTC(2026, 11, 18));   // 마지막 거래일 2026-12-18(금)
  while (out.length < 180) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) out.unshift(d.toISOString().slice(0, 10));
    d = new Date(d.getTime() - 86400000);
  }
  return out;
})();
const LAST_IDX = DATES.length - 1;

// test-optimal.js와 같은 신호 패턴(상승·하락·2파 눌림·가속)을 마지막 종가가 스냅샷 현재가와 같아지도록 스케일한다.
const SERIES_FN = {
  up: i => 100 + i * 0.5,
  pullback: i => (i < 140 ? 100 + i * 0.8 : (212 - (i - 140) * 1.4 + Math.sin(i) * 0.3)),
  quad: i => (i < 150 ? 100 : 100 + Math.pow(i - 150, 2) * 0.03),
  flatup: i => (i < 150 ? 100 + Math.sin(i * 0.5) * 0.4 : 100 + (i - 150) * 0.9),
  down: i => 300 - i * 0.8,
};
const CODE_SERIES = { '005930': 'up', '000660': 'down', '207940': 'pullback', '373220': 'quad' };
const TARGET_LAST = { '005930': 70000, '000660': 120000, '207940': 90000, '373220': 300000 };
const barsCache = {};

function barsForCode(code) {
  if (barsCache[code]) return barsCache[code];
  let fn;
  if (code === '069500') fn = i => 10000 + i * 10;          // KODEX 200 — 완만한 상승(마지막 11390)
  else if (code === '133690') fn = i => 20000 + i * 25;     // 나스닥100 — 완만한 상승(마지막 23475)
  else {
    const kind = CODE_SERIES[code] || 'up';
    const raw = SERIES_FN[kind];
    const target = TARGET_LAST[code] || 50000;
    const scale = target / raw(LAST_IDX);
    fn = i => raw(i) * scale;
  }
  const bars = DATES.map((date, i) => {
    const c = Math.round(fn(i) * 100) / 100;
    return {
      date,
      open: Math.round((c * 0.998) * 100) / 100,
      high: Math.round((c * 1.006) * 100) / 100,
      low: Math.round((c * 0.994) * 100) / 100,
      close: c,
      volume: 1000000 + (i % 7) * 100000,
    };
  });
  barsCache[code] = bars;
  return bars;
}
function chartApiText(code) {
  const bars = barsForCode(code);
  const lines = ["[['날짜', '시가', '고가', '저가', '종가', '거래량', '외국인소진율']"];
  for (const r of bars) lines.push(`["${r.date.replace(/-/g, '')}", ${r.open}, ${r.high}, ${r.low}, ${r.close}, ${r.volume}, 45.61]`);
  lines.push(']');
  return lines.join('\n');
}
function trendRows(code) {
  const dates = DATES.slice(-20);
  const positive = code === '005930' || code === '207940' || code === '373220';
  return dates.map((dt, i) => {
    const inst = positive ? 350000 : -350000;
    const frn = positive ? 200000 : -200000;
    const vol = i === 19 ? 15000000 : 10000000;
    return {
      itemCode: code, bizdate: dt,
      foreignerPureBuyQuant: frn.toLocaleString('en-US'),
      foreignerHoldRatio: '45.61%',
      organPureBuyQuant: (inst > 0 ? '+' : '') + inst.toLocaleString('en-US'),
      individualPureBuyQuant: '+100',
      closePrice: '100,000', compareToPreviousClosePrice: '0',
      accumulatedTradingVolume: vol.toLocaleString('en-US'),
    };
  });
}

const WATCHLIST = {
  updatedAt: '2026-12-19T00:00:00.000Z',
  categories: [
    { id: 'semiconductor', name: '반도체', stocks: [
      { code: '005930', name: '삼성전자' },
      { code: '000660', name: 'SK하이닉스' },
    ] },
    { id: 'bio', name: '바이오', stocks: [{ code: '207940', name: '삼성바이오로직스' }] },
  ],
};
const INTRADAY_STATE = {
  version: 1,
  updatedAt: '2026-12-19T03:00:00.000Z',       // KST 2026-12-19 12:00 → 기준일 2026-12-19(토)
  options: { regime: 'up', kbasePct: 4.64, entryGapPct: 0, reachBandPct: 0 },
  summary: { stocksTotal: 4, quotes: 4, fairValued: 4, eligible: 3, watchlistStocks: 3, undervaluedCount: 2, newlyEnteredCount: 0, reachedFairCount: 0 },
  signals: {
    undervalued: [
      { code: '373220', name: 'LG에너지솔루션', price: 300000, fairPrice: 450000, gapPct: -33.33, isNew: false, prevGapPct: -30 },
      { code: '005930', name: '삼성전자', price: 70000, fairPrice: 100000, gapPct: -30, isNew: false, prevGapPct: -28 },
    ],
    newlyEntered: [],
    reachedFair: [],
  },
  snapshot: {
    '005930': { price: 70000, fairPrice: 100000, eligible: true },
    '000660': { price: 120000, fairPrice: 100000, eligible: false },
    '207940': { price: 90000, fairPrice: 120000, eligible: true },
    '373220': { price: 300000, fairPrice: 450000, eligible: true },
  },
};

function axisFixture(labels) {
  const keys = ['value', 'flow', 'wave', 'squeeze', 'trend'];
  const out = {};
  keys.forEach((k, i) => { out[k] = { pass: (labels[i] === 1), label: k + (labels[i] === 1 ? ' 충족' : ' 미충족'), score: 0 }; });
  return out;
}

(async () => {
  /* ══════════════ 1. 정적 검사 ══════════════ */
  console.log('\n[1] 종합 성과 추적 카드 · 전역 탭 정렬·숨기기 정적 검사');
  const optSrc = fs.readFileSync(path.join(__dirname, 'public', 'optimal.html'), 'utf8');
  const shellJs = fs.readFileSync(path.join(__dirname, 'public', 'terminal-shell.js'), 'utf8');
  const shellCss = fs.readFileSync(path.join(__dirname, 'public', 'terminal-shell.css'), 'utf8');
  const srvSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');

  check('optimal.html — 실전 성과 추적(포워드 테스트) 카드 · 안내 1줄 · 요약 KPI 5개 · 종목 리스트',
    optSrc.includes('실전 성과 추적') && optSrc.includes('포워드 테스트') &&
    optSrc.includes('과거 재무 데이터가 없어 오늘부터 4/5 이상 포착 종목의 실제 수익률을 기록합니다') &&
    ['trkCount', 'trkAvg', 'trkWin', 'trkVsKodex', 'trkVsNasdaq'].every(id => optSrc.includes('id="' + id + '"')) &&
    optSrc.includes('id="trkList"') && optSrc.includes('api/optimal-track'));
  check('optimal.html — 종목 클릭 시 terminal.html?code=…&preset=optimal 이동 (.trk-item → openTerminal)',
    optSrc.includes("closest('.trk-item[data-code]')") && optSrc.includes("closest('.optcard[data-code], .trk-item[data-code]')") &&
    optSrc.includes("'terminal.html?code=' + encodeURIComponent(code) + '&preset=optimal'"));
  check('optimal.html — 5축 배지 · 1M/3M 도달 표시 · 포착일/경과 거래일/벤치마크 대비',
    optSrc.includes('axisBadges') && optSrc.includes('data-axis=') && optSrc.includes('milestoneHtml') &&
    optSrc.includes('거래일 경과') && optSrc.includes('KODEX 200 대비') && optSrc.includes('나스닥100 대비') &&
    optSrc.includes('포착 ') && optSrc.includes('→ 현재 '));
  check('optimal.html — 추적 카드 오늘(전일 대비) 등락 칩 trk-today · /api/realtime 50코드 배치 · 누적 수익률과 분리 · 실패 시 생략',
    optSrc.includes("todayChangeChipHtml(rtQuoteFor(e.code), 'trk-today')") && optSrc.includes('trk-today-row') &&
    optSrc.includes("api/realtime?codes=") && optSrc.includes('for (var i = 0; i < codes.length; i += 50)') &&
    optSrc.includes('포착일 대비 누적 수익률과 별개') && optSrc.includes('function loadRealtime()') &&
    optSrc.includes('function refreshAll(withRefresh)') && optSrc.includes("if (chg === null) return null;") &&
    shellCss.includes('--kr-up-fg:#D70015') && shellCss.includes('--kr-down-fg:#0066CC') && shellCss.includes('--kr-flat-fg:#6E6E73'));
  check('optimal.html — 누적 수익률·벤치마크 대비(%p)·KPI 한국식 색(수익 + 빨강 · 손실 − 파랑 · 0 회색) · 괴리율(.opt-gap.g/.r) 저평가 초록 유지',
    optSrc.includes("function pctCls(v){ var n = num(v); return n === null ? '' : (n > 0 ? 'kr-up' : (n < 0 ? 'kr-down' : 'kr-flat')); }") &&
    optSrc.includes('.trk-kpi .v.kr-up{color:var(--kr-up-fg)}') && optSrc.includes('.trk-ret.kr-up{color:var(--kr-up-fg)}') &&
    optSrc.includes('.trk-bench b.kr-down{color:var(--kr-down-fg)}') && !optSrc.includes('.trk-ret.g{color:var(--green2)}') &&
    optSrc.includes('.opt-gap.g{color:var(--green2)}') && optSrc.includes('.opt-gap.r{color:var(--red2)}'));
  check('optimal.html — 모바일 390px 대응 CSS (560px 1열·2열 KPI · overflow-wrap:anywhere · min-width:0)',
    optSrc.includes('@media (max-width:560px)') && optSrc.includes('.trk-kpis{grid-template-columns:repeat(2,minmax(0,1fr))') &&
    optSrc.includes('.trk-list{grid-template-columns:minmax(0,1fr)}') && optSrc.includes('overflow-wrap:anywhere') && optSrc.includes('min-width:0'));
  check('optimal.html — 추적 카드 점수: 포착 점수(e.totalScore) → 현재 스캔 점수(state.payload.results totalScore) · 둘 다 없으면 생략 · 4/5 배지 유지',
    optSrc.includes('function currentScoreFor(code)') && optSrc.includes('function trackScoreRowHtml(e)') &&
    optSrc.includes('clampScore(e.totalScore)') && optSrc.includes('clampScore(r.totalScore)') &&
    optSrc.includes("if (cap === null && cur === null) return '';") &&
    optSrc.includes("scoreChipHtml('포착', cap, 'cap'") && optSrc.includes("scoreChipHtml('현재', cur, 'cur'") &&
    optSrc.includes('<div class="trk-scores">') && optSrc.includes('trk-score-arrow') && optSrc.includes('<small>/100점</small>') &&
    optSrc.includes('scoreHtml +') && optSrc.includes('matchBadge(e.matchCount)') &&
    optSrc.includes('if (track.payload) renderTrack();'));
  check('optimal.html — 추적 카드에도 거래대금 한 줄(오늘·평균 있을 때만) · avgTradingValue20d·tvHtml · 기존 점수 행·오늘 칩 유지',
    optSrc.includes("turnoverRowHtml({ today: rtTradingValueFor(e.code), avg: e.avgTradingValue20d, days: e.avgTradingValueDays }, 'trk')") &&
    optSrc.includes('tvHtml +') && optSrc.includes("todayChangeChipHtml(rtQuoteFor(e.code), 'trk-today')") &&
    optSrc.includes('trackScoreRowHtml(e)') && optSrc.includes('.trk-item .opttv-row{background:var(--surface);border:1px solid var(--line)}'));
  check('optimal.html — 가짜 숫자 없음(Math.random 미사용) · 데이터 없음 표기',
    !/Math\.random/.test(optSrc) && optSrc.includes("if (n === null) return '—'"));

  check('terminal-shell.js — ⚙ 탭 버튼이 전역 상단 내비게이션(.vnav) 끝에 추가',
    shellJs.includes('id="navSettingsBtn"') && shellJs.includes('⚙') && shellJs.includes('탭</button>') &&
    /function navHtml\(active\)/.test(shellJs) && /return links \+\s*'<button type="button" class="navtabs-btn"/.test(shellJs));
  check('terminal-shell.js — 모달: 전체 탭 목록 · ↑/↓ 이동 · 보이기/숨기기 스위치 · 기본값 초기화 · 적용',
    shellJs.includes('navSheetBackdrop') && shellJs.includes('role="dialog"') && shellJs.includes('aria-modal="true"') &&
    shellJs.includes('data-nav-move="-1"') && shellJs.includes('data-nav-move="1"') && shellJs.includes('data-nav-hide=') &&
    shellJs.includes('role="switch"') && shellJs.includes('aria-checked=') &&
    shellJs.includes('id="navSheetReset"') && shellJs.includes('기본값 초기화') && shellJs.includes('id="navSheetApply"') && shellJs.includes('적용'));
  check('terminal-shell.js — localStorage fp_nav_prefs { order, hidden } 저장 · 새 탭 자동 편입 · 최소 1개 표시 강제',
    shellJs.includes("NAV_PREFS_KEY = 'fp_nav_prefs'") && shellJs.includes('order: order, hidden: hidden') &&
    shellJs.includes('추후 추가된 새 탭 자동 편입') && shellJs.includes('if (hidden.length >= keys.length) hidden = []') &&
    shellJs.includes('if (shown <= 1) return'));
  check('terminal-shell.js — 현재 보고 있는 탭 숨김 경고 문구 · Esc/배경 클릭 닫기 · storage 동기화',
    shellJs.includes('탭이 숨겨집니다. 적용하면 상단 탭에서 사라집니다.') && shellJs.includes("e.key === 'Escape'") &&
    shellJs.includes('t === backdrop') && shellJs.includes("window.addEventListener('storage'") && shellJs.includes('refreshNavDom'));
  check('terminal-shell.js — 수동 셸(terminal.html data-shell-manual)에서도 ⚙ 탭 배선 · 기존 전역 탭 11개 유지',
    /if \(!renderChrome\(\)\) return false;\s*wireNav\(\);/.test(shellJs) && (shellJs.match(/href: '[a-z-]+\.html'/g) || []).length === 11);
  check('terminal-shell.css — ⚙ 탭 버튼 sticky 우측 고정 · 모달 · ≤600px 바텀시트',
    shellCss.includes('.vnav .navtabs-btn{') && /\.vnav \.navtabs-btn\{[^}]*position:sticky;right:0/.test(shellCss) &&
    shellCss.includes('.navsheet-backdrop{') && shellCss.includes('.navsheet-toggle') && shellCss.includes('.navsheet-foot') &&
    /@media \(max-width:600px\)\{\s*\.navsheet-backdrop\{align-items:flex-end;padding:0\}/.test(shellCss));

  check('server.js — /api/optimal-track 라우트 · Redis fairprice:optimal-track-log · 로컬 JSON 폴백',
    srvSrc.includes("app.get('/api/optimal-track'") && srvSrc.includes("OPTIMAL_TRACK_REDIS_KEY = 'fairprice:optimal-track-log'") &&
    srvSrc.includes('function optimalTrackFilePath()') && srvSrc.includes('FAIRPRICE_DATA_DIR') && srvSrc.includes('writeOptimalTrackLog'));
  check('server.js — 1M/3M = 20/60거래일 · 벤치마크 KODEX 200(069500)·나스닥100(133690) · 동시성 4',
    srvSrc.includes("key: 'm1', label: '1개월', days: 20") && srvSrc.includes("key: 'm3', label: '3개월', days: 60") &&
    srvSrc.includes("code: '069500', name: 'KODEX 200'") && srvSrc.includes("code: '133690', name: '나스닥100'") &&
    srvSrc.includes('mapLimit(entries, OPTIMAL_CONCURRENCY'));
  check('server.js — /api/optimal-signals 빌드 시 자동 편입을 try/catch로 감싸 메인 스캔 응답 보호',
    /try \{ await syncOptimalTrackFromSignals\(payload\); \}\s*catch/.test(srvSrc));

  /* ══════════════ 2. 계산 단위 검사 ══════════════ */
  console.log('\n[2] 수익률·벤치마크·거래일 계산 단위 검사');
  const realFetch = globalThis.fetch;
  const server = require('./server.js');

  check('pctChange — 상승/하락/동일/결측', server.pctChange(110, 100) === 10 && server.pctChange(90, 100) === -10 && server.pctChange(100, 100) === 0 && server.pctChange(null, 100) === null && server.pctChange(110, 0) === null);
  const tb = [{ date: '2026-12-17', close: 10 }, { date: '2026-12-18', close: 20 }];
  check('findBarIndexOnOrBefore/barCloseOnOrBefore — date 이하 마지막 봉', server.findBarIndexOnOrBefore(tb, '2026-12-19') === 1 && server.findBarIndexOnOrBefore(tb, '2026-12-18') === 1 && server.findBarIndexOnOrBefore(tb, '2026-12-17') === 0 && server.findBarIndexOnOrBefore(tb, '2026-12-16') === -1 && server.barCloseOnOrBefore(tb, '2026-12-18') === 20 && server.barCloseOnOrBefore(tb, '2026-12-01') === null);

  /* ══════════════ 3. 서버 기동 + 시드·중복 방지 ══════════════ */
  console.log('\n[3] /api/optimal-signals 자동 편입(초기 시드) · 중복 방지');
  fs.writeFileSync(process.env.WATCHLIST_FILE, JSON.stringify(WATCHLIST));
  fs.writeFileSync(process.env.INTRADAY_STATE_FILE, JSON.stringify(INTRADAY_STATE));
  try { fs.rmSync(TRACK_FILE, { force: true }); } catch {}

  const base = 'http://127.0.0.1:' + process.env.PORT;
  const calls = { chart: {}, trend: {} };
  let activeUp = 0, maxUpActive = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('api.finance.naver.com/siseJson.naver')) {
      const code = (u.match(/[?&]symbol=(\d{6})/) || [])[1] || '';
      calls.chart[code] = (calls.chart[code] || 0) + 1;
      activeUp++; maxUpActive = Math.max(maxUpActive, activeUp);
      await sleep(5);
      activeUp--;
      return textRes(200, chartApiText(code));
    }
    if (u.includes('m.stock.naver.com/api/stock/') && u.includes('/trend')) {
      const code = (u.match(/\/api\/stock\/(\d{6})\/trend/) || [])[1] || '';
      calls.trend[code] = (calls.trend[code] || 0) + 1;
      activeUp++; maxUpActive = Math.max(maxUpActive, activeUp);
      await sleep(5);
      activeUp--;
      return jsonRes(200, trendRows(code));
    }
    throw new Error('unexpected upstream fetch: ' + u);
  };

  async function http(method, p, headers, opts) {
    const h = Object.assign({}, headers || {});
    if (!(opts && opts.noAuth) && !h.Authorization) h.Authorization = 'Basic ' + Buffer.from(process.env.STATS_USER + ':' + process.env.STATS_PASS).toString('base64');
    const r = await realFetch(base + p, { method, headers: h });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, headers: r.headers };
  }
  async function waitReady() {
    for (let i = 0; i < 80; i++) {
      try { const r = await realFetch(base + '/api/health'); if (r.ok) return true; } catch {}
      await sleep(50);
    }
    return false;
  }
  const ready = await waitReady();
  check('테스트 서버 기동 · /api/health features.optimalTrack=true · navTabSettings=true', ready === true && (await http('GET', '/api/health')).json.features.optimalTrack === true && (await http('GET', '/api/health')).json.features.navTabSettings === true);
  if (!ready) throw new Error('server did not start');

  {
    const first = await http('GET', '/api/optimal-signals');
    check('GET /api/optimal-signals — 200 · 4종목 스캔 · 4/5 이상 2종목(삼성전자 5/5 · LG에너지솔루션 5/5)',
      first.status === 200 && first.json.ok === true && first.json.results.length === 4 &&
      first.json.results.find(r => r.code === '005930').matchCount === 5 &&
      first.json.results.find(r => r.code === '373220').matchCount >= 4 &&
      first.json.results.find(r => r.code === '207940').matchCount === 3 &&
      first.json.results.find(r => r.code === '000660').matchCount <= 1,
      first.json.results.map(r => [r.code, r.matchCount, r.totalScore]));

    check('초기 시드 — 4/5 이상 2종목만 로컬 JSON 폴백에 저장(파일 생성)', fs.existsSync(TRACK_FILE));
    const log1 = JSON.parse(fs.readFileSync(TRACK_FILE, 'utf8'));
    check('시드 기록 구조 — 005930·373220만 · 포착일=기준일(2026-12-19) · 포착가 · 5축 배지 · milestones 비어 있음',
      log1.entries.length === 2 && log1.entries.map(e => e.code).sort().join(',') === '005930,373220' &&
      log1.entries.every(e => e.capturedDate === '2026-12-19' && e.lastCapturedDate === '2026-12-19' && e.signalCount === 1 &&
        e.capturePrice > 0 && e.axis && Object.keys(e.axis).length === 5 && Object.values(e.axis).every(a => typeof a.pass === 'boolean') &&
        Object.keys(e.milestones || {}).length === 0),
      log1.entries.map(e => ({ code: e.code, d: e.capturedDate, p: e.capturePrice, m: e.captureMatchCount, ax: Object.keys(e.axis || {}) })));
    const e005930 = log1.entries.find(e => e.code === '005930');
    check('삼성전자 시드 — 포착가 70000 · 5/5 · 가치/수급/파동/SQZ/추세 배지 저장',
      e005930.capturePrice === 70000 && e005930.captureMatchCount === 5 && e005930.axis.value.pass === true && e005930.axis.flow.pass === true && e005930.axis.wave.pass === true && e005930.axis.trend.pass === true,
      e005930 && { p: e005930.capturePrice, m: e005930.captureMatchCount, axis: e005930.axis });

    const basic = 'Basic ' + Buffer.from('owner:testpass').toString('base64');
    const refresh = await http('GET', '/api/optimal-signals?refresh=1', { Authorization: basic });
    const log2 = JSON.parse(fs.readFileSync(TRACK_FILE, 'utf8'));
    check('같은 날 재스캔(?refresh=1) — 중복 기록 없음(2건 유지) · signalCount 그대로 1 · 포착일 유지',
      refresh.status === 200 && refresh.json.results.length === 4 && log2.entries.length === 2 &&
      log2.entries.every(e => e.signalCount === 1 && e.capturedDate === '2026-12-19'),
      log2.entries.map(e => [e.code, e.signalCount]));

    const syncRes = await server.syncOptimalTrackFromSignals({
      updatedAt: '2026-12-22T07:00:00.000Z',
      sourceStateAt: '2026-12-22T06:00:00.000Z',   // KST 2026-12-22 15:00
      results: [
        { code: '005930', name: '삼성전자', price: 71000, fairPrice: 100000, matchCount: 4, totalScore: 80, items: axisFixture([1, 1, 1, 1, 0]) },
        { code: '000950', name: '전방', price: 32900, fairPrice: 234024, matchCount: 4, totalScore: 89, items: axisFixture([1, 1, 1, 0, 1]) },
        { code: '999999', name: '3/5종목', price: 1000, fairPrice: 2000, matchCount: 3, totalScore: 70, items: axisFixture([1, 1, 1, 0, 0]) },
      ],
    });
    const log3 = JSON.parse(fs.readFileSync(TRACK_FILE, 'utf8'));
    const s005930 = log3.entries.find(e => e.code === '005930');
    const s000950 = log3.entries.find(e => e.code === '000950');
    check('연속 포착(다음 날) — 기존 미청산 기록 유지 · 최근 포착일만 갱신 · signalCount 2 · 포착가 유지',
      syncRes.added === 1 && syncRes.updated === 1 && log3.entries.length === 3 &&
      s005930.capturedDate === '2026-12-19' && s005930.capturePrice === 70000 && s005930.lastCapturedDate === '2026-12-22' && s005930.signalCount === 2 &&
      s005930.lastScore === 80 && s005930.lastMatchCount === 4,
      { syncRes, s005930 });
    check('신규 4/5 이상(000950 전방) 편입 · 포착일=기준일(2026-12-22) · 포착가 32900 · 3/5 이하(999999) 제외',
      !!s000950 && s000950.capturedDate === '2026-12-22' && s000950.capturePrice === 32900 && s000950.captureMatchCount === 4 && !log3.entries.some(e => e.code === '999999'),
      s000950);

    /* ══════════════ 4. GET /api/optimal-track — 수익률·벤치마크·1M/3M ══════════════ */
    console.log('\n[4] GET /api/optimal-track — 수익률 · 경과 거래일 · 벤치마크 대비 · 1M/3M 도달 기록');

    // 시드 상태(2026-12-19 기준, mock 마지막 거래일 2026-12-18)에서 현재 수익률 0·경과 0거래일 확인
    await server.writeOptimalTrackLog({
      version: 1, createdAt: null, updatedAt: null,
      entries: [
        { code: '005930', name: '삼성전자', capturedDate: '2026-12-19', capturedAt: '2026-12-19T03:00:00.000Z', capturePrice: 70000, captureScore: 94, captureMatchCount: 5, axis: { value: { pass: true, label: '저평가' } }, lastCapturedDate: '2026-12-19', lastCapturedAt: '2026-12-19T03:00:00.000Z', lastScore: 94, lastMatchCount: 5, signalCount: 1, milestones: {} },
        { code: '373220', name: 'LG에너지솔루션', capturedDate: '2026-12-19', capturedAt: '2026-12-19T03:00:00.000Z', capturePrice: 300000, captureScore: 85, captureMatchCount: 4, axis: { value: { pass: true, label: '저평가' } }, lastCapturedDate: '2026-12-19', lastCapturedAt: '2026-12-19T03:00:00.000Z', lastScore: 85, lastMatchCount: 4, signalCount: 1, milestones: {} },
      ],
    });
    const seededTrack = await http('GET', '/api/optimal-track');
    check('GET /api/optimal-track — 200 · ok true · no-store · 시드 2건',
      seededTrack.status === 200 && seededTrack.json.ok === true && /no-store/.test(seededTrack.headers.get('cache-control') || '') && seededTrack.json.entries.length === 2,
      { status: seededTrack.status, n: seededTrack.json && seededTrack.json.entries && seededTrack.json.entries.length });
    check('기준일 당일(주말 기준 12-19) — 경과 0거래일 · 현재가=포착가 · 수익률 0% · 벤치마크 대비 0%p',
      seededTrack.json.entries.every(e => e.elapsedDays === 0 && e.returnPct === 0 && e.currentPrice === e.capturePrice && e.excessKodex200Pct === 0 && e.excessNasdaq100Pct === 0 && e.milestones.m1 === null && e.milestones.m3 === null),
      seededTrack.json.entries.map(e => ({ code: e.code, el: e.elapsedDays, ret: e.returnPct, cur: e.currentPrice, cap: e.capturePrice })));
    check('요약 통계 — 추적 2건 · 평균 수익률 0 · 승률 0% · KODEX200/나스닥100 대비 0%p',
      seededTrack.json.summary.count === 2 && seededTrack.json.summary.avgReturnPct === 0 && seededTrack.json.summary.winRatePct === 0 &&
      seededTrack.json.summary.avgExcessKodex200Pct === 0 && seededTrack.json.summary.avgExcessNasdaq100Pct === 0,
      seededTrack.json.summary);

    // 경과 25거래일(1M 도달·3M 미달) · 경과 70거래일(1M·3M 모두 도달) 수동 기록으로 정확한 수치 검증
    const idxA = LAST_IDX - 25;   // 114
    const idxB = LAST_IDX - 70;   // 69
    const barsA = barsForCode('005930');
    const barsB = barsForCode('373220');
    const kdBars = barsForCode('069500');
    const nqBars = barsForCode('133690');

    const capA = barsA[idxA].close;
    const capB = barsB[idxB].close;
    await server.writeOptimalTrackLog({
      version: 1, createdAt: null, updatedAt: null,
      entries: [
        { code: '005930', name: '삼성전자', capturedDate: DATES[idxA], capturedAt: DATES[idxA] + 'T06:00:00.000Z', capturePrice: capA, captureScore: 94, captureMatchCount: 5, axis: axisFixture([1, 1, 1, 1, 1]), lastCapturedDate: DATES[idxA], lastCapturedAt: DATES[idxA] + 'T06:00:00.000Z', lastScore: 94, lastMatchCount: 5, signalCount: 1, milestones: {} },
        { code: '373220', name: 'LG에너지솔루션', capturedDate: DATES[idxB], capturedAt: DATES[idxB] + 'T06:00:00.000Z', capturePrice: capB, captureScore: 85, captureMatchCount: 4, axis: axisFixture([1, 1, 1, 0, 1]), lastCapturedDate: DATES[idxB], lastCapturedAt: DATES[idxB] + 'T06:00:00.000Z', lastScore: 85, lastMatchCount: 4, signalCount: 1, milestones: {} },
      ],
    });

    const track = await http('GET', '/api/optimal-track');
    const tA = track.json.entries.find(e => e.code === '005930');
    const tB = track.json.entries.find(e => e.code === '373220');

    const expRetA = pct(barsA[LAST_IDX].close, capA);
    const expRetB = pct(barsB[LAST_IDX].close, capB);
    const expKdA = pct(kdBars[LAST_IDX].close, kdBars[idxA].close);
    const expNqA = pct(nqBars[LAST_IDX].close, nqBars[idxA].close);
    const expKdB = pct(kdBars[LAST_IDX].close, kdBars[idxB].close);
    const expNqB = pct(nqBars[LAST_IDX].close, nqBars[idxB].close);

    check('A(경과 25거래일) — 현재가·수익률·경과 거래일·KODEX200/나스닥100 대비 초과수익',
      tA.elapsedDays === 25 && tA.currentPrice === barsA[LAST_IDX].close && tA.returnPct === expRetA &&
      tA.kodex200ReturnPct === expKdA && tA.nasdaq100ReturnPct === expNqA &&
      tA.excessKodex200Pct === round2(expRetA - expKdA) && tA.excessNasdaq100Pct === round2(expRetA - expNqA),
      { tA: { el: tA.elapsedDays, ret: tA.returnPct, kd: tA.kodex200ReturnPct, nq: tA.nasdaq100ReturnPct, exK: tA.excessKodex200Pct, exN: tA.excessNasdaq100Pct }, exp: { expRetA, expKdA, expNqA } });
    check('B(경과 70거래일) — 현재 수익률·벤치마크 대비 초과수익',
      tB.elapsedDays === 70 && tB.currentPrice === barsB[LAST_IDX].close && tB.returnPct === expRetB &&
      tB.excessKodex200Pct === round2(expRetB - expKdB) && tB.excessNasdaq100Pct === round2(expRetB - expNqB),
      { tB: { el: tB.elapsedDays, ret: tB.returnPct, exK: tB.excessKodex200Pct, exN: tB.excessNasdaq100Pct }, exp: { expRetB, expKdB, expNqB } });

    const tvDoneA = barsForCode('005930').filter(b => b.date < server.kstDate());
    const tvDoneB = barsForCode('373220').filter(b => b.date < server.kstDate());
    const expTvAvgA = Math.round(tvDoneA.slice(-20).reduce((a, b) => a + b.close * b.volume, 0) / 20);
    const expTvAvgB = Math.round(tvDoneB.slice(-20).reduce((a, b) => a + b.close * b.volume, 0) / 20);
    check('추적 항목에 평균 거래대금 — avgTradingValue20d(최근 완료 20거래일 종가×거래량 근사) · days 20 · basis · 오늘 봉 제외',
      tA.avgTradingValue20d === expTvAvgA && tB.avgTradingValue20d === expTvAvgB &&
      tA.avgTradingValueDays === 20 && tB.avgTradingValueDays === 20 &&
      tA.avgTradingValueBasis === 'close_x_volume' && tB.avgTradingValueBasis === 'close_x_volume' &&
      tA.avgTradingValueTo === DATES[LAST_IDX] && tA.avgTradingValueFrom === DATES[LAST_IDX - 19],
      { a: { got: tA.avgTradingValue20d, exp: expTvAvgA, days: tA.avgTradingValueDays, to: tA.avgTradingValueTo }, b: { got: tB.avgTradingValue20d, exp: expTvAvgB } });

    const mA1 = tA.milestones.m1;
    const expM1A = pct(barsA[idxA + 20].close, capA);
    const expM1KdA = pct(kdBars[idxA + 20].close, kdBars[idxA].close);
    const expM1NqA = pct(nqBars[idxA + 20].close, nqBars[idxA].close);
    check('A 1개월(20거래일) 도달 기록 — 도달일=포착+20거래일 · 그 시점 수익률·KODEX200·나스닥100 고정 · 3개월 미도달(null)',
      !!mA1 && mA1.days === 20 && mA1.reachedDate === DATES[idxA + 20] && mA1.price === barsA[idxA + 20].close &&
      mA1.returnPct === expM1A && mA1.kodex200ReturnPct === expM1KdA && mA1.nasdaq100ReturnPct === expM1NqA &&
      mA1.excessKodex200Pct === round2(expM1A - expM1KdA) && mA1.excessNasdaq100Pct === round2(expM1A - expM1NqA) &&
      typeof mA1.recordedAt === 'string' && tA.milestones.m3 === null,
      { mA1, exp: { expM1A, expM1KdA, expM1NqA } });

    const mB1 = tB.milestones.m1;
    const mB3 = tB.milestones.m3;
    const expM3B = pct(barsB[idxB + 60].close, capB);
    const expM3KdB = pct(kdBars[idxB + 60].close, kdBars[idxB].close);
    const expM3NqB = pct(nqBars[idxB + 60].close, nqBars[idxB].close);
    check('B 1개월·3개월(60거래일) 도달 기록 — 각 도달일과 그 시점 수익률·벤치마크',
      !!mB1 && mB1.days === 20 && mB1.reachedDate === DATES[idxB + 20] && mB1.returnPct === pct(barsB[idxB + 20].close, capB) &&
      !!mB3 && mB3.days === 60 && mB3.reachedDate === DATES[idxB + 60] && mB3.price === barsB[idxB + 60].close &&
      mB3.returnPct === expM3B && mB3.kodex200ReturnPct === expM3KdB && mB3.nasdaq100ReturnPct === expM3NqB,
      { mB1, mB3, expM3B, expM3KdB, expM3NqB });

    const stored = JSON.parse(fs.readFileSync(TRACK_FILE, 'utf8'));
    const storedA = stored.entries.find(e => e.code === '005930');
    check('도달 기록은 로그(JSON)에 저장 — 1M/3M milestones 기록됨', !!storedA.milestones.m1 && storedA.milestones.m1.reachedDate === DATES[idxA + 20] && stored.entries.find(e => e.code === '373220').milestones.m3.days === 60);

    const recordedAtA1 = mA1.recordedAt;
    await sleep(15);
    const track2 = await http('GET', '/api/optimal-track');
    const mA1again = track2.json.entries.find(e => e.code === '005930').milestones.m1;
    check('재조회해도 이미 기록된 1M/3M 은 덮어쓰지 않음(recordedAt 유지)', mA1again.recordedAt === recordedAtA1 && mA1again.returnPct === expM1A);

    const sm = track.json.summary;
    const expWins = [expRetA, expRetB].filter(v => v > 0).length;
    check('요약 통계 — 누적 2건 · 평균 수익률 · 승률 · 벤치마크 대비 평균 · 1M/3M 도달 수',
      sm.count === 2 && sm.graded === 2 && sm.avgReturnPct === avg([expRetA, expRetB]) &&
      sm.wins === expWins && sm.winRatePct === round2(expWins / 2 * 100) &&
      sm.avgExcessKodex200Pct === avg([round2(expRetA - expKdA), round2(expRetB - expKdB)]) &&
      sm.avgExcessNasdaq100Pct === avg([round2(expRetA - expNqA), round2(expRetB - expNqB)]) &&
      sm.m1Reached === 2 && sm.m3Reached === 1 && sm.avgElapsedDays === avg([25, 70]),
      { sm, exp: { avg: avg([expRetA, expRetB]), wins: expWins, exK: avg([round2(expRetA - expKdA), round2(expRetB - expKdB)]) } });
    check('정렬 — 현재 수익률 높은 순 · 응답에 벤치마크 현재가/기간 수익률·disclaimer 포함',
      Array.isArray(track.json.entries) && track.json.entries.every((e, i, arr) => i === 0 || arr[i - 1].returnPct >= e.returnPct) &&
      track.json.benchmarks.length === 2 && track.json.benchmarks.some(b => b.code === '069500' && b.currentClose > 0) &&
      track.json.benchmarks.some(b => b.code === '133690' && b.currentClose > 0) &&
      typeof track.json.disclaimer === 'string' && track.json.disclaimer.includes('투자 권유가 아닙니다'),
      track.json.benchmarks);

    // 로그가 비어 있을 때 GET /api/optimal-track 첫 호출이 스스로 초기 시드하는지
    try { fs.rmSync(TRACK_FILE, { force: true }); } catch {}
    server.__resetOptimalTrackMemory();
    server.__clearCaches();
    calls.chart = {}; calls.trend = {};
    const seedViaTrack = await http('GET', '/api/optimal-track');
    check('빈 로그에서 GET /api/optimal-track 첫 호출 — /api/optimal-signals 스캔으로 초기 시드 2건 자동 저장',
      seedViaTrack.status === 200 && seedViaTrack.json.entries.length === 2 &&
      seedViaTrack.json.entries.map(e => e.code).sort().join(',') === '005930,373220' &&
      seedViaTrack.json.entries.every(e => e.capturedDate === '2026-12-19') && fs.existsSync(TRACK_FILE),
      { status: seedViaTrack.status, n: seedViaTrack.json && seedViaTrack.json.entries && seedViaTrack.json.entries.length });

    // 4/5 이상 신호가 하나도 없으면 엔트리 0건으로 정상 200
    try { fs.rmSync(TRACK_FILE, { force: true }); } catch {}
    server.__resetOptimalTrackMemory();
    await server.writeOptimalTrackLog({ version: 1, createdAt: null, updatedAt: null, entries: [] });
    const emptyTrack = await server.computeOptimalTrackView({ entries: [] });
    check('추적 0건 — 예외 없이 count 0 · avgReturnPct null · winRatePct null', emptyTrack.payload.ok === true && emptyTrack.payload.summary.count === 0 && emptyTrack.payload.summary.avgReturnPct === null && emptyTrack.payload.summary.winRatePct === null && emptyTrack.payload.entries.length === 0);
  }

  console.log('\n[5] 정리');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  console.log('\n' + (fail ? fail + '건 실패' : '전부 통과') + ` (${pass}개 확인)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('테스트 실행 중 오류:', e);
  process.exit(1);
});
