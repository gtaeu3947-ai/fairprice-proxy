/**
 * 젤리 탭 테스트 — jelly-strategy.js 단위 검사 · public/jelly.html · GET /jelly.html · GET /api/jelly-plan
 *
 * 실제 네이버에는 접속하지 않는다. 모든 업스트림 일봉 응답은 이 파일 안의 mock이다.
 * (실데이터 백테스트 결과는 배포 후 실제 URL에서 확인한다.)
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-jelly-'));
process.env.WATCHLIST_FILE = path.join(tmpDir, 'watchlist.json');
process.env.INTRADAY_STATE_FILE = path.join(tmpDir, 'intraday-state.json');
process.env.FAIRPRICE_DATA_DIR = tmpDir;
process.env.STATS_USER = 'owner';
process.env.STATS_PASS = 'testpass';
process.env.PORT = '39994';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.UPSTASH_URL;
delete process.env.UPSTASH_TOKEN;

let fail = 0, pass = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + JSON.stringify(detail === undefined ? null : detail).slice(0, 700)); }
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

/* ───────────── 일봉 픽스처 도우미 ───────────── */

const r2 = v => Math.round(v * 100) / 100;
function tradingDates(n, end) {
  const out = [];
  let d = new Date((end || '2026-12-18') + 'T00:00:00Z');
  while (out.length < n) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.unshift(d.toISOString().slice(0, 10));
    d = new Date(d.getTime() - 86400000);
  }
  return out;
}

/**
 * 'dip-stop' 픽스처 — 완만한 상승(신호 없음) → 150번째 봉 -6% 급락(RSI ≤ 42 → 다음 날 시가 매수 신호)
 *  · 151봉: 시가 = 전일 종가 × 1.002 (시가 갭 → 다음 날 시가 체결 검증)
 *  · 152봉: 저가가 -5%까지 밀려 -4% 손절(고변동 ATR → stopPct 정확히 4%)
 * volFrom: 이 인덱스부터 일봉 변동폭 ±3.5% (ATR(14) 키워 stopPct=4%로 고정)
 */
function buildDipStopBars(opts) {
  opts = opts || {};
  const N = opts.n || 175;
  const S = opts.signalIdx || 150;
  const ds = tradingDates(N);
  const base = ds.map((_, i) => 20000 * Math.pow(1.0009, i));
  const P = r2(base[S - 1] * 0.94);
  const E = r2(P * 1.002);
  const custom = {};
  custom[S] = { close: P, open: base[S - 1], high: base[S - 1], low: P };
  custom[S + 1] = { open: E, high: E * 1.01, low: E * 0.99, close: E * 0.995 };
  custom[S + 2] = { open: E * 0.995, high: E * 1.0, low: E * 0.95, close: E * 0.955 };
  for (let k = S + 3; k < N; k++) custom[k] = { open: E * 0.955, close: E * 0.955, high: E * 0.965, low: E * 0.945 };
  const volFrom = opts.volFrom != null ? opts.volFrom : S - 16;
  return ds.map((date, i) => {
    const spec = custom[i] || {};
    const c = spec.close != null ? spec.close : base[i];
    const prev = i > 0 ? (custom[i - 1] && custom[i - 1].close != null ? custom[i - 1].close : base[i - 1]) : c;
    const o = spec.open != null ? spec.open : prev;
    const v = i >= volFrom ? 0.035 : 0.004;
    const hi = spec.high != null ? spec.high : Math.max(o, c) * (1 + v);
    const lo = spec.low != null ? spec.low : Math.min(o, c) * (1 - v);
    return { date, open: r2(o), high: r2(hi), low: r2(lo), close: r2(c), volume: 1000000 };
  });
}

/** 완만한 상승만 있는 픽스처(신호 없음). start/rate로 가격대 조정. */
function buildSmoothBars(opts) {
  opts = opts || {};
  const N = opts.n || 175;
  const ds = tradingDates(N);
  return ds.map((date, i) => {
    const c = r2((opts.start || 20000) * Math.pow(opts.rate || 1.0009, i));
    return {
      date,
      open: r2(c * 0.999), high: r2(c * 1.004), low: r2(c * 0.996), close: c, volume: 1000000,
    };
  });
}

/**
 * 'candidate' 픽스처 — 오랜 완만한 상승(신호 없음) 뒤 마지막 봉 하나만 -4.5% 급락.
 * → 마지막 봉에서 RSI(14) ≤ 42 + 종가 > SMA120 을 충족해 "다음 거래일 매수 후보"가 된다.
 */
function buildCandidateBars() {
  const N = 420;
  const ds = tradingDates(N);
  return ds.map((date, i) => {
    const trend = 60000 * Math.pow(1.0008, Math.min(i, N - 12));
    let c;
    if (i < N - 11) c = 60000 * Math.pow(1.0008, i);
    else if (i === N - 1) c = 60000 * Math.pow(1.0008, N - 2) * 0.955;
    else c = 60000 * Math.pow(1.0008, N - 12) * (1 + 0.002 * Math.sin(i * 2));
    return { date, open: r2(c * 0.999), high: r2(Math.max(c * 1.006, i === N - 1 ? c * 1.002 : 0)), low: r2(c * 0.994), close: r2(c), volume: 1000000 };
  });
}

/**
 * 'breaker' 픽스처 — 125봉 상승 뒤, 8거래일 간격으로 -10% 급락 → 다음 날 시가 매수 → -4% 손절 반복.
 * 같은 달에 6종목이 3슬롯을 나눠 손절을 반복해 월 누적 -6% 서킷브레이커가 발동한다.
 */
function buildBreakerBars() {
  const N = 170;
  const ds = tradingDates(N);
  const dipDays = new Set([128, 136, 144, 152, 160]);
  const closes = new Array(N);
  for (let i = 0; i <= 125; i++) closes[i] = 20000 * Math.pow(1.0045, i);
  let last = closes[125];
  for (let i = 126; i < N; i++) {
    if (dipDays.has(i)) last = last * 0.90;
    else if (dipDays.has(i - 1)) last = last * 0.999;
    else if (dipDays.has(i - 2)) last = last * 0.955;
    else if (dipDays.has(i - 3)) last = last * 0.965;
    else if (dipDays.has(i - 4)) last = last * 1.03;
    else last = last * 1.004;
    closes[i] = last;
  }
  return ds.map((date, i) => {
    const c = closes[i], prev = i > 0 ? closes[i - 1] : c;
    let o = prev, hi = Math.max(o, c), lo = Math.min(o, c);
    if (i > 126) {
      if (c < prev * 0.95) { o = prev; hi = prev; lo = c; }
      else if (Math.abs(c / prev - 1) < 0.002) { o = prev; hi = c * 1.005; lo = c * 0.995; }
      else { o = prev; hi = Math.max(o, c) * 1.035; lo = Math.min(o, c) * 0.965; }
    } else { hi = Math.max(o, c) * 1.035; lo = Math.min(o, c) * 0.965; }
    return { date, open: r2(o), high: r2(hi), low: r2(lo), close: r2(c), volume: 1000000 };
  });
}

/**
 * 일봉 앞쪽에 과거 이력을 덧붙여 총 total봉으로 맞춘다(기존 봉의 날짜·값은 byte 그대로 유지).
 * 720봉(직전 1년 250 + 최근 1년 250 + SMA120 워밍업 여유) mock을 만들 때 쓴다.
 */
function padHistory(bars, total) {
  const extra = Math.max(0, (total || 720) - bars.length);
  if (!extra) return bars.slice();
  const first = new Date(bars[0].date + 'T00:00:00Z');
  const prevDay = new Date(first.getTime() - 86400000).toISOString().slice(0, 10);
  const pds = tradingDates(extra, prevDay);
  const base = bars[0].close;
  const out = [];
  for (let i = 0; i < extra; i++) {
    const c = r2(base * Math.pow(1.0002, i - extra));
    out.push({ date: pds[i], open: r2(c * 0.999), high: r2(c * 1.004), low: r2(c * 0.996), close: c, volume: 1000000 });
  }
  return out.concat(bars);
}

/**
 * 'period' 픽스처 — 완만한 상승 추세 + 40봉마다 급락·반등.
 * 직전 1년·최근 1년·전체 2년 어느 구간에서도 v1·추세추종·지수 스위칭이 실제로 매매가 일어난다.
 */
function buildPeriodBars(n) {
  const N = n || 720;
  const ds = tradingDates(N);
  const closes = [];
  let p = 20000;
  for (let i = 0; i < N; i++) {
    const ph = i % 40;
    if (ph === 29) p = p * 0.96;
    else if (ph === 30) p = p * 0.935;
    else if (ph === 31) p = p * 1.035;
    else if (ph === 32) p = p * 1.035;
    else if (ph === 33) p = p * 0.995;
    else if (ph === 34) p = p * 1.002;
    else p = p * 1.0015;
    closes.push(r2(p));
  }
  return ds.map((date, i) => {
    const c = closes[i], prev = i > 0 ? closes[i - 1] : c;
    const o = r2(prev);
    return { date, open: o, high: r2(Math.max(o, c) * 1.006), low: r2(Math.min(o, c) * 0.994), close: c, volume: 1000000 };
  });
}

/* ════════════════════════════════════════════════════════════════════ */
(async () => {
  const JS = require('./jelly-strategy.js');

  /* ══════════════ 1. 정적 검사 ══════════════ */
  console.log('\n[1] 정적 검사 — jelly-strategy.js · public/jelly.html · 셸 탭 · server.js');
  const rootSrc = fs.readFileSync(path.join(__dirname, 'jelly-strategy.js'), 'utf8');
  const pubSrc = fs.readFileSync(path.join(__dirname, 'public', 'jelly-strategy.js'), 'utf8');
  const pageSrc = fs.readFileSync(path.join(__dirname, 'public', 'jelly.html'), 'utf8');
  const shellJs = fs.readFileSync(path.join(__dirname, 'public', 'terminal-shell.js'), 'utf8');
  const srvSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');

  check('jelly-strategy.js — UMD(Node module.exports · 브라우저 root.JellyStrategy)',
    rootSrc.includes("typeof module !== 'undefined' && module.exports") && rootSrc.includes('root.JellyStrategy = mod') && typeof JS.backtestJellyPortfolio === 'function' && typeof JS.buildNextDayPlan === 'function');
  check('public/jelly-strategy.js 사본이 루트 jelly-strategy.js와 바이트 동일(브라우저 로드용)',
    rootSrc === pubSrc && pageSrc.includes('<script src="jelly-strategy.js"></script>'));
  check('초기 자금 1,000,000원 · 수수료/세금(매수 0.015% · 매도 0.015% · 거래세 0.15% = 왕복 0.18%)',
    JS.INITIAL_CAPITAL === 1000000 && JS.FEES.buyPct === 0.015 && JS.FEES.sellPct === 0.015 && JS.FEES.taxPct === 0.15 && JS.roundTripCostPct() === 0.18 && Math.abs(JS.FEES.roundTripPct - 0.18) < 1e-9);
  check('전략 규칙 상수 — 20만 원 필터 · 3종목×20만 · 60/30/10 · -4% / +6% / +14% / 12거래일 · -6% / 3거래일',
    JS.RULES.maxUnitPrice === 200000 && JS.RULES.maxPositions === 3 && JS.RULES.slotBudget === 200000 &&
    JS.RULES.engineAPct === 60 && JS.RULES.standbyPct === 30 && JS.RULES.reservePct === 10 && JS.RULES.reserveCash === 100000 &&
    JS.RULES.stopLossPct === 4 && JS.RULES.atrMult === 1.8 && JS.RULES.tp1Pct === 6 && JS.RULES.tp2Pct === 14 &&
    JS.RULES.maxHoldDays === 12 && JS.RULES.breakerLossPct === 6 && JS.RULES.breakerCooldownDays === 3);
  check('면책 문구 — "실제 주문이 아닌 가상 100만 원 전략 시뮬레이션·참고용 백테스트이며 미래 수익을 보장하지 않습니다."',
    JS.DISCLAIMER === '실제 주문이 아닌 가상 100만 원 전략 시뮬레이션·참고용 백테스트이며 미래 수익을 보장하지 않습니다.' &&
    rootSrc.includes('실제 주문 API는 어디에서도 호출하지 않는다') && pageSrc.includes(JS.DISCLAIMER));
  check('실제 주문 API 호출 코드 없음 — jelly-strategy.js·jelly 섹션에 tossinvest/주문 엔드포인트 없음',
    !/tossinvest|openapi\.toss|order-cash|order-cancel|\/orders?\b/i.test(rootSrc) && !/tossinvest|order-cash|order-cancel/i.test(srvSrc.slice(srvSrc.indexOf('젤리 100만 원 전략 (/api/jelly-plan)'), srvSrc.indexOf('배포 확인용 표식'))));

  check('jelly.html — 공통 셸(terminal-shell.css·js · shellRoot · data-shell-active="jelly") + 지표·전략 스크립트',
    pageSrc.includes('<link rel="stylesheet" href="terminal-shell.css">') && pageSrc.includes('<script src="terminal-shell.js"></script>') &&
    pageSrc.includes('<div id="shellRoot"></div>') && pageSrc.includes('data-shell-active="jelly"') &&
    pageSrc.includes('<script src="indicators.js"></script>') && pageSrc.indexOf('indicators.js') < pageSrc.indexOf('jelly-strategy.js'));
  check('Apple HIG 라이트/다크 자동 대응 — 조기 테마 스크립트 + CSS 토큰(var(--...))',
    pageSrc.includes('localStorage.getItem("fp_theme")') && pageSrc.includes('"dark":"light"') && pageSrc.includes('var(--panel-bg)') && pageSrc.includes('var(--ink') && pageSrc.includes('var(--up-fg)') && pageSrc.includes('var(--down-fg)'));
  check('jelly.html — 수익률·손익·벤치마크 대비·MDD 한국식 색(수익 + 빨강 · 손실 − 파랑) · 손절 파랑/익절 빨강 · 상태 배지(.on/.cy/.warn)는 기존 토큰 유지',
    pageSrc.includes('.jl-kpi b.up{color:var(--kr-up-fg)} .jl-kpi b.down{color:var(--kr-down-fg)}') &&
    pageSrc.includes('.jl-hero-cmp .up{color:var(--kr-up-fg)} .jl-hero-cmp .down{color:var(--kr-down-fg)}') &&
    pageSrc.includes('.jl-compare-table td.up{color:var(--kr-up-fg)} .jl-compare-table td.down{color:var(--kr-down-fg)}') &&
    pageSrc.includes('.jl-yearly-table td.up{color:var(--kr-up-fg)} .jl-yearly-table td.down{color:var(--kr-down-fg)}') &&
    pageSrc.includes('.jl-pos-num .up{color:var(--kr-up-fg)} .jl-pos-num .down{color:var(--kr-down-fg)}') &&
    pageSrc.includes('.jl-table td.up{color:var(--kr-up-fg);font-weight:700} .jl-table td.down{color:var(--kr-down-fg);font-weight:700}') &&
    pageSrc.includes('.jl-level.stop{background:var(--kr-down-bg);border-color:var(--kr-down-bd);color:var(--kr-down-fg)}') &&
    pageSrc.includes('.jl-level.tp2{background:var(--kr-up-bg);border-color:var(--kr-up-bd);color:var(--kr-up-fg)}') &&
    pageSrc.includes('.jl-reason.손절{background:var(--kr-down-bg)') && pageSrc.includes('.jl-reason.이차익절{background:var(--kr-up-bg)') &&
    pageSrc.includes('.jl-badge.on{background:var(--up-bg);border-color:var(--up-bd);color:var(--up-fg)}'));
  check('히어로 카드 — 최종 평가액/총수익률/MDD/승률/손익비 + 단순 보유 대비 (id 5종)',
    ['heroFinal', 'kpiReturn', 'kpiMdd', 'kpiWin', 'kpiPf', 'kpiVsBench', 'heroCompare'].every(id => pageSrc.includes('id="' + id + '"')) &&
    pageSrc.includes('최종 평가액') && pageSrc.includes('최대낙폭 MDD') && pageSrc.includes('승률') && pageSrc.includes('손익비') && pageSrc.includes('단순 보유 대비'));
  check('자산 곡선 Canvas — equityChart · 전략(파랑 실선) vs 벤치마크(회색 점선) · devicePixelRatio 대응',
    pageSrc.includes('<canvas id="equityChart"') && pageSrc.includes('function drawChart()') && pageSrc.includes('setLineDash([5, 4])') && pageSrc.includes('window.devicePixelRatio') && pageSrc.includes("addEventListener('fp-theme-change'"));
  check('다음 거래일 후보 · 가상 주문표 — 손절/1차 익절/2차 익절 · 진입 사유 배지 · 클릭 시 terminal.html?code=...&preset=optimal',
    pageSrc.includes('다음 거래일 장전 후보 · 가상 주문표') && pageSrc.includes('orderList') &&
    pageSrc.includes('손절 (') && pageSrc.includes('1차 익절') && pageSrc.includes('2차 익절') && pageSrc.includes('jl-reasons') &&
    pageSrc.includes("'terminal.html?code=' + encodeURIComponent(code) + '&preset=optimal'"));
  check('v1 스윙 (기각) 규칙 & 자금 배분 — 60/30/10 시각화 + 서킷브레이커 4줄',
    pageSrc.includes('id="allocBar"') && pageSrc.includes('width:60%') && pageSrc.includes('width:30%') && pageSrc.includes('width:10%') &&
    (pageSrc.match(/<li><em>0[1-4]<\/em>/g) || []).length === 4 && pageSrc.includes('월 누적 손실 -6%') && pageSrc.includes('예비 현금 10%') &&
    pageSrc.includes('동일 종목 중복 보유 금지') && pageSrc.includes('시간 손절 12거래일'));
  check('매매 일지 테이블 — 날짜·종목·진입가·청산가·수익률·청산 사유(손절/1차익절/ST하락/시간손절)',
    pageSrc.includes('id="tradeBody"') && pageSrc.includes('>진입가<') && pageSrc.includes('>청산 사유<') &&
    pageSrc.includes("reason === '손절'") && pageSrc.includes("reason === '1차익절'") && pageSrc.includes("reason === 'ST하락'") && pageSrc.includes("reason === '시간손절'"));
  check('제외 종목(20만 원 초과) 접힘 안내 — details/summary + excluded',
    pageSrc.includes('<details class="jl-excluded"') && pageSrc.includes('제외 종목') && pageSrc.includes('plan.excluded') && pageSrc.includes('200,000원 초과'));
  check('모바일 390px 가로 넘침 방지 CSS — overflow-wrap:anywhere · min-width:0 · 1열 그리드 · @media',
    pageSrc.includes('overflow-wrap:anywhere') && pageSrc.includes('min-width:0') && pageSrc.includes('grid-template-columns:minmax(0,1fr)') && pageSrc.includes('@media (max-width:560px)') && pageSrc.includes('max-width:100%'));
  check('jelly.html v2 — 전략 비교표(compareBody·data-label·CAGR 열) · 8곡선 토글 칩(data-series 8개) · 전략 상세 탭(data-strategy 3개)',
    pageSrc.includes('id="compareBody"') && pageSrc.includes('id="comparePeriod"') &&
    ['최종 평가액', '총수익률', '연평균(CAGR)', 'MDD', '승률', '손익비', '거래 횟수', '수수료+세금', '벤치마크 대비'].every(t => pageSrc.includes(t)) &&
    ['v1', 'trendSwing', 'indexSwitch', 'dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx', 'benchmark'].every(k => pageSrc.includes('data-series="' + k + '"')) &&
    ['v1', 'trendSwing', 'indexSwitch'].every(k => pageSrc.includes('data-strategy="' + k + '"')) &&
    pageSrc.includes('v2 ① 저회전 추세추종') && pageSrc.includes('v2 ② 지수+현금 스위칭') && pageSrc.includes('KODEX 200') &&
    (pageSrc.match(/class="jl-tab"/g) || []).length === 3 && (pageSrc.match(/class="jl-toggle"/g) || []).length === 8);
  check('jelly.html v3 — 10년 8전략 비교: 신규 4전략 이름/색·연평균(CAGR)·전체 ON 버튼·연도별 8열 헤더·기본 4곡선 + 전체 ON 토글',
    ['글로벌 듀얼 모멘텀', '핵심+위성 70:30', '볼린저·RSI·ADX 역추세', '터틀+ADX 추세추종', '전체 ON', 'id="allToggle"', 'id="yearlyHeadRow"',
      'YEARLY_KEYS', 'function cagrOf', 'function applyShowDefaults', 'function syncToggleUi', 'function hasExtraStrategies', 'ALL_SERIES_KEYS'].every(t => pageSrc.includes(t)) &&
    ['#C2410C', '#8944AB', '#C2185B', '#7A5C00', '#FF9F0A', '#BF5AF2', '#FF6AC1', '#F5D547'].every(c => pageSrc.includes(c)) &&
    pageSrc.includes('8전략 비교 <small>') && pageSrc.includes('8전략 자산 곡선') && pageSrc.includes('해마다 8전략 중 1위') &&
    pageSrc.includes("hasExtraStrategies(p) ? ALL_SERIES_KEYS") && pageSrc.includes('activeYearlyKeys.map(cell)'));
  check('jelly.html v2 — 4곡선 색(회색 v1 · 파랑 저회전 · 청록 지수 스위칭 · 점선 벤치마크) · 다크/라이트 팔레트 · 칩 토글',
    pageSrc.includes('#8E8E93') && pageSrc.includes('#007AFF') && pageSrc.includes('#00A88F') &&
    pageSrc.includes('setLineDash([5, 4])') && pageSrc.includes("getAttribute('data-theme') === 'dark'") &&
    pageSrc.includes('state.show[sk] = !state.show[sk]') && pageSrc.includes('function renderCompare') && pageSrc.includes('function setActive'));
  check('jelly.html v2 — 비교표 모바일 390px 카드 전환(@media 760px · td::before attr(data-label)) + 탭 클릭 렌더 연결',
    pageSrc.includes('@media (max-width:760px)') && pageSrc.includes('content:attr(data-label)') &&
    pageSrc.includes('.jl-compare-table{min-width:0;display:block}') &&
    pageSrc.includes("closest('.jl-tab[data-strategy]')") && pageSrc.includes('renderOrders(p)') && pageSrc.includes('function renderTrades(p)'));
  check('jelly.html — 기간 토글 세그먼트(최근 1년·직전 1년·전체 2년·전체 10년 · data-period 4개) · 날짜 범위 표시 · 기간 배지 · ?period= 요청 · 로딩/실패 안내 · 과거 구간 주문표 안내',
    ['recent1y', 'prev1y', '2y', '10y'].every(k => pageSrc.includes('data-period="' + k + '"')) &&
    (pageSrc.match(/class="jl-period"/g) || []).length === 4 &&
    pageSrc.includes('id="periodBadge"') && pageSrc.includes('id="periodNote"') && pageSrc.includes('data-period-range') &&
    pageSrc.includes('최근 1년') && pageSrc.includes('직전 1년') && pageSrc.includes('전체 2년') && pageSrc.includes('전체 10년') &&
    pageSrc.includes("'api/jelly-plan?period=' + encodeURIComponent(key)") &&
    pageSrc.includes('function switchPeriod') && pageSrc.includes('function renderPeriodBar') &&
    pageSrc.includes('불러오는 중…') && pageSrc.includes('nextDayAvailable === false') &&
    pageSrc.includes('과거 검증 구간 — 다음 거래일 주문표는 최근 1년 기준') &&
    pageSrc.includes('renderBreakerList(p, p.backtest)') &&
    pageSrc.includes('.jl-loading') && pageSrc.includes("closest('.jl-period[data-period]')"));
  check('jelly.html — 전체 10년 연도별 수익률 표 카드(yearlyCard·yearlyBody·연도별 수익률 비교·1위 강조·KODEX 200 대비 %p) · 로그 스케일 토글(logToggle) · 생존편향·상장 시점 고지(listingNote)',
    pageSrc.includes('id="yearlyCard"') && pageSrc.includes('id="yearlyBody"') && pageSrc.includes('연도별 수익률 비교') &&
    pageSrc.includes('연도별') && pageSrc.includes('KODEX 200 대비 %p') && pageSrc.includes('function renderYearly') &&
    pageSrc.includes('jl-yr-winner') && pageSrc.includes('data-label="1위"') && pageSrc.includes('YEARLY_FULL_LABELS') &&
    pageSrc.includes('fmtDiff') && pageSrc.includes('td.win') &&
    pageSrc.includes('id="logToggle"') && pageSrc.includes('Y축 로그 스케일') && pageSrc.includes('useLog') &&
    pageSrc.includes('Math.log(v)') && pageSrc.includes('applyLogDefault') &&
    pageSrc.includes('id="listingNote"') && pageSrc.includes('생존편향') && pageSrc.includes('listingNote') &&
    pageSrc.includes('.jl-yearly-table') && pageSrc.includes('@media (max-width:760px)') &&
    pageSrc.includes('grid-template-columns:repeat(4,minmax(0,1fr))') &&
    pageSrc.includes('.jl-yearly-table td::before{content:attr(data-label)') &&
    pageSrc.includes('curveSampling'));
  check('server.js — 기간 토글 JELLY_PERIOD_DEFS · JELLY_FETCH_BARS 720 · period 쿼리(기본 recent1y) · 한 번 받은 캐시에서 3구간 계산 · health jellyPeriods',
    srvSrc.includes('JELLY_FETCH_BARS = 720') && srvSrc.includes("key: 'recent1y'") && srvSrc.includes("key: 'prev1y'") && srvSrc.includes("key: '2y'") &&
    srvSrc.includes('JELLY_PERIOD_DEFS') && srvSrc.includes('buildJellyPeriodPayload') &&
    srvSrc.includes('req.query.period') && srvSrc.includes('jellyPeriods: true') &&
    srvSrc.includes('periodOffset') && srvSrc.includes('availablePeriods') && srvSrc.includes('nextDayNote'));
  check('server.js — 전체 10년: jelly10yCache 6시간 전용 캐시 · JELLY_FETCH_BARS_10Y 2700 · 10y 기간 정의(2500거래일) · /api/jelly-plan?period=10y 분기 · health jelly10y · 연도별 수익률(yearly)·다운샘플링·고지문',
    srvSrc.includes('JELLY_10Y_CACHE_MS = 6 * 60 * 60 * 1000') && srvSrc.includes('JELLY_FETCH_BARS_10Y = 2700') &&
    srvSrc.includes('JELLY_10Y_DAYS = 2500') && srvSrc.includes("'10y': { key: '10y', label: '전체 10년'") &&
    srvSrc.includes('jelly10yCache') && srvSrc.includes('let jelly10yCache = null') &&
    srvSrc.includes("if (period === '10y') {") && srvSrc.includes('handleJellyPlan10y') &&
    srvSrc.includes('buildJelly10yPlan') && srvSrc.includes('getJellyLongChart') &&
    srvSrc.includes('jelly10y: true') && srvSrc.includes('computeYearlyReturns') &&
    srvSrc.includes('curveSampling') && srvSrc.includes('JELLY_10Y_LISTING_NOTE') &&
    srvSrc.includes('생존편향') && srvSrc.includes("req.query.period") &&
    rootSrc.includes('function computeYearlyReturns') && JS.computeYearlyReturns &&
    srvSrc.includes('JELLY_ALL_PERIOD_KEYS'));
  check('server.js — v2 전략 계산·응답(strategies: v1/trendSwing/indexSwitch) · health jellyV2 · BUILD v2',
    srvSrc.includes('JellyStrategy.backtestTrendSwing') && srvSrc.includes('JellyStrategy.backtestIndexSwitch') &&
    srvSrc.includes('JellyStrategy.buildNextDayTrendSwingPlan') && srvSrc.includes('JellyStrategy.buildNextDayIndexSwitchPlan') &&
    srvSrc.includes('strategies,') && srvSrc.includes('jellyStrategyPayload(\'v1\'') &&
    srvSrc.includes('jellyV2: true') && /const BUILD = '[^']*v2[^']*'/.test(srvSrc));

  check('jelly.html — v1 스윙 기각 표시(비교표 맨 아래·기각 배지) · 10년 기본 강조 글로벌 듀얼 모멘텀 · 검증 요약 카드 · KODEX 200 단순 보유(수수료 미반영)',
    pageSrc.includes('v1 스윙 (기각)') && pageSrc.includes('jl-reject-badge') && pageSrc.includes('jl-cmp-rejected') &&
    pageSrc.includes("state.active = hasNew ? 'dualMomentum' : 'trendSwing'") &&
    pageSrc.includes('id="verificationSummary"') && pageSrc.includes('기본·강조 — 글로벌 듀얼 모멘텀(최신)') &&
    pageSrc.includes('v1 스윙 — 기각') && pageSrc.includes('KODEX 200 단순 보유 (수수료 미반영)') &&
    pageSrc.includes('기각된 v1 스윙 규칙') && pageSrc.includes('rejected: true') &&
    pageSrc.includes('10년 화면 기본 강조'));
  check('jelly.html — Math.random 미사용 · $() 참조 ID 모두 존재',
    !/Math\.random/.test(pageSrc) && (() => {
      const refs = Array.from(pageSrc.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)).map(m => m[1]);
      return Array.from(new Set(refs)).every(id => pageSrc.includes('id="' + id + '"'));
    })());

  check('terminal-shell.js 전역 탭 — 젤리(jelly.html)가 종합 다음·계산기 앞(공개) · 듀얼모멘텀 탭이 젤리 바로 뒤(전체 11탭)',
    /\{ key: 'jelly',\s*href: 'jelly\.html',\s*label: '젤리' \}/.test(shellJs) &&
    shellJs.indexOf("key: 'optimal'") < shellJs.indexOf("key: 'jelly'") && shellJs.indexOf("key: 'jelly'") < shellJs.indexOf("key: 'calculator'") &&
    /\{ key: 'dual-momentum',\s*href: 'dual-momentum\.html',\s*label: '듀얼모멘텀' \}/.test(shellJs) &&
    shellJs.indexOf("key: 'jelly'") < shellJs.indexOf("key: 'dual-momentum'") && shellJs.indexOf("key: 'dual-momentum'") < shellJs.indexOf("key: 'calculator'") &&
    (shellJs.match(/href: '[a-z-]+\.html'/g) || []).length === 11 && !/key: 'jelly'[^}]*owner/.test(shellJs));

  const jellySection = srvSrc.slice(srvSrc.indexOf('젤리 100만 원 전략 (/api/jelly-plan)'), srvSrc.indexOf('배포 확인용 표식'));
  check('server.js — GET /jelly.html · GET /api/jelly-plan · 20분 캐시 · 동시성 4 · KODEX 200(069500) · watchlist 합침',
    srvSrc.includes("app.get('/jelly.html'") && srvSrc.includes("app.get('/api/jelly-plan'") &&
    srvSrc.includes('JELLY_CACHE_MS = 20 * 60 * 1000') && srvSrc.includes('JELLY_CONCURRENCY = 4') &&
    srvSrc.includes("code: '069500'") && srvSrc.includes('getWatchlistSource()') && srvSrc.includes('mapLimit(fetchList, JELLY_CONCURRENCY') &&
    srvSrc.includes('backtestJellyPortfolio') && srvSrc.includes('buildNextDayPlan') && jellySection.includes('JELLY_UNIVERSE'));
  check('server.js — /api/health 기능 표식(jellyTab·jellyPlan) · BUILD 갱신 · 대표 종목 12~15개 이상(20만 원 이하 15개)',
    srvSrc.includes('jellyTab: true') && srvSrc.includes('jellyPlan: true') && /const BUILD = '[^']*젤리[^']*'/.test(srvSrc) &&
    (jellySection.match(/\{ code: '\d{6}', name: '[^']+' \}/g) || []).length >= 15);

  /* ══════════════ 2. 수수료·세금 계산 ══════════════ */
  console.log('\n[2] 수수료·세금 계산 단위 테스트');
  const b1 = JS.calcBuy(10000, 10);
  check('calcBuy(10,000 × 10주) — 체결 100,000원 + 매수 수수료 15원(0.015%) = 100,015원',
    b1.gross === 100000 && Math.abs(b1.fee - 15) < 1e-9 && Math.abs(b1.total - 100015) < 1e-9, b1);
  const s1 = JS.calcSell(10000, 10);
  check('calcSell(10,000 × 10주) — 매도 수수료 15원 + 증권거래세 150원(0.15%) → 정산 99,835원',
    s1.gross === 100000 && Math.abs(s1.fee - 15) < 1e-9 && Math.abs(s1.tax - 150) < 1e-9 && Math.abs(s1.proceeds - 99835) < 1e-9, s1);
  check('왕복 비용 = 15 + 15 + 150 = 180원 (체결금 100,000원의 0.18%)',
    Math.abs((b1.fee + s1.fee + s1.tax) - 180) < 1e-9 && Math.abs((b1.fee + s1.fee + s1.tax) / 100000 * 100 - 0.18) < 1e-9 && JS.roundTripCostPct() === 0.18);

  /* ══════════════ 3. 진입 조건·필터·손절가 단위 테스트 ══════════════ */
  console.log('\n[3] 진입 조건 · 20만 원 초과 필터 · 손절/익절 가격 계산');
  const candBars = buildCandidateBars();
  const candStock = { code: '000950', name: '전방', bars: candBars, ind: JS.computeIndicators(candBars) };
  const lastIdx = candBars.length - 1;
  const evCand = JS.evaluateEntry(candStock, lastIdx);
  check('타이밍(RSI 14 ≤ 42) + 추세(종가 > SMA120) 모두 충족 → pass true · 사유 배지 "RSI … ≤ 42"',
    evCand.pass === true && evCand.reasons.some(r => /^RSI .+≤ 42$/.test(r)) && evCand.trend.ok === true && evCand.reasons.length >= 1, evCand);

  const hiStock = { code: '000660', name: 'SK하이닉스', bars: buildSmoothBars({ start: 1200000, rate: 1.0002 }), ind: null };
  hiStock.ind = JS.computeIndicators(hiStock.bars);
  const evHi = JS.evaluateEntry(hiStock, hiStock.bars.length - 1);
  check('20만 원 초과 필터 — 1,224,000원 종목은 excluded:true · 사유에 "200,000원 필터" 표시',
    evHi.pass === false && evHi.excluded === true && evHi.reasonCode === 'highPrice' && /200,000원 필터/.test(evHi.reason), evHi);
  const cheapStock = { code: '033780', name: 'KT&G', bars: buildSmoothBars({ start: 20000, rate: 1.0009 }), ind: null };
  cheapStock.ind = JS.computeIndicators(cheapStock.bars);
  const evCheap = JS.evaluateEntry(cheapStock, cheapStock.bars.length - 1);
  check('20만 원 이하 종목은 고가주 필터에 걸리지 않음(excluded 없음)', !evCheap.excluded && evCheap.price <= 200000, evCheap);

  const downBars = tradingDates(170).map((date, i) => { const c = r2(30000 * Math.pow(0.9985, i)); return { date, open: r2(c * 1.001), high: r2(c * 1.004), low: r2(c * 0.996), close: c, volume: 1000000 }; });
  const downStock = { code: '999999', name: '하락종목', bars: downBars, ind: JS.computeIndicators(downBars) };
  const evDown = JS.evaluateEntry(downStock, downBars.length - 1);
  check('하락 추세(종가 ≤ SMA120 · SMA60 ≤ SMA120)는 RSI가 낮아도 진입 불가 → pass false',
    evDown.trend.ok === false && evDown.pass === false, { trend: evDown.trend, timing: evDown.reasons });

  const plan4 = JS.buildPricePlan(10000, 400);   // ATR 4% → 1.8×ATR 7.2% > 4% → 칼손절 4% 상한
  const planTight = JS.buildPricePlan(10000, 50); // ATR 0.5% → 1.8×ATR 0.9% < 4% → 더 타이트한 ATR 손절
  check('손절가 — ATR이 크면 -4%(9,600원) / ATR이 작으면 -1.8×ATR(9,910원) 중 먼저 닿는 쪽 · 1차 +6%(10,600) · 2차 +14%(11,400)',
    plan4.stopPct === 4 && plan4.stopPrice === 9600 && plan4.tp1Price === 10600 && plan4.tp2Price === 11400 &&
    Math.abs(planTight.stopPct - 0.9) < 1e-9 && Math.abs(planTight.stopPrice - 9910) < 1e-9, { plan4, planTight });
  check('ATR(14) Wilder 계산 — 상수 변동폭(고−저 200)이면 ATR 200',
    (() => { const bs = tradingDates(30).map((date, i) => ({ date, open: 10000, high: 10100, low: 9900, close: 10000, volume: 1 })); const a = JS.atrWilder(bs, 14); return Math.abs(a[13] - 200) < 1e-9 && Math.abs(a[29] - 200) < 1e-9; })());

  /* ══════════════ 4. 청산 규칙(손절·1차/2차 익절·본절·시간손절·ST하락) ══════════════ */
  console.log('\n[4] 청산 규칙 — 손절 · 1차 익절(+6%, 절반·본절 이동) · 2차 익절(+14%) · 시간 손절 · SuperTrend 하락 전환');

  // 4-1) 손절 + 다음 날 시가 체결
  {
    const bars = buildDipStopBars({ volFrom: 150 - 16 });
    const bt = JS.backtestJellyPortfolio({ X: { code: 'X', name: 'X', bars } }, { backtestDays: 60 });
    const tr = bt.closedTrades.find(t => t.finalReason === '손절');
    const sigIdx = 150;
    const entryIdx = sigIdx + 1;
    check('다음 날 시가 체결 — 150봉 종가 급락 신호 → 151봉 시가(전일 종가×1.002 갭)에 진입(당일 종가 체결 아님)',
      tr && tr.entryDate === bars[entryIdx].date && Math.abs(tr.entryPrice - bars[entryIdx].open) < 0.01 &&
      Math.abs(bars[entryIdx].open - bars[entryIdx].close) > 1 && tr.signals.some(r => /RSI/.test(r)), tr && { entry: tr.entryPrice, open: bars[entryIdx].open, close: bars[entryIdx].close, sigClose: bars[sigIdx].close });
    check('칼손절 -4% — 저가가 손절가(진입가×0.96)를 뚫으면 정확히 그 가격에 청산(수수료·세금 반영 수익률 약 -4.17%)',
      tr && Math.abs(tr.exitPrice - r2(tr.entryPrice * 0.96)) < 0.01 && Math.abs(tr.pnlPct - (-4.17)) < 0.03 && tr.exitDate === bars[entryIdx + 1].date && tr.legs[0].reason === '손절',
      tr && { exitPrice: tr.exitPrice, expect: r2(tr.entryPrice * 0.96), pnlPct: tr.pnlPct });
  }

  // 공통 진입 픽스처 헬퍼: 150봉 급락 신호 → 151봉 시가 P 매수 후 경로 제어
  const S = 150;
  function entryPathBars(specMap, vol) {
    const N = 175, ds = tradingDates(N);
    const base = ds.map((_, i) => 20000 * Math.pow(1.0009, i));
    const P = r2(base[S - 1] * 0.94);
    const custom = Object.assign({}, specMap);
    custom[S] = { close: P, open: base[S - 1], high: base[S - 1], low: P };
    return ds.map((date, i) => {
      const spec = custom[i] || {};
      const c = spec.close != null ? spec.close : base[i];
      const prev = i > 0 ? (custom[i - 1] && custom[i - 1].close != null ? custom[i - 1].close : base[i - 1]) : c;
      const o = spec.open != null ? spec.open : prev;
      const v = vol || 0.004;
      const hi = spec.high != null ? spec.high : Math.max(o, c) * (1 + v);
      const lo = spec.low != null ? spec.low : Math.min(o, c) * (1 - v);
      return { date, open: r2(o), high: r2(hi), low: r2(lo), close: r2(c), volume: 1000000 };
    });
  }
  const P0 = r2(20000 * Math.pow(1.0009, S - 1) * 0.94);

  // 4-2) 1차 익절 +6% → 절반 매도 · 손절가 본절(0%) 이동 → 본절 청산
  {
    const spec = {};
    spec[S + 1] = { open: P0, high: P0 * 1.01, low: P0 * 0.99, close: P0 };
    spec[S + 2] = { open: P0, high: P0 * 1.07, low: P0 * 0.995, close: P0 * 1.05 };
    spec[S + 3] = { open: P0 * 1.04, high: P0 * 1.05, low: P0 * 0.995, close: P0 };
    for (let k = S + 4; k < 175; k++) spec[k] = { close: P0, open: P0, high: P0 * 1.01, low: P0 * 0.99 };
    const bars = entryPathBars(spec, 0.004);
    const bt = JS.backtestJellyPortfolio({ X: { code: 'X', name: 'X', bars } }, { backtestDays: 30 });
    const tr = bt.closedTrades.find(t => t.finalReason === '본절');
    const leg1 = tr && tr.legs.find(l => l.reason === '1차익절');
    const leg2 = tr && tr.legs.find(l => l.reason === '본절');
    check('1차 익절 +6% — 고가가 진입가×1.06에 닿으면 보유 수량 절반(floor(qty/2))을 정확히 +6% 가격에 매도',
      tr && leg1 && Math.abs(leg1.exitPrice - r2(tr.entryPrice * 1.06)) < 0.01 && leg1.qty === Math.floor(tr.qty / 2) && leg1.partial === true && leg2 && leg2.qty === tr.qty - leg1.qty,
      tr && { entry: tr.entryPrice, qty: tr.qty, legs: tr.legs.map(l => l.reason + ' ' + l.qty + '@' + l.exitPrice) });
    check('1차 익절 후 손절가 본절(0%) 이동 — 이후 되돌림은 진입가에서 청산(본절 사유, 수익률 약 -0.18%)',
      leg2 && Math.abs(leg2.exitPrice - tr.entryPrice) < 0.01 && Math.abs(leg2.pnlPct - (-0.18)) < 0.05 && tr.pnlPct > 0,
      tr && { leg2: leg2 && { exit: leg2.exitPrice, pnlPct: leg2.pnlPct }, totalPnlPct: tr.pnlPct });
  }

  // 4-3) 2차 익절 +14%
  {
    const spec = {};
    spec[S + 1] = { open: P0, high: P0 * 1.01, low: P0 * 0.99, close: P0 };
    spec[S + 2] = { open: P0, high: P0 * 1.15, low: P0 * 0.999, close: P0 * 1.13 };
    for (let k = S + 3; k < 175; k++) spec[k] = { close: P0 * 1.13, open: P0 * 1.13, high: P0 * 1.14, low: P0 * 1.12 };
    const bars = entryPathBars(spec, 0.004);
    const bt = JS.backtestJellyPortfolio({ X: { code: 'X', name: 'X', bars } }, { backtestDays: 30 });
    const tr = bt.closedTrades.find(t => t.finalReason === '2차익절');
    const leg1 = tr && tr.legs.find(l => l.reason === '1차익절');
    const leg2 = tr && tr.legs.find(l => l.reason === '2차익절');
    check('2차 익절 +14% — 절반은 +6%, 남은 수량 전량은 진입가×1.14에 청산(사유 2차익절)',
      tr && leg1 && leg2 && Math.abs(leg2.exitPrice - r2(tr.entryPrice * 1.14)) < 0.01 && leg2.partial === false && leg2.qty === tr.qty - leg1.qty && tr.pnlPct > 9 && tr.pnlPct < 11,
      tr && { entry: tr.entryPrice, legs: tr.legs.map(l => l.reason + ' ' + l.qty + '@' + l.exitPrice), pnlPct: tr.pnlPct });
  }

  // 4-4) 시간 손절 12거래일 종가 청산
  {
    const spec = {};
    for (let k = S + 1; k < 175; k++) spec[k] = { close: P0, open: P0, high: P0 * 1.02, low: P0 * 0.98 };
    const bars = entryPathBars(spec, 0.004);
    const bt = JS.backtestJellyPortfolio({ X: { code: 'X', name: 'X', bars } }, { backtestDays: 30 });
    const tr = bt.closedTrades.find(t => t.finalReason === '시간손절');
    check('시간 손절 — 보유 12거래일 경과 시 그날 종가(P0)에 청산 · holdingDays 12',
      tr && tr.holdingDays === 12 && tr.finalReason === '시간손절' && Math.abs(tr.exitPrice - P0) < 0.01 &&
      tr.entryDate === bars[S + 1].date && tr.exitDate === bars[S + 1 + 12].date,
      tr && { entryDate: tr.entryDate, exitDate: tr.exitDate, hold: tr.holdingDays, exitPrice: tr.exitPrice });
  }

  // 4-5) SuperTrend 하락 전환 → 다음 거래일 시가 청산
  {
    const bars = buildDipStopBars({ volFrom: 110 });
    const bt = JS.backtestJellyPortfolio({ X: { code: 'X', name: 'X', bars } }, { backtestDays: 60 });
    const tr = bt.closedTrades.find(t => t.finalReason === 'ST하락');
    const entryIdx = 151;
    check('SuperTrend 하락 전환 — 전환 봉 종가가 아니라 다음 거래일(152봉) 시가에 청산(사유 ST하락)',
      tr && tr.entryDate === bars[entryIdx].date && tr.exitDate === bars[entryIdx + 1].date &&
      Math.abs(tr.exitPrice - bars[entryIdx + 1].open) < 0.01 && tr.legs[0].reason === 'ST하락',
      tr && { entryDate: tr.entryDate, exitDate: tr.exitDate, exitPrice: tr.exitPrice, nextOpen: bars[entryIdx + 1].open });
  }

  /* ══════════════ 5. 계좌 방어 룰 — 최대 3종목 · 유보 현금 10% · 서킷브레이커 쿨다운 ══════════════ */
  console.log('\n[5] 계좌 방어 룰 — 최대 3종목 · 동일 종목 중복 금지 · 유보 현금 10% · 서킷브레이커 3거래일 쿨다운');
  {
    const bars = buildBreakerBars();
    const series = {};
    for (const code of ['A', 'B', 'C', 'D', 'E', 'F']) series[code] = { code, name: '종목' + code, bars };
    const bt = JS.backtestJellyPortfolio(series, { backtestDays: 45 });
    check('최대 3종목 — 후보 6종목이 같은 날 신호를 내도 동시 보유는 3종목을 넘지 않고, D·E·F는 진입하지 않음',
      bt.equityCurve.every(p => p.positions <= 3) && Math.max(...bt.equityCurve.map(p => p.positions)) === 3 &&
      !bt.closedTrades.some(t => ['D', 'E', 'F'].includes(t.code)) && bt.trades >= 30,
      { maxPos: Math.max(...bt.equityCurve.map(p => p.positions)), trades: bt.trades, codes: Array.from(new Set(bt.closedTrades.map(t => t.code))) });
    check('동일 종목 중복 보유 금지 — 같은 종목의 보유 구간(진입~청산)이 겹치지 않음',
      ['A', 'B', 'C'].every(code => {
        const list = bt.closedTrades.filter(t => t.code === code).sort((a, b) => a.entryDate.localeCompare(b.entryDate));
        for (let i = 1; i < list.length; i++) if (list[i].entryDate <= list[i - 1].exitDate) return false;
        return true;
      }));
    check('예비 현금 10%(100,000원) 항상 유보 — 전 기간 현금 ≥ 100,000원 · 투입 원금 ≤ 엔진 A 60%(600,000원)',
      bt.equityCurve.every(p => p.cash >= 100000 - 0.01) && Math.max(...bt.equityCurve.map(p => p.invested)) <= 600000 + 0.01 &&
      bt.equityCurve.every(p => Math.abs(p.equity - (p.cash + p.invested)) < 0.05),
      { minCash: Math.min(...bt.equityCurve.map(p => p.cash)), maxInvested: Math.max(...bt.equityCurve.map(p => p.invested)) });
    const brk = bt.breakers[0];
    check('서킷브레이커 — 월 누적 손실 -6% 도달 시 발동 기록(월·발동일·손실률·3거래일 쿨다운 구간)',
      bt.breakers.length >= 1 && brk.month === '2026-11' && brk.triggerDate === '2026-11-06' && brk.lossPct <= -6 && brk.cooldownDays === 3 &&
      brk.cooldownFrom === '2026-11-09' && brk.cooldownTo === '2026-11-11',
      bt.breakers);
    const curveByDate = new Map(bt.equityCurve.map(p => [p.date, p]));
    check('서킷브레이커 쿨다운 — 다음 3거래일(11/09~11/11) 동안 신규 매수 없음(보유 0) · 3거래일 뒤(11/12 시가) 매수 재개',
      ['2026-11-09', '2026-11-10', '2026-11-11'].every(d => curveByDate.get(d) && curveByDate.get(d).positions === 0) &&
      !bt.closedTrades.some(t => t.entryDate >= '2026-11-09' && t.entryDate <= '2026-11-11') &&
      bt.closedTrades.some(t => t.entryDate === '2026-11-12') && curveByDate.get('2026-11-12').positions > 0,
      { during: ['2026-11-09', '2026-11-10', '2026-11-11'].map(d => curveByDate.get(d) && curveByDate.get(d).positions), resumed: bt.closedTrades.filter(t => t.entryDate === '2026-11-12').length });
    check('월이 바뀌면 서킷브레이커 한 번 발동한 달 표시가 초기화됨(11월 1회 발동 후 12월 재발동 가능)',
      bt.breakers.filter(b => b.month === '2026-11').length === 1 && new Set(bt.breakers.map(b => b.month)).size === bt.breakers.length);
  }

  /* ══════════════ 6. 미래 참조 금지(look-ahead bias) ══════════════ */
  console.log('\n[6] 미래 참조 금지 — 미래 봉을 바꿔도 과거 자산 곡선·거래가 그대로여야 한다');
  {
    const orig = {
      A: { code: 'A', name: 'A', bars: buildBreakerBars() },
      B: { code: 'B', name: 'B', bars: buildBreakerBars() },
      C: { code: 'C', name: 'C', bars: buildBreakerBars() },
    };
    const K = '2026-11-10';
    const mod = JSON.parse(JSON.stringify(orig));
    for (const code of Object.keys(mod)) for (const b of mod[code].bars) if (b.date > K) { b.open *= 3; b.high *= 3; b.low *= 3; b.close *= 3; }
    const a = JS.backtestJellyPortfolio(orig, { backtestDays: 45 });
    const b = JS.backtestJellyPortfolio(mod, { backtestDays: 45 });
    const ca = a.equityCurve.filter(p => p.date <= K), cb = b.equityCurve.filter(p => p.date <= K);
    check('미래 봉(기준일 이후)을 3배로 바꿔도 기준일까지의 자산 곡선·현금·보유 수가 완전히 동일',
      ca.length > 5 && ca.length === cb.length && ca.every((p, i) => JSON.stringify(p) === JSON.stringify(cb[i])), { n: ca.length });
    check('미래 봉을 바꿔도 기준일까지 청산된 거래(진입일·진입가·청산가·사유)가 완전히 동일',
      JSON.stringify(a.closedTrades.filter(t => t.exitDate <= K)) === JSON.stringify(b.closedTrades.filter(t => t.exitDate <= K)) &&
      a.closedTrades.filter(t => t.exitDate <= K).length > 0, { n: a.closedTrades.filter(t => t.exitDate <= K).length });
  }

  /* ══════════════ 7. 백테스트 통계 정합성 ══════════════ */
  console.log('\n[7] 백테스트 통계 정합성 — 자산 곡선·MDD·승률·손익비·벤치마크');
  {
    const barsA = buildBreakerBars();
    const bench = buildSmoothBars({ start: 25000, rate: 1.0006 });
    const series = {
      A: { code: 'A', name: 'A', bars: barsA },
      B: { code: 'B', name: 'B', bars: barsA },
      C: { code: 'C', name: 'C', bars: barsA },
      '069500': { code: '069500', name: 'KODEX 200', bars: bench },
    };
    const bt = JS.backtestJellyPortfolio(series, { benchmarkCode: '069500', backtestDays: 45 });
    check('자산 곡선 — tradingDays만큼의 {date, equity, cash, invested, drawdownPct, benchmark} 시계열 · 첫날 초기 자금 1,000,000원',
      bt.equityCurve.length === bt.tradingDays && bt.equityCurve[0].equity === 1000000 && bt.equityCurve[0].cash === 1000000 &&
      bt.equityCurve.every(p => typeof p.equity === 'number' && typeof p.benchmark === 'number' && p.drawdownPct <= 0));
    const peak = bt.equityCurve.reduce((m, p) => Math.max(m, p.equity), 0);
    const expectMdd = Math.min(...bt.equityCurve.map(p => { let pk = 0; for (const q of bt.equityCurve) { if (q.date > p.date) break; if (q.equity > pk) pk = q.equity; } return r2((p.equity / pk - 1) * 100); }));
    check('총수익률 = 최종 평가액 ÷ 1,000,000 − 1 · MDD는 고점 대비 최대 낙폭(음수)과 일치',
      Math.abs(bt.totalReturnPct - r2((bt.finalEquity / 1000000 - 1) * 100)) < 1e-9 && Math.abs(bt.mddPct - expectMdd) < 0.02 && bt.mddPct <= 0 && peak >= bt.finalEquity,
      { ret: bt.totalReturnPct, mdd: bt.mddPct, calc: expectMdd });
    const wins = bt.closedTrades.filter(t => t.pnl > 0), losses = bt.closedTrades.filter(t => t.pnl < 0);
    const pfExpect = losses.length ? r2(wins.reduce((s, t) => s + t.pnl, 0) / Math.abs(losses.reduce((s, t) => s + t.pnl, 0))) : null;
    check('거래 횟수·승률·손익비 — 청산 완료 포지션 기준으로 정확히 계산',
      bt.trades === bt.closedTrades.length && bt.wins === wins.length && bt.losses === losses.length &&
      Math.abs(bt.winRatePct - r2(wins.length / bt.trades * 100)) < 1e-9 && (pfExpect === null ? bt.profitFactor === null : Math.abs(bt.profitFactor - pfExpect) < 0.01));
    check('매매 일지 — 최근 30건 이하, 최신순, 각 항목에 날짜·종목·진입가·청산가·수익률·청산 사유·보유일',
      bt.tradeLog.length > 0 && bt.tradeLog.length <= 30 &&
      bt.tradeLog.every((t, i) => t.date && t.code && typeof t.entryPrice === 'number' && typeof t.exitPrice === 'number' && typeof t.pnlPct === 'number' && typeof t.reason === 'string' && typeof t.holdingDays === 'number' && (i === 0 || bt.tradeLog[i - 1].date >= t.date)) &&
      bt.tradeLog.some(t => t.reason === '손절') && bt.tradeLog.every(t => ['손절', '본절', '1차익절', '2차익절', '시간손절', 'ST하락'].includes(t.reason)));
    const b0 = bench[bench.length - 45].close, bN = bench[bench.length - 1].close;
    const expBench = r2((bN / b0 - 1) * 100);
    check('벤치마크(KODEX 200) — 같은 기간(백테스트 창 45거래일) 단순 보유 수익률 = 마지막 종가 ÷ 첫 종가 − 1 · 곡선 포함',
      bt.benchmark.code === '069500' && bt.benchmark.source === 'kodex200' && Math.abs(bt.benchmark.totalReturnPct - expBench) < 0.05 &&
      bt.benchmark.curve.length === bt.equityCurve.length && Math.abs(bt.benchmarkDiffPct - r2(bt.totalReturnPct - bt.benchmark.totalReturnPct)) < 0.01,
      { bench: bt.benchmark.totalReturnPct, expect: expBench });
    const noBench = JS.backtestJellyPortfolio({ A: series.A }, { backtestDays: 45 });
    check('벤치마크 일봉이 없으면 유니버스 동일가중 단순 보유로 대체(source:equalWeight)',
      noBench.benchmark.source === 'equalWeight' && typeof noBench.benchmark.totalReturnPct === 'number' && noBench.benchmark.curve.length === noBench.equityCurve.length);
    check('청산 손익 합 + 미실현 손익 − 미체결 매수 수수료 = 최종 평가액 − 초기 자금 (현금·평가 일치)',
      (() => {
        const sumPnl = noBench.closedTrades.reduce((s, t) => s + t.pnl, 0);
        const openUnreal = noBench.openPositions.reduce((s, p) => s + p.unrealizedPnl, 0);
        const openFee = noBench.openPositions.reduce((s, p) => s + p.entryPrice * p.qty * JS.FEES.buyPct / 100, 0);
        return Math.abs((1000000 + sumPnl + openUnreal - openFee) - noBench.finalEquity) < 0.1;
      })());
  }

  /* ══════════════ 8. 다음 거래일 장전 후보 계획 (buildNextDayPlan) ══════════════ */
  console.log('\n[8] 다음 거래일 장전 후보 계획 — 후보 주문표 · 제외 고가주 · 방어 룰 상태');
  {
    const series = {
      '000950': { code: '000950', name: '전방', bars: buildCandidateBars() },
      '000660': { code: '000660', name: 'SK하이닉스', bars: buildSmoothBars({ start: 1200000, rate: 1.0002 }) },
      '005930': { code: '005930', name: '삼성전자', bars: buildSmoothBars({ start: 60000, rate: 1.0009 }) },
      '069500': { code: '069500', name: 'KODEX 200', bars: buildSmoothBars({ start: 25000, rate: 1.0006 }) },
    };
    const bt = JS.backtestJellyPortfolio(series, { benchmarkCode: '069500', backtestDays: 250 });
    const plan = JS.buildNextDayPlan(series, bt, { benchmarkCode: '069500' });
    const o = plan.orders[0];
    check('후보 1종목 — 마지막 봉 종가 기준 진입 조건 충족 종목이 주문 후보로 · asOf = 최신 봉 날짜',
      plan.orders.length === 1 && o.code === '000950' && o.name === '전방' && plan.asOf === '2026-12-18' && o.orderable === true);
    check('주문표 항목 — 종목명·코드·권장 매수가·수량·투입금액·손절가·1차 익절가(+6%)·2차 익절가(+14%)·진입 근거',
      o.qty >= 1 && Math.floor(o.qty) === o.qty && o.qty === Math.floor(200000 / (o.price * 1.00015)) &&
      Math.abs(o.amount - r2(o.price * o.qty * 1.00015)) < 0.02 && o.amount <= 200000 &&
      o.stopPrice < o.price && Math.abs(o.stopPrice - r2(o.price * (1 - o.stopPct / 100))) < o.price * 0.0002 &&
      Math.abs(o.tp1Price - r2(o.price * 1.06)) < 0.01 && Math.abs(o.tp2Price - r2(o.price * 1.14)) < 0.01 &&
      Array.isArray(o.reasons) && o.reasons.length >= 1 && /SMA/.test(o.trend),
      o);
    check('제외 종목 목록 — 1주 200,000원 초과(SK하이닉스 1,224,000원)는 제외 사유와 함께 excluded에 기록',
      plan.excluded.length === 1 && plan.excluded[0].code === '000660' && plan.excluded[0].price > 200000 && /200,000원 필터/.test(plan.excluded[0].reason), plan.excluded);
    check('자금 배분 60/30/10 — 1,000,000원 중 엔진 A 600,000 · 예비 300,000 · 유보 100,000 · 슬롯 예산 200,000원',
      plan.budget.total === 1000000 && plan.budget.engineA === 600000 && plan.budget.standby === 300000 && plan.budget.reserveCash === 100000 && plan.budget.perSlotBudget === 200000, plan.budget);
    check('현재 가상 포트폴리오 상태 — 현금·평가액·유보 현금·남은 슬롯·보유 포지션 포함',
      typeof plan.portfolio.cash === 'number' && plan.portfolio.equity === bt.finalEquity && plan.portfolio.reserveCash === 100000 &&
      plan.portfolio.maxPositions === 3 && Array.isArray(plan.portfolio.positions) && typeof plan.portfolio.freeSlots === 'number');
    check('후보 없음 상황 — 조건 충족 종목이 없으면 orders 빈 배열 + noOrderReason 문구(가짜 후보 생성 금지)',
      (() => {
        const onlySmooth = { '005930': series['005930'], '069500': series['069500'] };
        const bt2 = JS.backtestJellyPortfolio(onlySmooth, { benchmarkCode: '069500', backtestDays: 250 });
        const p2 = JS.buildNextDayPlan(onlySmooth, bt2, { benchmarkCode: '069500' });
        return p2.orders.length === 0 && typeof p2.noOrderReason === 'string' && p2.noOrderReason.length > 0 && p2.standby.length === 0;
      })());
  }

  /* ══════════════ 8b. v2 ① 저회전 추세추종 · v2 ② 지수+현금 스위칭 단위 테스트 ══════════════ */
  console.log('\n[8b] v2 전략 — 상수·비용·진입/청산 규칙·90/10 배분·ETF 거래세 0%·미래 참조 금지');
  const IND = require('./public/indicators.js');

  /**
   * v2 ① 픽스처 — 완만한 상승(종가 > SMA120, SMA60 > SMA120) + 신호일(S)에만 20일 고가 돌파.
   *  · S-13..S-1 봉은 아래꼬리 -7%로 ATR(14)를 키워 2.5×ATR ≥ 8% → 손절 = -8% 고정
   *  · S 이후 하루 +0.3% 완만 상승(고가 +0.5%라 추가 돌파 없음) → 추세 유지(고정 익절·시간 손절 없음 검증)
   */
  function buildTrendSwingBars(opts) {
    opts = opts || {};
    const N = opts.n || 175, S = opts.signalIdx || 150, start = opts.start || 20000;
    const ds = tradingDates(N);
    const bars = [];
    for (let i = 0; i < N; i++) {
      let c = start * Math.pow(1.001, i);
      if (i === S) c = start * Math.pow(1.001, S - 1) * 1.006;
      if (i > S) c = start * Math.pow(1.001, S - 1) * 1.006 * Math.pow(opts.postRate || 1.003, i - S);
      const o = i > 0 ? bars[i - 1].close : c;
      const hi = c * 1.005;
      const lo = (i >= S - 13 && i < S) ? c * 0.93 : c * 0.999;
      bars.push({ date: ds[i], open: r2(o), high: r2(hi), low: r2(lo), close: r2(c), volume: 1000000 });
    }
    return bars;
  }

  /** 종가를 idx 시점 SMA60의 factor배로 지정(아래꼬리는 유지) — 추세 이탈/휩소 픽스처용 */
  function setCloseVsSma60(bars, idx, factor) {
    const ma = IND.sma(bars.map(x => x.close), 60)[idx];
    const c = r2(ma * factor);
    bars[idx] = Object.assign({}, bars[idx], {
      high: r2(Math.max(bars[idx].open, c) * 1.003),
      low: r2(Math.min(bars[idx].open, c) * 0.997),
      close: c,
    });
  }

  /** v2 ② 픽스처 — KODEX 200 일봉(완만한 상승 1.001/일, 시가 = 전일 종가) */
  function buildIndexSwitchBars(opts) {
    opts = opts || {};
    const N = opts.n || 175, ds = tradingDates(N), bars = [];
    for (let i = 0; i < N; i++) {
      const c = r2((opts.start || 25000) * Math.pow(1.001, i));
      const o = i > 0 ? bars[i - 1].close : c;
      bars.push({ date: ds[i], open: r2(o), high: r2(Math.max(o, c) * 1.003), low: r2(Math.min(o, c) * 0.997), close: c, volume: 1000000 });
    }
    return bars;
  }

  check('v2 ① 상수 — 20만 원 필터 · 3종목 · 투입 90%(900,000 · 슬롯 300,000) · 예비 10%(100,000) · 손절 -8%/2.5×ATR · SMA60 2일 이탈',
    JS.V2_RULES.trendSwing.maxUnitPrice === 200000 && JS.V2_RULES.trendSwing.maxPositions === 3 &&
    JS.V2_RULES.trendSwing.investPct === 90 && JS.V2_RULES.trendSwing.slotBudget === 300000 &&
    JS.V2_RULES.trendSwing.reservePct === 10 && JS.V2_RULES.trendSwing.reserveCash === 100000 &&
    JS.V2_RULES.trendSwing.stopLossPct === 8 && JS.V2_RULES.trendSwing.atrMult === 2.5 && JS.V2_RULES.trendSwing.trendExitDays === 2 &&
    JS.V2_RULES.trendSwing.breakoutLookback === 20 && JS.V2_RULES.trendSwing.smaShort === 60 && JS.V2_RULES.trendSwing.smaLong === 120 &&
    JS.V2_RULES.trendSwing.buyPct === 0.015 && JS.V2_RULES.trendSwing.sellPct === 0.015 && JS.V2_RULES.trendSwing.taxPct === 0.15);
  check('v2 ② 상수 — KODEX 200(069500) 단일 · SMA60 · 90%/10% · 2일 연속 이탈 · ETF 증권거래세 0%',
    JS.V2_RULES.indexSwitch.code === '069500' && JS.V2_RULES.indexSwitch.smaPeriod === 60 &&
    JS.V2_RULES.indexSwitch.investPct === 90 && JS.V2_RULES.indexSwitch.reserveCash === 100000 &&
    JS.V2_RULES.indexSwitch.exitBelowDays === 2 && JS.V2_RULES.indexSwitch.buyPct === 0.015 && JS.V2_RULES.indexSwitch.sellPct === 0.015 &&
    JS.V2_RULES.indexSwitch.taxPct === 0 && JS.V2_FEES.etf.taxPct === 0 && JS.V2_FEES.stock.taxPct === 0.15);
  check('v2 규칙 문구(ruleText) — 세 전략 모두 존재 · 지수 스위칭 문구에 증권거래세 0%·가짜 이자 없음 명시',
    JS.RULE_TEXT && Array.isArray(JS.RULE_TEXT.v1) && JS.RULE_TEXT.v1.length === 5 &&
    JS.RULE_TEXT.trendSwing.length >= 4 && JS.RULE_TEXT.trendSwing.some(s => /-8%/.test(s) && /SMA60/.test(s)) &&
    JS.RULE_TEXT.indexSwitch.some(s => /0%/.test(s)) && JS.RULE_TEXT.indexSwitch.some(s => /가짜 이자/.test(s)));

  /* ── v2 ① 진입 조건 · 손절 비율 ── */
  const twBars = buildTrendSwingBars();
  const twInd = JS.computeIndicators(twBars);
  const evTwS = JS.evaluateTrendSwingEntry({ code: 'A', name: 'A', bars: twBars, ind: twInd }, 150);
  check('v2 ① 진입 — 종가 > SMA120 & SMA60 > SMA120 & 직전 20거래일 최고가 돌파 → pass true · 사유 "20일 고가 돌파"',
    evTwS.pass === true && evTwS.trendOk === true && evTwS.breakout === true && evTwS.signals.includes('20일 고가 돌파') &&
    evTwS.sma60 > evTwS.sma120 && evTwS.price > evTwS.sma120 && evTwS.price > twInd.sma120[150], evTwS);
  check('v2 ① priorHigh — 오늘 봉을 제외한 직전 20거래일 고가(130..149봉 최고가)',
    JS.priorHigh(twBars, 150, 20) === Math.max(...twBars.slice(130, 150).map(b => b.high)) &&
    evTwS.priorHigh === JS.priorHigh(twBars, 150, 20) && evTwS.price > evTwS.priorHigh &&
    JS.priorHigh(twBars, 5, 20) === null);
  check('v2 ① 손절 비율 — ATR 크면 -8% 상한 · ATR 작으면 -2.5×ATR(14)% 중 먼저 닿는 쪽',
    JS.trendStopPct(10000, 400) === 8 && Math.abs(JS.trendStopPct(10000, 50) - 1.25) < 1e-9 &&
    Math.abs(JS.trendStopPct(23351, 1061.0957) - 8) < 1e-9 && Math.abs(evTwS.atr14 / evTwS.price * 100 * 2.5 - 11.36) < 0.1);
  {
    const hiStock = { code: '000660', name: 'SK하이닉스', bars: buildSmoothBars({ start: 1200000, rate: 1.0002 }) };
    hiStock.ind = JS.computeIndicators(hiStock.bars);
    const evHi2 = JS.evaluateTrendSwingEntry(hiStock, hiStock.bars.length - 1);
    const downBars2 = tradingDates(170).map((date, i) => { const c = r2(30000 * Math.pow(0.998, i)); return { date, open: r2(c * 1.001), high: r2(c * 1.004), low: r2(c * 0.996), close: c, volume: 1 }; });
    const downStock2 = { code: '999999', name: '하락', bars: downBars2, ind: JS.computeIndicators(downBars2) };
    const evDown2 = JS.evaluateTrendSwingEntry(downStock2, downBars2.length - 1);
    const smoothBars2 = buildSmoothBars();
    const evNoBreak = JS.evaluateTrendSwingEntry({ code: 'B', name: 'B', bars: smoothBars2, ind: JS.computeIndicators(smoothBars2) }, 174);
    check('v2 ① 필터 — 1주 200,000원 초과 excluded · 하락 추세(종가 ≤ SMA120) 차단 · 돌파 없는 완만 상승은 pass false',
      evHi2.excluded === true && evHi2.reasonCode === 'highPrice' && /200,000원 필터/.test(evHi2.reason) &&
      evDown2.pass === false && evDown2.trendOk === false && evNoBreak.pass === false && evNoBreak.signals.length === 0,
      { hi: evHi2.reason, down: evDown2.trend, noBreak: evNoBreak.signals });
  }

  /* ── v2 ① 백테스트 — 다음 날 시가 체결 · -8% 손절 · 갭 · 추세 이탈 2일 · 휩소 방지 · 고정익절/시간손절 없음 ── */
  {
    const entryPx = r2(twBars[151].open);
    const btHold = JS.backtestTrendSwing({ A: { code: 'A', name: 'A', bars: twBars } }, { backtestDays: 25 });
    const op = btHold.openPositions[0];
    check('v2 ① 다음 날 시가 체결 — 150봉 돌파 신호 → 151봉 시가 진입 · 슬롯 약 300,000원 이하 정수 주수',
      op && op.entryDate === twBars[151].date && Math.abs(op.entryPrice - entryPx) < 0.01 &&
      op.qty === Math.floor(300000 / (entryPx * 1.00015)) && op.costBasis <= 300000 && op.costBasis > 280000 && op.stopPct === 8 &&
      Math.abs(op.stopPrice - r2(entryPx * 0.92)) < 0.01,
      op && { entryDate: op.entryDate, entryPrice: op.entryPrice, qty: op.qty, costBasis: op.costBasis, stopPrice: op.stopPrice });
    check('v2 ① 고정 익절·시간 손절 없음 — +7% 상승·23거래일 보유에도 미청산(closedTrades 0 · openPositions 유지)',
      btHold.closedTrades.length === 0 && btHold.openPositions.length === 1 && op.holdingDays === 23 && op.unrealizedPnlPct > 6 &&
      btHold.equityCurve.every(p => p.positions <= 3), { pnl: op.unrealizedPnlPct, hd: op.holdingDays, closed: btHold.closedTrades.length });

    const stopBars = JSON.parse(JSON.stringify(twBars));
    stopBars[152] = { date: stopBars[152].date, open: r2(entryPx * 0.99), high: r2(entryPx), low: r2(entryPx * 0.90), close: r2(entryPx * 0.91), volume: 1000000 };
    const btStop = JS.backtestTrendSwing({ A: { code: 'A', name: 'A', bars: stopBars } }, { backtestDays: 25 });
    const trStop = btStop.closedTrades[0];
    check('v2 ① 여유 손절 -8% — 저가가 손절가(진입가×0.92)를 뚫으면 정확히 그 가격에 청산(수익률 약 -8.17%) · 사유 "손절"',
      trStop && trStop.finalReason === '손절' && Math.abs(trStop.exitPrice - r2(entryPx * 0.92)) < 0.01 &&
      Math.abs(trStop.pnlPct - (-8.17)) < 0.05 && trStop.exitDate === stopBars[152].date && stopBars[152].low < trStop.exitPrice,
      trStop && { exitPrice: trStop.exitPrice, expect: r2(entryPx * 0.92), pnlPct: trStop.pnlPct, exitDate: trStop.exitDate });

    const gapBars = JSON.parse(JSON.stringify(twBars));
    gapBars[152] = { date: gapBars[152].date, open: r2(entryPx * 0.88), high: r2(entryPx * 0.90), low: r2(entryPx * 0.86), close: r2(entryPx * 0.89), volume: 1000000 };
    const btGap = JS.backtestTrendSwing({ A: { code: 'A', name: 'A', bars: gapBars } }, { backtestDays: 25 });
    const trGap = btGap.closedTrades[0];
    check('v2 ① 갭 손절 — 시가가 손절가보다 낮으면 시가 체결(갭 손실 그대로 표시)',
      trGap && trGap.finalReason === '손절' && Math.abs(trGap.exitPrice - r2(entryPx * 0.88)) < 0.01 && trGap.pnlPct < -10,
      trGap && { exitPrice: trGap.exitPrice, open: r2(entryPx * 0.88), pnlPct: trGap.pnlPct });

    // 추세 이탈 — 종가 < SMA60 2거래일 연속 → 그다음 거래일 시가 전량 청산
    const exitBars = JSON.parse(JSON.stringify(twBars));
    setCloseVsSma60(exitBars, 152, 0.985);
    setCloseVsSma60(exitBars, 153, 0.985);
    const btExit = JS.backtestTrendSwing({ A: { code: 'A', name: 'A', bars: exitBars } }, { backtestDays: 25 });
    const trExit = btExit.closedTrades[0];
    check('v2 ① 추세 이탈 — 종가 < SMA60 2거래일 연속(152·153봉) → 다음 거래일(154봉) 시가 전량 청산 · 사유 "추세이탈"',
      trExit && trExit.finalReason === '추세이탈' && trExit.exitDate === exitBars[154].date &&
      Math.abs(trExit.exitPrice - r2(exitBars[154].open)) < 0.01 && trExit.holdingDays === 3 &&
      btExit.closedTrades.filter(t => t.finalReason === '추세이탈').length === 1,
      trExit && { exitDate: trExit.exitDate, exitPrice: trExit.exitPrice, nextOpen: exitBars[154].open, hd: trExit.holdingDays });
    check('v2 ① 1일 하회 후 회복(휩소)은 청산하지 않음 — 하회→상회→하회→상회 패턴에서 미청산(openPositions 유지)',
      (() => {
        const b = JSON.parse(JSON.stringify(twBars));
        setCloseVsSma60(b, 152, 0.985); setCloseVsSma60(b, 153, 1.02);
        setCloseVsSma60(b, 154, 0.985); setCloseVsSma60(b, 155, 1.02);
        const bt = JS.backtestTrendSwing({ A: { code: 'A', name: 'A', bars: b } }, { backtestDays: 25 });
        return bt.closedTrades.length === 0 && bt.openPositions.length === 1 && bt.openPositions[0].pendingExit === null;
      })());
  }

  /* ── v2 ① 자금 배분 90/10 · 최대 3종목 · 미래 참조 금지 · 다음날 계획 ── */
  {
    const series = {};
    for (const code of ['A', 'B', 'C', 'D', 'E']) series[code] = { code, name: '종목' + code, bars: buildTrendSwingBars({ start: 2000 }) };
    const bt = JS.backtestTrendSwing(series, { backtestDays: 25 });
    const costs = bt.openPositions.reduce((s, p) => s + p.costBasis, 0);
    check('v2 ① 최대 3종목 — 5종목이 같은 날 돌파해도 3종목(A·B·C)만 진입 · D·E 미진입 · 일별 보유 ≤ 3',
      bt.openPositions.length === 3 && bt.openPositions.map(p => p.code).join(',') === 'A,B,C' &&
      bt.equityCurve.every(p => p.positions <= 3) && Math.max(...bt.equityCurve.map(p => p.positions)) === 3 &&
      !bt.closedTrades.some(t => ['D', 'E'].includes(t.code)), { open: bt.openPositions.map(p => p.code) });
    check('v2 ① 투입 상한 90%(900,000원 · 슬롯당 300,000원) · 예비 현금 10%(100,000원) 항상 유보',
      costs <= 900000 + 1 && costs > 850000 && bt.openPositions.every(p => p.costBasis <= 300000 && p.costBasis > 290000) &&
      bt.equityCurve.every(p => p.cash >= 100000 - 0.01) && Math.min(...bt.equityCurve.map(p => p.cash)) < 120000,
      { costs, minCash: Math.min(...bt.equityCurve.map(p => p.cash)), perSlot: bt.openPositions.map(p => p.costBasis) });

    // 미래 참조 금지 — 손절이 일어난 기준일 이후 봉을 3배로 바꿔도 과거 곡선·거래 동일
    const entryPx = r2(twBars[151].open);
    const K = twBars[152].date;
    const baseStop = JSON.parse(JSON.stringify(twBars));
    baseStop[152] = { date: baseStop[152].date, open: r2(entryPx * 0.99), high: r2(entryPx), low: r2(entryPx * 0.90), close: r2(entryPx * 0.91), volume: 1000000 };
    const a = JS.backtestTrendSwing({ A: { code: 'A', name: 'A', bars: baseStop } }, { backtestDays: 25 });
    const modStop = JSON.parse(JSON.stringify(baseStop));
    for (const b of modStop) if (b.date > K) { b.open *= 3; b.high *= 3; b.low *= 3; b.close *= 3; }
    const b2 = JS.backtestTrendSwing({ A: { code: 'A', name: 'A', bars: modStop } }, { backtestDays: 25 });
    const ca = a.equityCurve.filter(p => p.date <= K), cb = b2.equityCurve.filter(p => p.date <= K);
    check('v2 ① 미래 참조 금지 — 기준일 이후 봉을 3배로 바꿔도 기준일까지의 자산 곡선·현금·보유·청산 거래 완전히 동일',
      ca.length >= 3 && ca.length === cb.length && ca.every((p, i) => JSON.stringify(p) === JSON.stringify(cb[i])) &&
      JSON.stringify(a.closedTrades.filter(t => t.exitDate <= K)) === JSON.stringify(b2.closedTrades.filter(t => t.exitDate <= K)) &&
      a.closedTrades.filter(t => t.exitDate <= K).length === 1, { n: ca.length, trades: a.closedTrades.length });

    // 다음 거래일 계획 — 마지막 봉 돌파 종목 1개 + 고가주 제외
    const lastSignalBars = buildTrendSwingBars({ signalIdx: 174 });
    const planSeries = {
      '000950': { code: '000950', name: '전방', bars: lastSignalBars },
      '000660': { code: '000660', name: 'SK하이닉스', bars: buildSmoothBars({ start: 1200000, rate: 1.0002 }) },
      '005930': { code: '005930', name: '삼성전자', bars: buildSmoothBars({ start: 60000, rate: 1.0009 }) },
    };
    const tp = JS.buildNextDayTrendSwingPlan(planSeries, null, {});
    const tpo = tp.orders[0];
    check('v2 ① 다음날 계획 — 마지막 봉 돌파 종목이 주문 후보(수량 300,000원 슬롯 · 손절가 · SMA60 · 사유) · asOf 2026-12-18',
      tp.asOf === '2026-12-18' && tp.orders.length === 1 && tpo.code === '000950' && tpo.orderable === true &&
      tpo.qty === Math.floor(300000 / (tpo.price * 1.00015)) && tpo.amount <= 300000 &&
      Math.abs(tpo.stopPrice - r2(tpo.price * (1 - tpo.stopPct / 100))) < 0.01 && tpo.sma60 != null && tpo.sma120 != null && tpo.priorHigh != null &&
      tpo.reasons.includes('20일 고가 돌파') && /SMA120/.test(tpo.trend) && /SMA60/.test(tpo.trend),
      tpo && { code: tpo.code, qty: tpo.qty, amount: tpo.amount, stopPrice: tpo.stopPrice, sma60: tpo.sma60 });
    check('v2 ① 다음날 계획 예산 — 투입 상한 900,000 · 슬롯 300,000 · 예비 현금 100,000 · 고가주 excluded · 후보 없으면 빈 주문',
      tp.budget.investCap === 900000 && tp.budget.perSlotBudget === 300000 && tp.budget.reserveCash === 100000 &&
      tp.excluded.some(e => e.code === '000660' && /200,000원 필터/.test(e.reason)) &&
      JS.buildNextDayTrendSwingPlan({ '005930': planSeries['005930'] }, null, {}).orders.length === 0);
  }

  /* ── v2 ② 지수+현금 스위칭 — 매수·2일 이탈 매도·재진입·ETF 거래세 0%·현금 대기 무이자·미래 참조 금지 ── */
  {
    const ixBars = buildIndexSwitchBars();
    const ixSeries = { '069500': { code: '069500', name: 'KODEX 200', bars: ixBars } };
    const btBase = JS.backtestIndexSwitch(ixSeries, { backtestDays: 30 });
    const op = btBase.openPositions[0];
    const entryPx = r2(ixBars[146].open);
    check('v2 ② 신호 ON 매수 — 첫날 종가 > SMA60 → 146봉 시가 매수 · 가용 현금 90%(≤900,000 · 100,000원 유보) 정수 주수',
      op && op.entryDate === ixBars[146].date && Math.abs(op.entryPrice - entryPx) < 0.01 &&
      op.qty === Math.floor(900000 / (entryPx * 1.00015)) && op.costBasis <= 900000 && op.costBasis > 890000 &&
      Math.min(...btBase.equityCurve.map(p => p.cash)) >= 100000 - 0.01 && btBase.state.signalOn === true,
      op && { entryDate: op.entryDate, entryPrice: op.entryPrice, qty: op.qty, costBasis: op.costBasis, cash: btBase.state.cash });
    check('v2 ② ETF 증권거래세 0% — 보유 중 평가에도 총세금 0 · 수수료는 매수 0.015%만',
      btBase.totalTax === 0 && Math.abs(btBase.totalFees - r2(entryPx * op.qty * 0.00015)) < 0.05 &&
      Math.abs(btBase.finalEquity - r2(btBase.state.cash + op.qty * ixBars[174].close)) < 0.05,
      { tax: btBase.totalTax, fees: btBase.totalFees, expectFee: r2(entryPx * op.qty * 0.00015) });

    // 1일 하회는 매도하지 않음
    {
      const b = JSON.parse(JSON.stringify(ixBars));
      setCloseVsSma60(b, 152, 0.985); setCloseVsSma60(b, 153, 1.02);
      const bt = JS.backtestIndexSwitch({ '069500': { code: '069500', name: 'KODEX 200', bars: b } }, { backtestDays: 30 });
      check('v2 ② 1일 하회는 매도 없음 — 152봉 하회 → 153봉 회복 시 계속 보유(청산 0건)',
        bt.trades === 0 && bt.openPositions.length === 1 && bt.openPositions[0].belowSma60Days === 0);
    }

    // 2거래일 연속 하회 → 다음 거래일 시가 전량 매도 → 그날 종가 > SMA60이면 다음날 재매수
    {
      const b = JSON.parse(JSON.stringify(ixBars));
      setCloseVsSma60(b, 152, 0.985); setCloseVsSma60(b, 153, 1.02);
      setCloseVsSma60(b, 154, 0.985); setCloseVsSma60(b, 155, 0.985);
      const bt = JS.backtestIndexSwitch({ '069500': { code: '069500', name: 'KODEX 200', bars: b } }, { backtestDays: 30 });
      const tr = bt.closedTrades[0];
      check('v2 ② 2거래일 연속 SMA60 이탈 — 154·155봉 연속 하회(153봉 상회로 리셋) → 156봉 시가 전량 매도 · 사유 "SMA60이탈"',
        bt.trades === 1 && tr && tr.finalReason === 'SMA60이탈' && tr.exitDate === b[156].date &&
        Math.abs(tr.exitPrice - r2(b[156].open)) < 0.01 && tr.qty === 31 && tr.holdingDays === 10,
        tr && { exitDate: tr.exitDate, exitPrice: tr.exitPrice, open156: b[156].open, hd: tr.holdingDays });
      check('v2 ② 매도 정산도 증권거래세 0% — 청산 거래 tax 0 · fees = 매수 수수료 + 매도 수수료 · 총세금 0',
        tr && tr.tax === 0 && bt.totalTax === 0 &&
        Math.abs(tr.fees - r2(tr.entryPrice * tr.qty * 0.00015 + tr.exitPrice * tr.qty * 0.00015)) < 0.05 &&
        Math.abs(tr.pnl - r2(tr.exitPrice * tr.qty * (1 - 0.00015) - tr.entryPrice * tr.qty * 1.00015)) < 0.1 &&
        bt.state.cash > 100000,
        tr && { tax: tr.tax, fees: tr.fees, pnl: tr.pnl, cashAfter: bt.state.cash });
      const p156 = bt.equityCurve.find(p => p.date === b[156].date);
      check('v2 ② OFF 후 재신호 ON — 매도 다음날 종가 > SMA60이면 157봉 시가에 다시 90% 매수(현금 ≥ 100,000 유지)',
        bt.openPositions.length === 1 && bt.openPositions[0].entryDate === b[157].date &&
        Math.abs(bt.openPositions[0].entryPrice - r2(b[157].open)) < 0.01 &&
        p156 && bt.openPositions[0].costBasis <= r2(p156.cash * 0.9) + 1 &&
        bt.equityCurve.every(p => p.cash >= 100000 - 0.01),
        bt.openPositions[0] && { entryDate: bt.openPositions[0].entryDate, entryPrice: bt.openPositions[0].entryPrice, cost: bt.openPositions[0].costBasis, cashBefore: p156 && p156.cash });
    }

    // OFF(현금 대기) — 가짜 이자 없음(평가액 일정) + 다음날 행동
    {
      const b = JSON.parse(JSON.stringify(ixBars));
      for (let i = 163; i < 175; i++) setCloseVsSma60(b, i, 0.985);
      const bt = JS.backtestIndexSwitch({ '069500': { code: '069500', name: 'KODEX 200', bars: b } }, { backtestDays: 30 });
      const tail = bt.equityCurve.slice(-10);
      const planCash = JS.buildNextDayIndexSwitchPlan({ '069500': { code: '069500', name: 'KODEX 200', bars: b } }, bt, {});
      check('v2 ② OFF 현금 대기 — 청산 후 현금으로만 대기(보유 0) · 그 기간 평가액 완전히 일정(가짜 이자·단기채 수익 없음)',
        bt.trades === 1 && bt.closedTrades[0].finalReason === 'SMA60이탈' && tail.every(p => p.positions === 0) &&
        tail.every((p, i) => i === 0 || p.equity === tail[i - 1].equity) && bt.totalTax === 0,
        tail.map(p => p.equity));
      check('v2 ② 다음날 계획(OFF) — 신호 OFF · 현금 대기 · 주문 0건 + 사유 문구(가짜 후보 없음)',
        planCash.signal === 'OFF' && planCash.action === 'cash' && planCash.orders.length === 0 &&
        /현금 대기/.test(planCash.noOrderReason || '') && planCash.exitOrders.length === 0);
    }

    // 보유 중 2거래일 연속 하회 마지막 봉 → 다음날 매도 예정 / 매도 후 마지막 봉 상회 → 다음날 매수 예정
    {
      const b = JSON.parse(JSON.stringify(ixBars));
      setCloseVsSma60(b, 173, 0.985); setCloseVsSma60(b, 174, 0.985);
      const bt = JS.backtestIndexSwitch({ '069500': { code: '069500', name: 'KODEX 200', bars: b } }, { backtestDays: 30 });
      const pl = JS.buildNextDayIndexSwitchPlan({ '069500': { code: '069500', name: 'KODEX 200', bars: b } }, bt, {});
      check('v2 ② 다음날 계획(매도 예정) — 마지막 봉까지 2일 연속 하회 → 신호 OFF · 다음 거래일 시가 전량 매도 · 보유 1종목',
        pl.signal === 'OFF' && pl.action === 'sell' && pl.belowSma60Days === 2 && pl.orders.length === 0 &&
        pl.exitOrders.length === 1 && pl.exitOrders[0].pendingExit && pl.exitOrders[0].pendingExit.reason === 'SMA60이탈' &&
        /매도/.test(pl.actionLabel || ''), { sig: pl.signal, action: pl.action, label: pl.actionLabel });
    }
    {
      const b = JSON.parse(JSON.stringify(ixBars));
      setCloseVsSma60(b, 172, 0.985); setCloseVsSma60(b, 173, 0.985); setCloseVsSma60(b, 174, 1.02);
      const bt = JS.backtestIndexSwitch({ '069500': { code: '069500', name: 'KODEX 200', bars: b } }, { backtestDays: 30 });
      const pl = JS.buildNextDayIndexSwitchPlan({ '069500': { code: '069500', name: 'KODEX 200', bars: b } }, bt, {});
      const po = pl.orders[0];
      check('v2 ② 다음날 계획(매수 예정) — 174봉 시가 매도 후 종가 > SMA60 회복 → 신호 ON · 다음 거래일 시가 90% 매수 후보(정수 주수)',
        bt.trades === 1 && bt.state.qty === 0 && pl.signal === 'ON' && pl.action === 'buy' && pl.orders.length === 1 &&
        po.code === '069500' && po.side === 'BUY' && po.qty >= 1 &&
        po.budget <= r2(pl.portfolio.cash * 0.9) + 1 && po.budget <= pl.portfolio.cash - 100000 + 1 &&
        po.qty === Math.floor(po.budget / (po.price * 1.00015)),
        po && { qty: po.qty, amount: po.amount, budget: po.budget, price: po.price, cash: pl.portfolio.cash });
    }
    {
      const bt = JS.backtestIndexSwitch(ixSeries, { backtestDays: 30 });
      const pl = JS.buildNextDayIndexSwitchPlan(ixSeries, bt, {});
      check('v2 ② 다음날 계획(보유 유지) — 종가 > SMA60이면 신호 ON · 보유 유지 · 추가 매수 0건',
        pl.signal === 'ON' && pl.action === 'hold' && pl.orders.length === 0 && pl.exitOrders.length === 1 &&
        pl.exitOrders[0].pendingExit === null && /보유 유지/.test(pl.actionLabel || ''));
    }

    // 미래 참조 금지 — 매도(154봉 시가) 이후 봉을 2배로 바꿔도 154봉까지 곡선·거래 동일
    {
      const b1 = JSON.parse(JSON.stringify(ixBars));
      setCloseVsSma60(b1, 152, 0.985); setCloseVsSma60(b1, 153, 0.985);
      const K = b1[154].date;
      const a = JS.backtestIndexSwitch({ '069500': { code: '069500', name: 'KODEX 200', bars: b1 } }, { backtestDays: 30 });
      const b2 = JSON.parse(JSON.stringify(b1));
      for (const x of b2) if (x.date > K) { x.open *= 2; x.high *= 2; x.low *= 2; x.close *= 2; }
      const bb = JS.backtestIndexSwitch({ '069500': { code: '069500', name: 'KODEX 200', bars: b2 } }, { backtestDays: 30 });
      const ca = a.equityCurve.filter(p => p.date <= K), cb = bb.equityCurve.filter(p => p.date <= K);
      check('v2 ② 미래 참조 금지 — 기준일(154봉) 이후 봉을 2배로 바꿔도 기준일까지 곡선·청산 거래 완전히 동일',
        ca.length >= 3 && ca.length === cb.length && ca.every((p, i) => JSON.stringify(p) === JSON.stringify(cb[i])) &&
        JSON.stringify(a.closedTrades.filter(t => t.exitDate <= K)) === JSON.stringify(bb.closedTrades.filter(t => t.exitDate <= K)) &&
        a.closedTrades.filter(t => t.exitDate <= K).length === 1, { n: ca.length });
    }
  }

  /* ══════════════ 8-B. 기간 선택(최근 1년·직전 1년·전체 2년) — 슬라이싱·워밍업·자본 리셋·미래 참조 금지 ══════════════ */
  console.log('\n[8-B] 기간 선택 — 직전 1년(periodOffset 250)·전체 2년(500일) 슬라이싱 · SMA 워밍업 · 초기 자본 1,000,000원 리셋 · 미래 참조 금지');
  {
    const d720 = tradingDates(720);
    const cRecent = JS.sliceCalendar(d720, 250, 0);
    const cPrev = JS.sliceCalendar(d720, 250, 250);
    const c2y = JS.sliceCalendar(d720, 500, 0);
    check('sliceCalendar — 최근 1년 마지막 250거래일(offset 0) · 720봉이면 워밍업 470봉',
      cRecent.calendar.length === 250 && cRecent.calendar[0] === d720[470] && cRecent.calendar[249] === d720[719] &&
      cRecent.warmupBars === 470 && cRecent.start === 470 && cRecent.end === 720 && cRecent.offset === 0,
      { len: cRecent.calendar.length, w: cRecent.warmupBars });
    check('sliceCalendar — 직전 1년 = 최근 1년 직전의 250거래일(offset 250 · ' + d720[220] + ' ~ ' + d720[469] + ') · 워밍업 220봉',
      cPrev.calendar.length === 250 && cPrev.calendar[0] === d720[220] && cPrev.calendar[249] === d720[469] &&
      cPrev.warmupBars === 220 && cPrev.offset === 250 &&
      cPrev.calendar[249] < cRecent.calendar[0] && d720.indexOf(cRecent.calendar[0]) - d720.indexOf(cPrev.calendar[249]) === 1,
      { len: cPrev.calendar.length, first: cPrev.calendar[0], last: cPrev.calendar[249], w: cPrev.warmupBars });
    check('sliceCalendar — 전체 2년 = 직전 1년 + 최근 1년 연속 500거래일(' + d720[220] + ' ~ ' + d720[719] + ') · 겹침·빈칸 없음',
      c2y.calendar.length === 500 && c2y.start === 220 && c2y.warmupBars === 220 &&
      JSON.stringify(c2y.calendar) === JSON.stringify(cPrev.calendar.concat(cRecent.calendar)));
    check('sliceCalendar — offset 0은 기존 allDates.slice(-250)과 완전히 동일(하위 호환) · 이력이 짧으면 0부터 안전하게 자름',
      JSON.stringify(JS.sliceCalendar(d720, 250, undefined).calendar) === JSON.stringify(d720.slice(-250)) &&
      JSON.stringify(JS.sliceCalendar(d720, 250).calendar) === JSON.stringify(d720.slice(-250)) &&
      (() => { const c = JS.sliceCalendar(d720.slice(0, 420), 250, 250); return c.calendar.length === 170 && c.start === 0 && c.warmupBars === 0; })());

    // 720봉 합성 데이터 — 상승 추세 + 40봉마다 급락·반등 (세 구간 모두에서 세 전략이 실제로 거래)
    const pBars = buildPeriodBars(720);
    const kdxBars = pBars.map(b => ({ date: b.date, open: r2(b.open * 0.05), high: r2(b.high * 0.05), low: r2(b.low * 0.05), close: r2(b.close * 0.05), volume: 1000000 }));
    const pSeries = { '033780': { code: '033780', name: 'KT&G', bars: pBars }, '069500': { code: '069500', name: 'KODEX 200', bars: kdxBars } };
    const prevOpts = { backtestDays: 250, periodOffset: 250 };
    const recOpts = { backtestDays: 250, periodOffset: 0 };
    const twoOpts = { backtestDays: 500, periodOffset: 0 };
    const v1P = JS.backtestJellyPortfolio(pSeries, prevOpts), tsP = JS.backtestTrendSwing(pSeries, prevOpts), ixP = JS.backtestIndexSwitch(pSeries, prevOpts);
    const v1R = JS.backtestJellyPortfolio(pSeries, recOpts), tsR = JS.backtestTrendSwing(pSeries, recOpts), ixR = JS.backtestIndexSwitch(pSeries, recOpts);
    const v1T = JS.backtestJellyPortfolio(pSeries, twoOpts), tsT = JS.backtestTrendSwing(pSeries, twoOpts), ixT = JS.backtestIndexSwitch(pSeries, twoOpts);

    check('백테스트 3전략 — 직전 1년 구간 ' + d720[220] + ' ~ ' + d720[469] + ' · 250거래일 · periodOffset 250 · warmupBars 220',
      [v1P, tsP, ixP].every(b => b.ok === true && b.startDate === d720[220] && b.endDate === d720[469] &&
        b.tradingDays === 250 && b.periodOffset === 250 && b.warmupBars === 220 && b.equityCurve.length === 250 &&
        b.equityCurve[0].date === d720[220] && b.equityCurve[249].date === d720[469]),
      [v1P, tsP, ixP].map(b => ({ s: b.startDate, e: b.endDate, d: b.tradingDays, w: b.warmupBars })));
    check('초기 자본 1,000,000원 리셋 — 직전 1년·최근 1년·전체 2년 모두 세 전략 첫날 평가액 1,000,000원 · initialCapital 1,000,000',
      [v1P, tsP, ixP, v1R, tsR, ixR, v1T, tsT, ixT].every(b => b.initialCapital === 1000000 && b.equityCurve[0].equity === 1000000 &&
        Math.abs(b.totalReturnPct - r2((b.finalEquity / 1000000 - 1) * 100)) < 0.02),
      [v1P, tsP, ixP].map(b => ({ first: b.equityCurve[0].equity, ic: b.initialCapital, ret: b.totalReturnPct, fin: b.finalEquity })));
    check('최근 1년(offset 0)·전체 2년(500일) — 최근 1년 ' + d720[470] + '~' + d720[719] + ' · 전체 2년 ' + d720[220] + '~' + d720[719] + ' · warmupBars 470/220',
      [v1R, tsR, ixR].every(b => b.startDate === d720[470] && b.endDate === d720[719] && b.tradingDays === 250 && b.warmupBars === 470 && b.periodOffset === 0) &&
      [v1T, tsT, ixT].every(b => b.startDate === d720[220] && b.endDate === d720[719] && b.tradingDays === 500 && b.warmupBars === 220 && b.periodOffset === 0),
      { rec: v1R.startDate, two: v1T.startDate + '~' + v1T.endDate });
    check('기간 데이터 비어 있지 않음 — 세 구간 모두 v1·추세추종·지수 스위칭이 실제 신호로 매매(청산 거래 > 0)',
      [v1P, tsP, ixP, v1R, tsR, ixR, v1T, tsT, ixT].every(b => b.trades > 0),
      { prev: [v1P.trades, tsP.trades, ixP.trades], rec: [v1R.trades, tsR.trades, ixR.trades], two: [v1T.trades, tsT.trades, ixT.trades] });

    // SMA 워밍업 — 직전 1년 첫날(인덱스 220)의 SMA60/120이 구간 이전 봉으로 이미 완성돼 있어야 한다
    const indFull = JS.computeIndicators(pBars);
    const mean120 = pBars.slice(220 - 119, 221).reduce((s, b) => s + b.close, 0) / 120;
    const indNoWarm = JS.computeIndicators(pBars.slice(220));
    check('SMA 워밍업 — 직전 1년 첫날 SMA120 = 직전 120봉 평균(구간 이전 봉 포함) · 구간 시작부터 잘라 넣으면 그날 SMA120은 null(워밍업 부족)',
      indFull.sma120[220] != null && Math.abs(indFull.sma120[220] - mean120) < 0.01 && indFull.sma60[220] != null &&
      indNoWarm.sma120[0] === null && indNoWarm.sma60[0] === null,
      { sma120: indFull.sma120[220], mean120, noWarm: indNoWarm.sma120[0] });

    // 미래 참조 금지 — 직전 1년 결과가 그 뒤(최근 1년) 봉에 전혀 영향받지 않아야 한다
    const pSeries470 = { '033780': { code: '033780', name: 'KT&G', bars: pBars.slice(0, 470) }, '069500': { code: '069500', name: 'KODEX 200', bars: kdxBars.slice(0, 470) } };
    const pSeriesFutureX2 = { '033780': { code: '033780', name: 'KT&G', bars: pBars.map((b, i) => i >= 470 ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2 } : b) }, '069500': { code: '069500', name: 'KODEX 200', bars: kdxBars.map((b, i) => i >= 470 ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2 } : b) } };
    const v1Future = JS.backtestJellyPortfolio(pSeriesFutureX2, prevOpts), tsFuture = JS.backtestTrendSwing(pSeriesFutureX2, prevOpts), ixFuture = JS.backtestIndexSwitch(pSeriesFutureX2, prevOpts);
    check('직전 1년 미래 참조 금지(절단) — 720봉(offset 250) 결과가 직전 1년 끝(470봉)에서 절단 후 offset 0으로 돌린 결과와 곡선·거래 완전히 동일',
      [['v1', JS.backtestJellyPortfolio(pSeries470, recOpts), v1P], ['trendSwing', JS.backtestTrendSwing(pSeries470, recOpts), tsP], ['indexSwitch', JS.backtestIndexSwitch(pSeries470, recOpts), ixP]]
        .every(([, b, a]) => b.ok === true && a.startDate === b.startDate && a.endDate === b.endDate &&
          JSON.stringify(a.equityCurve) === JSON.stringify(b.equityCurve) && JSON.stringify(a.closedTrades) === JSON.stringify(b.closedTrades) &&
          a.finalEquity === b.finalEquity),
      { v1: v1P.finalEquity, ts: tsP.finalEquity, ix: ixP.finalEquity });
    check('직전 1년 미래 참조 금지(변조) — 직전 1년 이후 봉을 2배로 바꿔도 직전 1년 곡선·거래·평가액이 완전히 동일',
      [[v1Future, v1P], [tsFuture, tsP], [ixFuture, ixP]].every(([a, b]) =>
        JSON.stringify(a.equityCurve) === JSON.stringify(b.equityCurve) && JSON.stringify(a.closedTrades) === JSON.stringify(b.closedTrades) && a.finalEquity === b.finalEquity));

    // 신규 상장 종목(구간 중간부터 봉이 있음)이 섞여도 안전하게 스킵되고 결과가 깨지지 않는다
    const lateBars = buildPeriodBars(720).slice(400);
    const pSeriesLate = { ...pSeries, '999999': { code: '999999', name: '신규상장', bars: lateBars } };
    const v1Late = JS.backtestJellyPortfolio(pSeriesLate, prevOpts);
    const lateInd = JS.computeIndicators(lateBars);
    check('신규 상장 종목 안전 스킵 — 직전 1년 중간(400번째 봉)부터 데이터가 있어도 백테스트는 정상 완료 · 첫 봉 진입 판정은 워밍업 부족으로 불통과',
      v1Late.ok === true && v1Late.tradingDays === 250 && v1Late.closedTrades.every(t => t.code !== '999999') &&
      JS.evaluateEntry({ code: '999999', name: '신규상장', bars: lateBars, ind: lateInd }, 0).pass === false &&
      lateInd.sma120[0] === null,
      { ok: v1Late.ok, days: v1Late.tradingDays });
  }

  /* ══════════════ 8-C. 전체 10년 — 연도별 수익률 · 다운샘플 곡선 MDD 정합성 ══════════════ */
  console.log('\n[8-C] 전체 10년 — computeYearlyReturns 연도별 수익률 · 일봉 전체 연복리 정합성 · 다운샘플 곡선과 MDD');
  {
    // 간단한 3개 연도 픽스처 — 연도별 수익률·KODEX 200 대비(%p)·1위·부분 연도 판정
    function mkDates(year, n) { return Array.from({ length: n }, (_, i) => year + '-01-' + String(i + 1).padStart(2, '0')); }
    const d1 = mkDates(2020, 50), d2 = mkDates(2021, 210).map((_, i) => { const d = new Date(Date.UTC(2021, 0, 1 + i)); return d.toISOString().slice(0, 10); });
    const d3 = mkDates(2022, 100);
    const dates = d1.concat(d2, d3);
    function flat(arr, start, end) { return arr.map((v, i) => v); }
    const n1 = 50, n2 = 210, n3 = 100;
    const v1 = [], bm = [];
    for (let i = 0; i < n1; i++) { v1.push(1000000 + (100000 * i) / (n1 - 1)); bm.push(1000000 + (50000 * i) / (n1 - 1)); }
    for (let i = 0; i < n2; i++) { v1.push(1100000 * (1 - 0.1 * (i + 1) / n2)); bm.push(1050000 * (1 + 0.10 * (i + 1) / n2)); }
    for (let i = 0; i < n3; i++) { v1.push(990000 * (1 + 0.20 * (i + 1) / n3)); bm.push(1155000 * (1 - 0.10 * (i + 1) / n3)); }
    const ix = bm.map(x => 1000000 + (x - 1000000) * 0.98);
    const y1 = JS.computeYearlyReturns(dates, { v1, trendSwing: v1, indexSwitch: ix, benchmark: bm }, 1000000);
    const r2020 = y1.rows[0], r2021 = y1.rows[1], r2022 = y1.rows[2];
    check('computeYearlyReturns — 연도별 수익률(2020 +10% · 2021 −10% · 2022 +20%) · KODEX 200 대비(%p) = 전략 − 벤치마크 · 1위 판정',
      y1.ok === true && y1.years.join(',') === '2020,2021,2022' &&
      r2020.returns.v1 === 10 && r2020.returns.benchmark === 5 && r2020.diffs.v1 === 5 && r2020.winner === 'v1' &&
      r2021.returns.v1 === -10 && r2021.returns.benchmark === 10 && r2021.diffs.v1 === -20 && r2021.winner === 'benchmark' &&
      r2022.returns.v1 === 20 && r2022.returns.benchmark === -10 && r2022.diffs.v1 === 30 && r2022.winner === 'v1' &&
      r2020.winnerReturnPct === 10 && r2021.winnerReturnPct === 10 && r2022.winnerReturnPct === 20,
      y1.rows.map(r => ({ y: r.year, r: r.returns.v1, b: r.returns.benchmark, d: r.diffs.v1, w: r.winner })));
    check('computeYearlyReturns — 첫 해 직전 자산은 초기 1,000,000원 · 해별 시작 평가액 = 전년 마지막 평가액 · 200거래일 미만/진행 중 해는 부분(partial)',
      r2020.startDate === dates[0] && r2020.endDate === d1[n1 - 1] && r2020.tradingDays === n1 && r2020.partial === true &&
      r2021.tradingDays === n2 && r2021.partial === false &&
      r2022.tradingDays === n3 && r2022.partial === true &&
      y1.strategies.v1.byYear['2020'].startEquity === 1000000 && y1.strategies.v1.byYear['2020'].endEquity === 1100000 &&
      y1.strategies.v1.byYear['2021'].startEquity === 1100000 && y1.strategies.v1.byYear['2021'].endEquity === 990000 &&
      y1.strategies.v1.byYear['2022'].startEquity === 990000 && y1.strategies.v1.byYear['2022'].endEquity === 1188000,
      y1.strategies.v1.byYear);
    const y1obj = JS.computeYearlyReturns(dates, {
      v1: v1.map((e, i) => ({ date: dates[i], equity: r2(e) })),
      trendSwing: v1.map((e, i) => ({ date: dates[i], equity: r2(e) })),
      indexSwitch: ix.map((e, i) => ({ date: dates[i], equity: r2(e) })),
      benchmark: bm.map((e, i) => ({ date: dates[i], equity: r2(e) })),
    }, 1000000);
    check('computeYearlyReturns — [{date,equity}] 객체 배열과 숫자 배열 결과 동일 · 벤치마크 diff 0 · 전략이 벤치마크와 같으면 diff 0',
      JSON.stringify(y1obj.rows.map(r => r.returns)) === JSON.stringify(y1.rows.map(r => r.returns)) &&
      y1obj.rows.every(r => r.diffs.benchmark === 0 && (r.returns.benchmark === r.returns.indexSwitch ? r.diffs.indexSwitch === 0 : true)) &&
      r2020.returns.indexSwitch === 4.9 && r2021.returns.indexSwitch === 9.81 && r2022.returns.indexSwitch === -9.83);

    // 실제 백테스트(2,500거래일) — 연도별 수익률을 복리로 이으면 일봉 전체 최종 평가액과 일치하고, 다운샘플 곡선 MDD와 구분된다
    const longBars = buildPeriodBars(2700);
    const longKdx = longBars.map(b => ({ date: b.date, open: r2(b.open * 0.05), high: r2(b.high * 0.05), low: r2(b.low * 0.05), close: r2(b.close * 0.05), volume: 1000000 }));
    const longSeries = { '033780': { code: '033780', name: 'KT&G', bars: longBars }, '069500': { code: '069500', name: 'KODEX 200', bars: longKdx } };
    const longOpts = { backtestDays: 2500, periodOffset: 0 };
    const cal10 = JS.sliceCalendar(longBars.map(b => b.date), 2500, 0);
    const lV1 = JS.backtestJellyPortfolio(longSeries, longOpts), lTS = JS.backtestTrendSwing(longSeries, longOpts), lIX = JS.backtestIndexSwitch(longSeries, longOpts);
    check('sliceCalendar 2,500거래일 — 2,700봉 원본에서 워밍업 200봉 · 백테스트 3전략 2,500거래일 · 시작/종료일 일치 · SMA120 워밍업 완료',
      cal10.calendar.length === 2500 && cal10.warmupBars === 200 && cal10.calendar[0] === longBars[200].date &&
      [lV1, lTS, lIX].every(b => b.ok === true && b.tradingDays === 2500 && b.startDate === longBars[200].date &&
        b.endDate === longBars[2699].date && b.warmupBars === 200 && b.equityCurve.length === 2500),
      [lV1, lTS, lIX].map(b => ({ ok: b.ok, d: b.tradingDays, w: b.warmupBars, s: b.startDate, e: b.endDate })));
    const longDates = lV1.equityCurve.map(p => p.date);
    const yLong = JS.computeYearlyReturns(longDates, {
      v1: lV1.equityCurve, trendSwing: lTS.equityCurve, indexSwitch: lIX.equityCurve, benchmark: lV1.benchmark.curve,
    }, 1000000);
    const comp = (key, bt) => yLong.strategies[key].byYear && Object.keys(yLong.strategies[key].byYear)
      .sort().reduce((acc, y) => acc * (1 + yLong.strategies[key].byYear[y].returnPct / 100), 1) * 1000000;
    check('10년 연도별 수익률 복리 정합성 — 해별 수익률을 복리로 이으면 3전략 모두 일봉 전체 최종 평가액과 일치(반올림 오차 0.5% 이내) · 벤치마크도 일치',
      [['v1', lV1], ['trendSwing', lTS], ['indexSwitch', lIX]].every(([k, bt]) => {
        const c = comp(k, bt);
        return Math.abs(c / bt.finalEquity - 1) < 0.005;
      }) && Math.abs(comp('benchmark') / lV1.benchmark.finalEquity - 1) < 0.005 &&
      yLong.rows.every(r => r.diffs.v1 === r2(r.returns.v1 - r.returns.benchmark) &&
        r.winner && [r.returns.v1, r.returns.trendSwing, r.returns.indexSwitch, r.returns.benchmark].every(v => v == null || r.returns[r.winner] >= v)),
      { years: yLong.years, v1: [comp('v1', lV1), lV1.finalEquity], ts: [comp('trendSwing', lTS), lTS.finalEquity], ix: [comp('indexSwitch', lIX), lIX.finalEquity], bm: [comp('benchmark'), lV1.benchmark.finalEquity] });
    function serverJellyCurveSampleIndicesForTest() {
      const n = 2500, s = 10, idx = [];
      for (let i = 0; i < n; i += s) idx.push(i);
      if (idx[idx.length - 1] !== n - 1) idx.push(n - 1);
      return idx;
    }
    const idxs10 = serverJellyCurveSampleIndicesForTest();
    const sampledV1 = idxs10.map(i => lV1.equityCurve[i]);
    const dailyMdd = Math.min(...lV1.equityCurve.map(p => p.drawdownPct));
    const sampledMdd = Math.min(...sampledV1.map(p => p.drawdownPct));
    check('다운샘플 곡선 MDD 정합성 — 다운샘플(251점, 10거래일 간격 + 마지막 봉) 최저 drawdown은 일봉 전체 MDD보다 얕거나 같고(놓친 구간 없음), 일봉 전체 MDD는 lV1.mddPct와 정확히 일치',
      idxs10.length === 251 && idxs10[0] === 0 && idxs10[250] === 2499 &&
      sampledV1.length === 251 && sampledV1[0].equity === 1000000 && sampledV1[250].equity === lV1.finalEquity &&
      Math.abs(lV1.mddPct - r2(dailyMdd)) < 0.02 && lV1.mddPct <= r2(sampledMdd) + 1e-9,
      { points: idxs10.length, dailyMdd: lV1.mddPct, sampledMdd, lastEq: sampledV1[250].equity });
  }

  /* ══════════════ 8-D. v3 신규 4전략 — 듀얼 모멘텀 · 핵심+위성 70:30 · 볼린저/RSI/ADX 역추세 · 터틀/ADX 추세추종 ══════════════ */
  console.log('\n[8-D] v3 신규 4전략 — 상수·자산배분·리밸런싱·거래세 0%·미래 참조 금지');
  {
    const IND3 = require('./public/indicators.js');
    const rng = seed => { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; };
    function mkEtfBars(N, fn) {
      const ds = tradingDates(N); const bars = []; let p = null;
      for (let i = 0; i < N; i++) {
        p = fn(i, p);
        const c = r2(p), o = i > 0 ? bars[i - 1].close : c;
        bars.push({ date: ds[i], open: r2(o), high: r2(Math.max(o, c) * 1.003), low: r2(Math.min(o, c) * 0.997), close: c, volume: 1000000 });
      }
      return bars;
    }

    /* ── 상수·규칙 문구 ── */
    const V3 = JS.V3_RULES;
    check('v3 상수 — 듀얼 모멘텀(126일·95%/5%·한국 069500·미국 133690·금 132030 vs 단기채 153130·거래세 0%)',
      V3 && V3.dualMomentum.lookbackDays === 126 && V3.dualMomentum.investPct === 95 && V3.dualMomentum.reservePct === 5 &&
      V3.dualMomentum.riskAssets.map(a => a.code).join(',') === '069500,133690,132030' &&
      V3.dualMomentum.safeAsset.code === '153130' && V3.dualMomentum.buyPct === 0.015 && V3.dualMomentum.sellPct === 0.015 && V3.dualMomentum.taxPct === 0);
    check('v3 상수 — 핵심+위성 70:30(리밸런싱 수수료 0.015%) · 역추세(BB 20,2 · RSI 14 <35/>60 · ADX 14 <35 · -5% 손절 · 90% 매수 · 거래세 0%)',
      V3.coreSatellite.corePct === 70 && V3.coreSatellite.satellitePct === 30 && V3.coreSatellite.rebalanceFeePct === 0.015 &&
      V3.meanReversion.bbPeriod === 20 && V3.meanReversion.bbMult === 2 && V3.meanReversion.rsiPeriod === 14 &&
      V3.meanReversion.rsiEntryMax === 35 && V3.meanReversion.rsiExitMin === 60 && V3.meanReversion.adxPeriod === 14 && V3.meanReversion.adxMax === 35 &&
      V3.meanReversion.stopLossPct === 5 && V3.meanReversion.investPct === 90 && V3.meanReversion.reserveCash === 100000 && V3.meanReversion.taxPct === 0);
    check('v3 상수 — 터틀/ADX(Donchian 20/10 · SuperTrend 10,3 · ADX 14 ≥20 · 슬롯 45%×2=90% · 예비 10% · 거래세 0%)',
      V3.turtleAdx.assets.map(a => a.code).join(',') === '069500,133690' &&
      V3.turtleAdx.donchianEntry === 20 && V3.turtleAdx.donchianExit === 10 && V3.turtleAdx.stPeriod === 10 && V3.turtleAdx.stMult === 3 &&
      V3.turtleAdx.adxPeriod === 14 && V3.turtleAdx.adxMin === 20 && V3.turtleAdx.slotPct === 45 && V3.turtleAdx.totalPct === 90 &&
      V3.turtleAdx.reservePct === 10 && V3.turtleAdx.reserveCash === 100000 && V3.turtleAdx.taxPct === 0);
    check('v3 규칙 문구(ruleText) — 신규 4전략 모두 존재 · 각 전략 핵심 수치 명시 · priorLow/turtleExitReason/meanReversionExitReason 엑스포트',
      ['dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx'].every(k => JS.RULE_TEXT && Array.isArray(JS.RULE_TEXT[k]) && JS.RULE_TEXT[k].length >= 4) &&
      JS.RULE_TEXT.dualMomentum.join(' ').match(/126거래일/) && /95%/.test(JS.RULE_TEXT.dualMomentum.join(' ')) && /0%/.test(JS.RULE_TEXT.dualMomentum.join(' ')) &&
      /70/.test(JS.RULE_TEXT.coreSatellite.join(' ')) && /30/.test(JS.RULE_TEXT.coreSatellite.join(' ')) && /0\.015%/.test(JS.RULE_TEXT.coreSatellite.join(' ')) &&
      /Bollinger/.test(JS.RULE_TEXT.meanReversion.join(' ')) && /-5%/.test(JS.RULE_TEXT.meanReversion.join(' ')) &&
      /SuperTrend\(10, 3\)/.test(JS.RULE_TEXT.turtleAdx.join(' ')) && /45%/.test(JS.RULE_TEXT.turtleAdx.join(' ')) &&
      typeof JS.priorLow === 'function' && typeof JS.turtleExitReason === 'function' && typeof JS.meanReversionExitReason === 'function' && typeof JS.turtleEntryOk === 'function' && typeof JS.meanReversionEntryOk === 'function');

    /* ── A. 글로벌 듀얼 모멘텀 ── */
    const dmKdx = mkEtfBars(420, (i, p) => i === 0 ? 10000 : p * 1.0015);
    const dmUs = mkEtfBars(420, (i, p) => i === 0 ? 10000 : (i < 190 ? p * 1.0025 : p * 0.9965));
    const dmGold = mkEtfBars(420, (i, p) => i === 0 ? 10000 : p * 0.9992);
    const dmBond = mkEtfBars(420, (i, p) => i === 0 ? 100000 : p * 1.0002);
    const dmSeries = {
      '069500': { code: '069500', name: 'KODEX 200', bars: dmKdx },
      '133690': { code: '133690', name: 'TIGER 미국나스닥100', bars: dmUs },
      '132030': { code: '132030', name: 'KODEX 골드선물(H)', bars: dmGold },
      '153130': { code: '153130', name: 'KODEX 단기채권', bars: dmBond },
    };
    const dmBt = JS.backtestDualMomentum(dmSeries, { backtestDays: 380 });
    const dmTrades = dmBt.closedTrades.slice().reverse();
    check('듀얼 모멘텀 — 380거래일 · 자산 교체 2회(단기채→미국→한국) · 같은 자산이면 매매 생략(월 1회 리밸런싱인데 거래는 교체 때만) · 현재 보유 KODEX 200',
      dmBt.ok === true && dmBt.tradingDays === 380 && dmBt.trades === 2 && dmTrades.length === 2 &&
      dmTrades[0].code === '153130' && dmTrades[1].code === '133690' &&
      dmBt.openPositions.length === 1 && dmBt.openPositions[0].code === '069500' && dmBt.openPositions[0].holdingDays === 187 &&
      dmBt.state.holdingCode === '069500' && dmBt.state.lastSignal.bestCode === '069500' &&
      dmBt.state.lastSignal.signals.some(s => /126일 모멘텀 1위/.test(s)),
      { trades: dmBt.trades, closed: dmTrades.map(t => [t.code, t.entryDate, t.exitDate, t.finalReason]), open: dmBt.openPositions[0] });
    check('듀얼 모멘텀 — 월말 종가 신호 → 다음 거래일 시가 체결 · 95% 투자(첫 매수 비용 ≈ 950,000원 이하)·5% 현금 · ETF 증권거래세 0%·수수료 0.015% 양면',
      dmTrades.every(t => {
        const dIdx = dmBond.findIndex(b => b.date === t.entryDate);
        const prevDate = dmBond[dIdx - 1].date;
        return prevDate.slice(0, 7) !== t.entryDate.slice(0, 7); // 전일이 달의 마지막 거래일
      }) &&
      dmTrades[0].entryPrice === dmBond[dmBond.findIndex(b => b.date === dmTrades[0].entryDate)].open &&
      dmTrades[0].costBasis <= 950000 && dmTrades[0].costBasis > 950000 - dmTrades[0].entryPrice &&
      dmTrades[0].qty === Math.floor(950000 / (dmTrades[0].entryPrice * 1.00015)) &&
      dmTrades.every(t => t.tax === 0 && t.fees > 0) && dmBt.totalTax === 0 && dmBt.totalFees > 0 &&
      dmBt.closedTrades.every(t => t.finalReason === '자산교체') &&
      Math.abs(dmBt.finalEquity - dmBt.equityCurve[dmBt.equityCurve.length - 1].equity) < 0.01 &&
      Math.abs(dmBt.totalReturnPct - r2((dmBt.finalEquity / 1000000 - 1) * 100)) < 0.02,
      { t0: dmTrades[0], fees: dmBt.totalFees, tax: dmBt.totalTax });
    // 모든 위험자산 모멘텀 ≤ 0 → 단기채 대피 (거래 없이 보유) / 단기채 없으면 현금
    const dnKdx = mkEtfBars(200, (i, p) => i === 0 ? 10000 : p * 0.999);
    const dnUs = mkEtfBars(200, (i, p) => i === 0 ? 10000 : p * 0.9985);
    const dnGold = mkEtfBars(200, (i, p) => i === 0 ? 10000 : p * 0.9988);
    const dnBond = mkEtfBars(200, (i, p) => i === 0 ? 100000 : p * 1.0001);
    const dnSeries = {
      '069500': { code: '069500', name: 'KODEX 200', bars: dnKdx },
      '133690': { code: '133690', name: 'TIGER 미국나스닥100', bars: dnUs },
      '132030': { code: '132030', name: 'KODEX 골드선물(H)', bars: dnGold },
      '153130': { code: '153130', name: 'KODEX 단기채권', bars: dnBond },
    };
    const dnBt = JS.backtestDualMomentum(dnSeries, { backtestDays: 190 });
    const dnNoBond = JS.backtestDualMomentum({ '069500': dnSeries['069500'], '133690': dnSeries['133690'], '132030': dnSeries['132030'] }, { backtestDays: 190 });
    check('듀얼 모멘텀 — 위험자산 모멘텀 모두 ≤ 0%면 KODEX 단기채권(153130)으로 대피(현금 5% 유보) · 단기채 데이터가 없으면 현금 대피(가짜 이자 없음)',
      dnBt.ok === true && dnBt.trades === 0 && dnBt.state.holdingCode === '153130' && dnBt.openPositions.length === 1 &&
      dnBt.openPositions[0].qty === Math.floor(950000 / (dnBt.openPositions[0].entryPrice * 1.00015)) &&
      dnBt.openPositions[0].qty === Math.floor(950000 / (dnBond[dnBond.findIndex(b => b.date === dnBt.openPositions[0].entryDate)].open * 1.00015)) &&
      dnBt.finalEquity > 1000000 && dnBt.state.lastSignal && dnBt.state.lastSignal.targetCode === '153130' &&
      dnNoBond.ok === true && dnNoBond.trades === 0 && dnNoBond.state.holdingCode === null && dnNoBond.finalEquity === 1000000,
      { bondHold: dnBt.state.holdingCode, noBond: dnNoBond.state.holdingCode });
    // 미래 참조 금지 — 미래 봉을 2배로 바꿔도 그 이전까지 곡선·거래가 완전히 동일
    const dmCutIdx = 300, dmCutDate = dmKdx[dmCutIdx].date;
    const dmFutureX2 = {};
    for (const code of Object.keys(dmSeries)) {
      const s = dmSeries[code];
      dmFutureX2[code] = { ...s, bars: s.bars.map((b, i) => i > dmCutIdx ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2 } : b) };
    }
    const dmFut = JS.backtestDualMomentum(dmFutureX2, { backtestDays: 380 });
    const dmCalLen = dmBt.equityCurve.findIndex(p => p.date === dmCutDate) + 1;
    check('듀얼 모멘텀 미래 참조 금지 — 기준일(' + dmCutDate + ') 이후 봉을 2배로 바꿔도 그때까지 자산 곡선이 완전 동일',
      dmCalLen > 0 && JSON.stringify(dmFut.equityCurve.slice(0, dmCalLen)) === JSON.stringify(dmBt.equityCurve.slice(0, dmCalLen)) &&
      JSON.stringify(dmFut.closedTrades.filter(t => t.exitDate <= dmCutDate)) === JSON.stringify(dmBt.closedTrades.filter(t => t.exitDate <= dmCutDate)),
      { cut: dmCutDate, len: dmCalLen, futEq: dmFut.equityCurve[dmCalLen - 1] && dmFut.equityCurve[dmCalLen - 1].equity, baseEq: dmBt.equityCurve[dmCalLen - 1] && dmBt.equityCurve[dmCalLen - 1].equity });

    /* ── B. 핵심+위성 70:30 ── */
    {
      const csN = 650;
      const csP = buildPeriodBars(csN);
      const csK = csP.map(b => ({ date: b.date, open: r2(b.open * 0.05), high: r2(b.high * 0.05), low: r2(b.low * 0.05), close: r2(b.close * 0.05), volume: 1000000 }));
      const csSeries = { '033780': { code: '033780', name: 'KT&G', bars: csP }, '069500': { code: '069500', name: 'KODEX 200', bars: csK } };
      const csOpts = { backtestDays: 600, periodOffset: 0 };
      const cs = JS.backtestCoreSatellite(csSeries, csOpts);
      const ix = JS.backtestIndexSwitch(csSeries, csOpts);
      const ts = JS.backtestTrendSwing(csSeries, csOpts);
      // 독립 재합성 — 70:30 일봉 수익률 가중 + 매년 첫 거래일 리밸런싱(회전금액 × 0.015% × 2)
      let V = 1000000, wI = 0.7, wT = 0.3, costSum = 0, rebCount = 0;
      for (let t = 1; t < cs.equityCurve.length; t++) {
        const d = cs.equityCurve[t].date, pd = cs.equityCurve[t - 1].date;
        if (d.slice(0, 4) !== pd.slice(0, 4)) {
          const turn = Math.abs(wI - 0.7) * V;
          const c = turn * 0.00015 * 2;
          V -= c; costSum += c; rebCount++; wI = 0.7; wT = 0.3;
        }
        const rI = ix.equityCurve[t].equity / ix.equityCurve[t - 1].equity - 1;
        const rT = ts.equityCurve[t].equity / ts.equityCurve[t - 1].equity - 1;
        const pr = wI * rI + wT * rT; V *= (1 + pr);
        const den = 1 + pr; wI = wI * (1 + rI) / den; wT = wT * (1 + rT) / den;
      }
      const expRebDates = cs.equityCurve.filter((p, i) => i > 0 && p.date.slice(0, 4) !== cs.equityCurve[i - 1].date.slice(0, 4)).map(p => p.date);
      const csRebResult = cs.ok === true && cs.tradingDays === 600 && cs.rebalances === 2 && cs.rebalances === rebCount &&
        JSON.stringify(cs.rebalanceList.map(r => r.date)) === JSON.stringify(expRebDates) &&
        cs.rebalanceList.every(r => r.toCorePct === 70 && r.toSatellitePct === 30 && r.fromCorePct !== 70 && r.cost === r2(r.turnover * 0.00015 * 2) && r.cost > 0) &&
        Math.abs(cs.rebalanceCostTotal - costSum) < 0.05 &&
        Math.abs(cs.finalEquity - V) < 0.05 && Math.abs(cs.mddPct - Math.min(...cs.equityCurve.map(p => p.drawdownPct))) < 0.02 &&
        cs.state.components.core.finalEquity === ix.finalEquity && cs.state.components.satellite.finalEquity === ts.finalEquity &&
        cs.trades === ix.trades + ts.trades && cs.winRatePct === null && cs.profitFactor === null &&
        cs.totalFees === r2(0.7 * ix.totalFees + 0.3 * ts.totalFees + cs.rebalanceCostTotal) && cs.totalTax === r2(0.7 * ix.totalTax + 0.3 * ts.totalTax) &&
        Math.abs((cs.state.corePct + cs.state.satellitePct) - 100) < 0.05;
      check('핵심+위성 70:30 — 매년 첫 거래일 70:30 리밸런싱 · 회전금액×0.015%×2 비용 차감 · 독립 재합성 최종 평가액·MDD·곡선 완전 일치 · 구성 = 기존 indexSwitch/trendSwing 그대로',
        csRebResult,
        { rebal: cs.rebalanceList, final: [cs.finalEquity, r2(V)], fees: [cs.totalFees, r2(0.7 * ix.totalFees + 0.3 * ts.totalFees + cs.rebalanceCostTotal)] });
      const csCurveStart = cs.equityCurve[0];
      check('핵심+위성 70:30 — 첫날 평가액 1,000,000원 · 초기 70:30 · benchmark는 같은 기간 KODEX 200 단순 보유와 동일 · 곡선 길이 = 구성 전략과 같음',
        csCurveStart.equity === 1000000 && csCurveStart.corePct === 70 && csCurveStart.satellitePct === 30 &&
        cs.equityCurve.length === ix.equityCurve.length && cs.equityCurve.length === ts.equityCurve.length &&
        JSON.stringify(cs.benchmark) === JSON.stringify(ix.benchmark) &&
        Math.abs(cs.benchmarkDiffPct - r2(cs.totalReturnPct - cs.benchmark.totalReturnPct)) < 0.02);
    }

    /* ── C. 볼린저·RSI·ADX 역추세 ── */
    check('역추세 진입/청산 규칙 함수 — 종가<하단 AND RSI<35 AND ADX<35 진입 · 종가≥중심 → 밴드중심회귀, RSI>60 → RSI과매수(중심 우선), 없으면 null',
      JS.meanReversionEntryOk(100, 105, 30, 34.9) === true &&
      JS.meanReversionEntryOk(100, 105, 35, 30) === false && JS.meanReversionEntryOk(100, 105, 30, 35) === false &&
      JS.meanReversionEntryOk(105, 105, 30, 30) === false && JS.meanReversionEntryOk(100, null, 30, 30) === false &&
      JS.meanReversionExitReason(110, 105, 50) === '밴드중심회귀' && JS.meanReversionExitReason(105, 105, 50) === '밴드중심회귀' &&
      JS.meanReversionExitReason(100, 105, 65) === 'RSI과매수' && JS.meanReversionExitReason(100, 105, 60) === null &&
      JS.meanReversionExitReason(110, 105, 65) === '밴드중심회귀' && JS.meanReversionExitReason(100, 105, 50) === null);
    function buildMeanRevFixture(N, dipStart, dropPct, dropDays) {
      const ds = tradingDates(N); const rnd = rng(12345); const bars = []; let p = 25000;
      for (let i = 0; i < N; i++) {
        let c;
        if (i < dipStart) c = p * (1 + (rnd() - 0.5) * 0.012);
        else if (i < dipStart + dropDays) c = p * (1 - dropPct);
        else c = p * 1.0012;
        const o = i > 0 ? bars[i - 1].close : c;
        const wu = 0.001 + rnd() * 0.004, wd = 0.001 + rnd() * 0.004;
        bars.push({ date: ds[i], open: r2(o), high: r2(Math.max(o, c) * (1 + wu)), low: r2(Math.min(o, c) * (1 - wd)), close: r2(c), volume: 1000000 });
        p = c;
      }
      return bars;
    }
    {
      const mrBars = buildMeanRevFixture(230, 180, 0.025, 2);
      const mrSeries = { '069500': { code: '069500', name: 'KODEX 200', bars: mrBars } };
      const mrBb = IND3.bollinger(mrBars.map(b => b.close), 20, 2);
      const mrRsi = IND3.rsi(mrBars, 14);
      const mrAdx = IND3.adx(mrBars, 14).adx;
      let mrSig = -1;
      for (let i = 175; i < 190; i++) if (mrBars[i].close < mrBb.lower[i] && mrRsi[i] < 35 && mrAdx[i] < 35) { mrSig = i; break; }
      const mrBt = JS.backtestMeanReversion(mrSeries, { backtestDays: 210 });
      const tr = mrBt.closedTrades[0];
      const entryBi = mrBars.findIndex(b => b.date === (tr && tr.entryDate));
      // 첫 종가 청산 신호일 — 종가 ≥ 중심 또는 RSI > 60
      let exitSig = -1;
      for (let i = entryBi; i < mrBars.length; i++) { if (mrBars[i].close >= mrBb.mid[i] || mrRsi[i] > 60) { exitSig = i; break; } }
      const expPx = mrBars[entryBi].open;
      const expQty = Math.floor(Math.min(1000000 - 100000, 1000000 * 0.9) / (expPx * 1.00015));
      check('역추세 진입 — 종가<BB하단 & RSI<35 & ADX<35인 날(' + (mrSig >= 0 ? mrBars[mrSig].date : '?') + ') 다음 거래일 시가 매수 · 가용 현금 90%(10만 원 유보) 정수 주수 · 증권거래세 0%',
        mrSig === 181 && mrBt.ok === true && mrBt.tradingDays === 210 && mrBt.trades === 1 && tr &&
        tr.entryDate === mrBars[mrSig + 1].date && Math.abs(tr.entryPrice - expPx) < 0.01 && tr.qty === expQty &&
        tr.costBasis === r2(expPx * expQty * 1.00015) && mrBt.totalTax === 0 && mrBt.totalFees > 0 && mrBt.equityCurve[0].equity === 1000000,
        { sig: mrSig, tr, expQty, expPx });
      check('역추세 청산 — 종가 ≥ BB 중심(SMA20) 회귀 신호 다음 거래일 시가 매도 · 사유 "밴드중심회귀" · 미래 참조 없음(신호일 다음 날 체결)',
        tr && exitSig > mrSig + 1 && tr.finalReason === '밴드중심회귀' && tr.exitDate === mrBars[exitSig + 1].date &&
        Math.abs(tr.exitPrice - mrBars[exitSig + 1].open) < 0.01 && mrBars[exitSig].close >= mrBb.mid[exitSig]);
      // -5% 손절 — 장중 저가 터치(그 가격), 갭 하락은 시가
      const stopBars = JSON.parse(JSON.stringify(mrBars));
      stopBars[183] = { date: stopBars[183].date, open: stopBars[183].open, high: r2(expPx * 1.01), low: r2(expPx * 0.94), close: r2(expPx * 0.96), volume: 1000000 };
      const stopBt = JS.backtestMeanReversion({ '069500': { code: '069500', name: 'KODEX 200', bars: stopBars } }, { backtestDays: 210 });
      const stopTr = stopBt.closedTrades.find(t => t.entryDate === stopBars[mrSig + 1].date);
      check('역추세 손절 -5% — 장중 저가가 진입가×0.95를 뚫으면 정확히 그 가격에 청산(수익률 약 -5.03%) · 사유 "손절"',
        stopTr && stopTr.finalReason === '손절' && stopTr.exitDate === stopBars[183].date &&
        Math.abs(stopTr.exitPrice - r2(expPx * 0.95)) < 0.01 && Math.abs(stopTr.pnlPct - (-5.03)) < 0.08 &&
        stopBars[183].low < stopTr.exitPrice && stopBars[183].open > stopTr.exitPrice,
        stopTr && { exitPrice: stopTr.exitPrice, exp: r2(expPx * 0.95), pnlPct: stopTr.pnlPct });
      const gapBars = JSON.parse(JSON.stringify(mrBars));
      gapBars[183] = { date: gapBars[183].date, open: r2(expPx * 0.93), high: r2(expPx * 0.94), low: r2(expPx * 0.92), close: r2(expPx * 0.925), volume: 1000000 };
      const gapBt = JS.backtestMeanReversion({ '069500': { code: '069500', name: 'KODEX 200', bars: gapBars } }, { backtestDays: 210 });
      const gapTr = gapBt.closedTrades.find(t => t.entryDate === gapBars[mrSig + 1].date);
      check('역추세 손절 갭 — 시가가 손절가보다 낮으면 시가 체결(수익률 약 -7.03%)',
        gapTr && gapTr.finalReason === '손절' && gapTr.exitDate === gapBars[183].date &&
        Math.abs(gapTr.exitPrice - r2(expPx * 0.93)) < 0.01 && Math.abs(gapTr.pnlPct - (-7.03)) < 0.08,
        gapTr && { exitPrice: gapTr.exitPrice, pnlPct: gapTr.pnlPct });
      // ADX ≥ 35 강한 폭락장 칼날 회피 — 조건(종가<하단·RSI<35)은 있으나 ADX≥35라 매매 0
      {
        const N = 220, ds = tradingDates(N), bars = []; let p = 30000;
        for (let i = 0; i < N; i++) { p = p * (i < 30 ? 1.0005 : 0.993); const c = r2(p), o = i > 0 ? bars[i - 1].close : c; bars.push({ date: ds[i], open: r2(o), high: r2(Math.max(o, c) * 1.006), low: r2(Math.min(o, c) * 0.994), close: c, volume: 1000000 }); }
        const bb2 = IND3.bollinger(bars.map(b => b.close), 20, 2), rsi2 = IND3.rsi(bars, 14), adx2 = IND3.adx(bars, 14).adx;
        let raw = 0, filtered = 0;
        for (let i = 30; i < N; i++) { if (bars[i].close < bb2.lower[i] && rsi2[i] < 35) { raw++; if (adx2[i] >= 35) filtered++; } }
        const bt2 = JS.backtestMeanReversion({ '069500': { code: '069500', name: 'KODEX 200', bars } }, { backtestDays: 210 });
        check('역추세 ADX 필터 — 강한 폭락장(ADX ≥ 35)에서는 종가<하단·RSI<35여도 매수하지 않음(칼날 회피) · 매매 0회',
          raw > 0 && filtered === raw && bt2.ok === true && bt2.trades === 0 && bt2.finalEquity === 1000000,
          { raw, filtered, trades: bt2.trades });
      }
      // 미래 참조 금지 — 기준일 이후 봉을 2배로 바꿔도 그때까지 곡선·거래 동일
      const mrCut = 182, mrCutDate = mrBars[mrCut].date;
      const mrFutBars = mrBars.map((b, i) => i > mrCut ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2 } : b);
      const mrFut = JS.backtestMeanReversion({ '069500': { code: '069500', name: 'KODEX 200', bars: mrFutBars } }, { backtestDays: 210 });
      const mrCutLen = mrBt.equityCurve.findIndex(p => p.date === mrCutDate) + 1;
      check('역추세 미래 참조 금지 — 기준일(' + mrCutDate + ') 이후 봉을 2배로 바꿔도 그때까지 자산 곡선 완전 동일',
        mrCutLen > 0 && JSON.stringify(mrFut.equityCurve.slice(0, mrCutLen)) === JSON.stringify(mrBt.equityCurve.slice(0, mrCutLen)),
        { cut: mrCutDate, len: mrCutLen });
    }

    /* ── D. 터틀·슈퍼트렌드·ADX 추세추종 ── */
    {
      const sampleBars = buildSmoothBars({ n: 175 });
      check('터틀/ADX 규칙 함수 — 20일 고가 돌파 & ST 상승 & ADX≥20 진입 · 종가<10일 저가 → 10일저가이탈, ST 하락 → ST하락, 둘 다 → ST하락·10일저가 · priorLow는 오늘 제외 직전 10봉 최저',
        JS.turtleEntryOk(110, 105, 1, 25) === true && JS.turtleEntryOk(110, 105, 1, 19.99) === false &&
        JS.turtleEntryOk(110, 105, -1, 25) === false && JS.turtleEntryOk(104.99, 105, 1, 25) === false && JS.turtleEntryOk(110, null, 1, 25) === false &&
        JS.turtleExitReason(90, 95, 1) === '10일저가이탈' && JS.turtleExitReason(110, 105, -1) === 'ST하락' &&
        JS.turtleExitReason(90, 95, -1) === 'ST하락·10일저가' && JS.turtleExitReason(110, 105, 1) === null &&
        JS.priorLow(sampleBars, 150, 10) === Math.min(...sampleBars.slice(140, 150).map(b => b.low)) && JS.priorLow(sampleBars, 5, 10) === null);

      function buildTurtleBars(N, startIdx) {
        const ds = tradingDates(N); const closes = []; let p = 25000;
        for (let i = 0; i < N; i++) {
          if (i < startIdx) p = p * (1 + 0.001 * Math.sin(i / 3));
          else if (i < startIdx + 30) p = p * 1.012;
          else if (i < startIdx + 45) p = p * 0.975;
          else p = p * 1.0005;
          closes.push(r2(p));
        }
        return ds.map((date, i) => { const c = closes[i], o = i > 0 ? closes[i - 1] : c; return { date, open: r2(o), high: r2(Math.max(o, c) * 1.006), low: r2(Math.min(o, c) * 0.994), close: c, volume: 1000000 }; });
      }
      const tuBars = buildTurtleBars(220, 100);
      const tuUs = tuBars.map(b => ({ date: b.date, open: r2(b.open * 1.1), high: r2(b.high * 1.1), low: r2(b.low * 1.1), close: r2(b.close * 1.1), volume: 1000000 }));
      const tuSeries = { '069500': { code: '069500', name: 'KODEX 200', bars: tuBars }, '133690': { code: '133690', name: 'TIGER 미국나스닥100', bars: tuUs } };
      const tuBt = JS.backtestTurtleAdx(tuSeries, { backtestDays: 200 });
      const tuSt = IND3.supertrend(tuBars, 10, 3), tuAdx = IND3.adx(tuBars, 14).adx;
      check('터틀/ADX — 슬롯별 독립 진입/청산: 두 ETF 모두 45% 슬롯(비용 ≤ 450,000원)으로 다음 거래일 시가 매수 → SuperTrend 하락 전환 다음 시가 매도 · 총 거래 2건 · ETF 거래세 0%',
        tuBt.ok === true && tuBt.tradingDays === 200 && tuBt.trades === 2 && tuBt.closedTrades.length === 2 &&
        tuBt.closedTrades.every(t => t.finalReason === 'ST하락' && t.tax === 0 && t.costBasis <= 450000 + 1e-6 && t.costBasis > 450000 - t.entryPrice &&
          t.qty === Math.floor(450000 / (t.entryPrice * 1.00015))) &&
        tuBt.closedTrades.some(t => t.code === '069500') && tuBt.closedTrades.some(t => t.code === '133690') &&
        tuBt.totalTax === 0 && tuBt.totalFees > 0 && tuBt.openPositions.length === 0 &&
        tuBt.equityCurve.every(p => p.cash >= 99999 && p.positions <= 2) &&
        Math.abs(tuBt.totalReturnPct - r2((tuBt.finalEquity / 1000000 - 1) * 100)) < 0.02,
        { trades: tuBt.closedTrades.map(t => [t.code, t.entryDate, t.exitDate, t.entryPrice, t.costBasis, t.finalReason]) });
      check('터틀/ADX 진입·청산 조건 — 모든 거래가 [전일 종가 > 직전 20일 고가 & SuperTrend 상승 & ADX≥20] 다음 시가 진입, [전일 SuperTrend 하락 또는 종가 < 직전 10일 저가] 다음 시가 청산(미래 참조 없음)',
        tuBt.closedTrades.every(t => {
          const bars = t.code === '069500' ? tuBars : tuUs;
          const st = IND3.supertrend(bars, 10, 3), adx = IND3.adx(bars, 14).adx;
          const ei = bars.findIndex(b => b.date === t.entryDate), xi = bars.findIndex(b => b.date === t.exitDate);
          if (ei < 21 || xi < 1) return false;
          const sig = ei - 1, xs = xi - 1;
          const ph = JS.priorHigh(bars, sig, 20), pl = JS.priorLow(bars, xs, 10);
          return ph != null && bars[sig].close > ph && st.dir[sig] === 1 && adx[sig] >= 20 &&
            Math.abs(t.entryPrice - bars[ei].open) < 0.01 && Math.abs(t.exitPrice - bars[xi].open) < 0.01 &&
            (st.dir[xs] === -1 || (pl != null && bars[xs].close < pl));
        }),
        tuBt.closedTrades);
      // 미래 참조 금지
      const tuCut = 120, tuCutDate = tuBars[tuCut].date;
      const tuFutSeries = {
        '069500': { ...tuSeries['069500'], bars: tuBars.map((b, i) => i > tuCut ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2 } : b) },
        '133690': { ...tuSeries['133690'], bars: tuUs.map((b, i) => i > tuCut ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2 } : b) },
      };
      const tuFut = JS.backtestTurtleAdx(tuFutSeries, { backtestDays: 200 });
      const tuCutLen = tuBt.equityCurve.findIndex(p => p.date === tuCutDate) + 1;
      check('터틀/ADX 미래 참조 금지 — 기준일(' + tuCutDate + ') 이후 봉을 2배로 바꿔도 그때까지 자산 곡선이 완전 동일',
        tuCutLen > 0 && JSON.stringify(tuFut.equityCurve.slice(0, tuCutLen)) === JSON.stringify(tuBt.equityCurve.slice(0, tuCutLen)),
        { cut: tuCutDate, len: tuCutLen });
    }

    /* ── E. 연도별 수익률 8키 확장 — 기존 4키 수치 완전 보존 ── */
    {
      const yDates = tradingDates(300);
      const mkE = daily => yDates.map((d, i) => ({ date: d, equity: r2(1000000 * Math.pow(1 + daily, i)) }));
      const base4 = JS.computeYearlyReturns(yDates, { v1: mkE(0.0005), trendSwing: mkE(0.0003), indexSwitch: mkE(0.0004), benchmark: mkE(0.0002) }, 1000000);
      const all8 = JS.computeYearlyReturns(yDates, { v1: mkE(0.0005), trendSwing: mkE(0.0003), indexSwitch: mkE(0.0004), dualMomentum: mkE(0.0010), coreSatellite: mkE(0.0006), meanReversion: mkE(-0.0003), turtleAdx: mkE(0.0007), benchmark: mkE(0.0002) }, 1000000);
      check('computeYearlyReturns 8키 확장 — 기존 4키(v1·trendSwing·indexSwitch·benchmark) 연도별 수익률·diff 완전 동일 · 신규 4키 추가 · 1위는 8키 중 최고(듀얼 모멘텀)',
        base4.ok === true && all8.ok === true && base4.rows.length === all8.rows.length &&
        all8.rows.every((r, i) => ['v1', 'trendSwing', 'indexSwitch', 'benchmark'].every(k => r.returns[k] === base4.rows[i].returns[k] && r.diffs[k] === base4.rows[i].diffs[k]) &&
          ['dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx'].every(k => typeof r.returns[k] === 'number') && r.winner === 'dualMomentum') &&
        Object.keys(all8.strategies).length === 8,
        all8.rows.map(r => ({ y: r.year, w: r.winner, dm: r.returns.dualMomentum })));
    }
  }

  /* ══════════════ 9. 서버 기동 + GET /jelly.html · GET /api/jelly-plan ══════════════ */
  console.log('\n[9] 서버 기동 + GET /jelly.html · GET /api/jelly-plan (mock 일봉)');

  const WATCHLIST = {
    updatedAt: '2026-12-19T00:00:00.000Z',
    categories: [
      { id: 'semiconductor', name: '반도체', stocks: [{ code: '005930', name: '삼성전자' }, { code: '000660', name: 'SK하이닉스' }, { code: '207940', name: '삼성바이오로직스' }] },
    ],
  };
  fs.writeFileSync(process.env.WATCHLIST_FILE, JSON.stringify(WATCHLIST));
  fs.writeFileSync(process.env.INTRADAY_STATE_FILE, JSON.stringify({ version: 1 }));

  const realFetch = globalThis.fetch;
  const MOCK_BARS = {
    '000950': padHistory(buildCandidateBars(), 720),
    '000660': padHistory(buildSmoothBars({ n: 420, start: 1200000, rate: 1.0002 }), 720),
    '069500': padHistory(buildSmoothBars({ n: 420, start: 25000, rate: 1.0006 }), 720),
    '005930': padHistory(buildDipStopBars({ volFrom: 150 - 16 }), 720),
  };
  function mockBarsFor(code, wantLong) {
    if (wantLong) {
      // 전체 10년(2,700봉) mock — 완만한 상승 + 40봉마다 급락·반등(3전략 모두 매매)
      const base = LONG_MOCK_BARS || (LONG_MOCK_BARS = buildPeriodBars(2700));
      if (code === '069500') return base.map(b => ({ date: b.date, open: r2(b.open * 0.05), high: r2(b.high * 0.05), low: r2(b.low * 0.05), close: r2(b.close * 0.05), volume: 1000000 }));
      // v3 신규 ETF 픽스처 — 자산마다 추세가 달라 듀얼 모멘텀 교체·터틀 돌파가 실제로 일어난다.
      if (code === '133690') { let pUs = 10000; return base.map((b, i) => { const up = (i % 220) < 140; const o = pUs; pUs *= up ? 1.004 : 0.996; const c = r2(pUs); return { date: b.date, open: r2(o), high: r2(Math.max(o, c) * 1.002), low: r2(Math.min(o, c) * 0.998), close: c, volume: 1000000 }; }); }
      if (code === '132030') return base.map((b, i) => { const m = 0.9 + 0.5 * Math.sin(i / 240 + 1.1) + 0.00004 * i; return { date: b.date, open: r2(b.open * m), high: r2(b.high * m), low: r2(b.low * m), close: r2(b.close * m), volume: 1000000 }; });
      if (code === '153130') return base.map((b, i) => { const c = r2(100000 * Math.pow(1.00012, i)); return { date: b.date, open: c, high: r2(c * 1.0003), low: r2(c * 0.9997), close: c, volume: 1000000 }; });
      const k = parseInt(code.slice(-3), 10) % 5;
      const scale = 0.8 + k * 0.1;
      if (scale === 1) return base;
      return base.map(b => ({ date: b.date, open: r2(b.open * scale), high: r2(b.high * scale), low: r2(b.low * scale), close: r2(b.close * scale), volume: 1000000 }));
    }
    if (MOCK_BARS[code]) return MOCK_BARS[code];
    // 나머지 종목: 코드별로 살짝 다른 가격대의 완만한 상승(신호 없음) — 720거래일로 채워 직전 1년·전체 2년·워밍업까지 커버
    const start = 20000 + (parseInt(code.slice(-3), 10) % 40) * 1000;
    return padHistory(buildSmoothBars({ start, rate: 1.0009 }), 720);
  }
  let LONG_MOCK_BARS = null;
  function chartApiText(code, wantLong) {
    const bars = mockBarsFor(code, wantLong);
    const lines = ["[['날짜', '시가', '고가', '저가', '종가', '거래량', '외국인소진율']"];
    for (const b of bars) lines.push(`["${b.date.replace(/-/g, '')}", ${b.open}, ${b.high}, ${b.low}, ${b.close}, ${b.volume}, 45.61]`);
    lines.push(']');
    return lines.join('\n');
  }

  const calls = { chart: 0, byCode: {}, urls: [], longChart: 0, longByCode: {}, longUrls: [] };
  let activeUp = 0, maxUpActive = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.urls.push(u);
    if (u.includes('api.finance.naver.com/siseJson.naver')) {
      calls.chart++;
      const code = (u.match(/[?&]symbol=(\d{6})/) || [])[1] || '';
      calls.byCode[code] = (calls.byCode[code] || 0) + 1;
      const st = (u.match(/[?&]startTime=(\d{8})/) || [])[1] || '';
      const et = (u.match(/[?&]endTime=(\d{8})/) || [])[1] || '';
      let spanDays = 0;
      if (st.length === 8 && et.length === 8) {
        const ms = Date.parse(et.slice(0, 4) + '-' + et.slice(4, 6) + '-' + et.slice(6, 8)) - Date.parse(st.slice(0, 4) + '-' + st.slice(4, 6) + '-' + st.slice(6, 8));
        spanDays = Math.round(ms / 86400000);
      }
      const wantLong = spanDays > 2000;
      if (wantLong) { calls.longChart++; calls.longByCode[code] = (calls.longByCode[code] || 0) + 1; calls.longUrls.push(u); }
      activeUp++; maxUpActive = Math.max(maxUpActive, activeUp);
      await sleep(8);
      activeUp--;
      return textRes(200, chartApiText(code, wantLong));
    }
    throw new Error('unexpected upstream fetch: ' + u);
  };

  const server = require('./server.js');
  const base = 'http://127.0.0.1:' + process.env.PORT;
  async function http(method, p, headers, opts) {
    const h = Object.assign({}, headers || {});
    if (!(opts && opts.noAuth) && !h.Authorization) h.Authorization = 'Basic ' + Buffer.from(process.env.STATS_USER + ':' + process.env.STATS_PASS).toString('base64');
    const r = await realFetch(base + p, { method, headers: h });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, headers: r.headers };
  }
  async function waitReady() {
    for (let i = 0; i < 100; i++) {
      try { const r = await realFetch(base + '/api/health'); if (r.ok) return true; } catch {}
      await sleep(50);
    }
    return false;
  }
  const ready = await waitReady();
  check('테스트 서버 기동', ready === true);
  if (!ready) throw new Error('server did not start');

  {
    const page = await http('GET', '/jelly.html');
    check('GET /jelly.html — 공개 200 HTML · no-store · 공통 셸 · 주문표·자산 곡선 요소',
      page.status === 200 && /text\/html/.test(page.headers.get('content-type') || '') && /no-store/.test(page.headers.get('cache-control') || '') &&
      page.text.includes('data-shell-active="jelly"') && page.text.includes('id="equityChart"') && page.text.includes('id="orderList"'));
    const js = await http('GET', '/jelly-strategy.js');
    check('GET /jelly-strategy.js — 브라우저용 공용 전략 모듈 200 · root.JellyStrategy UMD',
      js.status === 200 && js.text.includes('root.JellyStrategy = mod') && js.text.includes('backtestJellyPortfolio'));

    const health = await http('GET', '/api/health');
    check('GET /api/health — jellyTab·jellyPlan·jellyV2 기능 표식 true · BUILD에 젤리 포함',
      health.json && health.json.features.jellyTab === true && health.json.features.jellyPlan === true &&
      health.json.features.jellyV2 === true && /젤리/.test(health.json.build || ''));
    check('GET /api/health — jellyPeriods · jelly10y 표식 true · BUILD에 기간·v2·10년 포함',
      health.json && health.json.features.jellyPeriods === true && health.json.features.jelly10y === true &&
      /기간/.test(health.json.build || '') && /v2/.test(health.json.build || '') && /10년/.test(health.json.build || ''));

    // jelly 우주 = 대표 21 + 관심종목 추가 207940 + 벤치마크 069500 = 23
    calls.chart = 0; calls.byCode = {}; calls.urls = []; maxUpActive = 0;
    const first = await http('GET', '/api/jelly-plan');
    const j = first.json;
    check('GET /api/jelly-plan — 200 · ok true · cached false · asOf 2026-12-18',
      first.status === 200 && j && j.ok === true && j.cached === false && j.asOf === '2026-12-18' && /no-store/.test(first.headers.get('cache-control') || ''),
      { status: first.status, ok: j && j.ok, cached: j && j.cached });
    check('면책 문구 — 응답 disclaimer가 "실제 주문이 아닌 … 미래 수익을 보장하지 않습니다." 문구 포함',
      j.disclaimer === '실제 주문이 아닌 가상 100만 원 전략 시뮬레이션·참고용 백테스트이며 미래 수익을 보장하지 않습니다.' &&
      j.backtest.disclaimer === j.disclaimer && j.plan.disclaimer === j.disclaimer);
    check('strategy 메타 — 초기 자금 1,000,000원 · 수수료 buyPct 0.015 / sellPct 0.015 / taxPct 0.15 · 왕복 0.18% · 규칙 포함',
      j.strategy.initialCapital === 1000000 && j.strategy.fees.buyPct === 0.015 && j.strategy.fees.sellPct === 0.015 &&
      j.strategy.fees.taxPct === 0.15 && j.strategy.roundTripCostPct === 0.18 && j.strategy.rules.maxUnitPrice === 200000);
    const bt = j.backtest;
    check('backtest 구조 — 기간·250거래일 이하·평가액·수익률·MDD·거래 횟수·승률·손익비·수수료·세금',
      typeof bt.startDate === 'string' && bt.endDate === '2026-12-18' && bt.tradingDays >= 240 && bt.tradingDays <= 250 &&
      typeof bt.finalEquity === 'number' && typeof bt.totalReturnPct === 'number' && typeof bt.mddPct === 'number' && bt.mddPct <= 0 &&
      typeof bt.trades === 'number' && bt.trades === bt.closedTrades.length && typeof bt.winRatePct === 'number' &&
      typeof bt.profitFactor === 'number' && typeof bt.totalFees === 'number' && bt.totalTax > 0,
      { days: bt.tradingDays, trades: bt.trades, final: bt.finalEquity, ret: bt.totalReturnPct });
    check('backtest.equityCurve — 250개 안팎의 {date, equity, cash, invested, drawdownPct, benchmark} 시계열',
      Array.isArray(bt.equityCurve) && bt.equityCurve.length === bt.tradingDays &&
      bt.equityCurve.every(p => p.date && typeof p.equity === 'number' && typeof p.cash === 'number' && typeof p.invested === 'number' && typeof p.drawdownPct === 'number' && typeof p.benchmark === 'number'));
    check('backtest.tradeLog — 최근 30건 이하, 손절·1차익절 등 사유 포함 · 벤치마크 KODEX 200 단순 보유 비교치',
      Array.isArray(bt.tradeLog) && bt.tradeLog.length <= 30 && bt.tradeLog.length > 0 &&
      bt.tradeLog.some(t => t.reason === '손절') &&
      bt.benchmark && bt.benchmark.code === '069500' && bt.benchmark.name === 'KODEX 200' && bt.benchmark.source === 'kodex200' &&
      typeof bt.benchmark.totalReturnPct === 'number' && typeof bt.benchmarkDiffPct === 'number',
      { log: bt.tradeLog.length, bm: bt.benchmark && bt.benchmark.totalReturnPct });
    const plan = j.plan;
    check('plan — asOf·다음 거래일 안내·자금 배분(60/30/10)·현재 가상 포트폴리오 상태',
      plan.asOf === '2026-12-18' && /다음 거래일/.test(plan.nextSessionNote) &&
      plan.budget.total === 1000000 && plan.budget.engineA === 600000 && plan.budget.standby === 300000 && plan.budget.reserveCash === 100000 &&
      plan.portfolio.maxPositions === 3 && typeof plan.portfolio.cash === 'number' && typeof plan.portfolio.freeSlots === 'number' && Array.isArray(plan.portfolio.positions));
    const o = plan.orders[0];
    check('plan.orders — 마지막 봉 신호 종목(000950 전방)의 권장 수량·투입금액·손절가·1차/2차 익절가·진입 근거 배지',
      plan.orders.length === 1 && o && o.code === '000950' && o.name === '전방' && o.qty >= 1 && o.amount > 0 && o.amount <= 200000 &&
      o.stopPrice < o.price && o.tp1Price > o.price && o.tp2Price > o.tp1Price && Array.isArray(o.reasons) && o.reasons.some(r => /RSI/.test(r)) && typeof o.trend === 'string',
      o);
    check('plan.excluded — 고가주(SK하이닉스 000660) 자동 제외 + 사유 · plan.screened에 나머지 점검 종목',
      plan.excluded.some(e => e.code === '000660' && e.price > 200000 && /200,000원 필터/.test(e.reason)) &&
      Array.isArray(plan.screened) && plan.screened.length > 0 && plan.screened.every(s => s.code && s.name && typeof s.price === 'number' && s.status));
    check('plan.orders의 가격 — 마지막 봉 종가 기준 · nextSessionNote에 시가 체결 가정 명시',
      o && Math.abs(o.price - 80043.24) < 1 && /시가/.test(plan.nextSessionNote), o && o.price);

    // ── v2 strategies 응답 — 기존 필드 유지 + v1/trendSwing/indexSwitch 공통 형식 ──
    const stg = j.strategies;
    check('strategies — v1 · trendSwing · indexSwitch 3키 모두 존재 · 각각 summary·curve·trades(≤30)·positions·nextDay·ruleText',
      stg && stg.v1 && stg.trendSwing && stg.indexSwitch &&
      ['v1', 'trendSwing', 'indexSwitch'].every(k => {
        const s = stg[k];
        return s && s.summary && Array.isArray(s.curve) && s.curve.length === bt.equityCurve.length &&
          Array.isArray(s.trades) && s.trades.length <= 30 && Array.isArray(s.positions) && s.nextDay &&
          Array.isArray(s.ruleText) && s.ruleText.length >= 4 && typeof s.summary.feesTax === 'number';
      }), { keys: Object.keys(stg || {}) });
    check('strategies.v1 — 기존 backtest·plan과 동일(하위 호환) · curve는 equityCurve와 같은 날짜·평가액',
      stg.v1.summary.finalEquity === bt.finalEquity && stg.v1.summary.totalReturnPct === bt.totalReturnPct &&
      stg.v1.summary.mddPct === bt.mddPct && stg.v1.summary.trades === bt.trades &&
      stg.v1.summary.feesTax === r2(bt.totalFees + bt.totalTax) &&
      JSON.stringify(stg.v1.curve.map(p => p.equity)) === JSON.stringify(bt.equityCurve.map(p => p.equity)) &&
      stg.v1.nextDay.asOf === '2026-12-18' && stg.v1.trades.length === bt.tradeLog.length);
    const tsS = stg.trendSwing.summary, tsN = stg.trendSwing.nextDay;
    check('strategies.trendSwing — 같은 기간·같은 250거래일 · 초기 1,000,000 · 수익률=평가액/초기−1 · MDD≤0 · 벤치마크 대비 일치',
      tsS.startDate === bt.startDate && tsS.endDate === '2026-12-18' && tsS.tradingDays === bt.tradingDays &&
      tsS.initialCapital === 1000000 && Math.abs(tsS.totalReturnPct - r2((tsS.finalEquity / 1000000 - 1) * 100)) < 0.02 &&
      tsS.mddPct <= 0 && tsS.feesTax === r2(tsS.totalFees + tsS.totalTax) &&
      Math.abs(tsS.benchmarkDiffPct - r2(tsS.totalReturnPct - bt.benchmark.totalReturnPct)) < 0.02 &&
      tsN.asOf === '2026-12-18' && Array.isArray(tsN.orders) && tsN.budget.investCap === 900000 &&
      tsN.budget.perSlotBudget === 300000 && tsN.budget.reserveCash === 100000,
      { ret: tsS.totalReturnPct, final: tsS.finalEquity, mmd: tsS.mddPct, trades: tsS.trades, orders: tsN.orders.length });
    const ixS = stg.indexSwitch.summary, ixN = stg.indexSwitch.nextDay;
    check('strategies.indexSwitch — 같은 기간 · ETF 증권거래세 0%(총세금 0) · 수수료만 반영 · signal/action · tax-free 일지',
      ixS.startDate === bt.startDate && ixS.endDate === '2026-12-18' && ixS.tradingDays === bt.tradingDays &&
      ixS.initialCapital === 1000000 && ixS.totalTax === 0 && ixS.totalFees > 0 &&
      Math.abs(ixS.totalReturnPct - r2((ixS.finalEquity / 1000000 - 1) * 100)) < 0.02 &&
      ixN && ['ON', 'OFF', null].includes(ixN.signal) && typeof ixN.action === 'string' &&
      Array.isArray(ixN.orders) && Array.isArray(ixN.exitOrders) && typeof ixN.close === 'number' && typeof ixN.sma60 === 'number' &&
      (stg.indexSwitch.trades.length === 0 || stg.indexSwitch.trades.every(t => !('tax' in t) || t.tax == null || t.tax === 0)),
      { tax: ixS.totalTax, fees: ixS.totalFees, signal: ixN && ixN.signal, action: ixN && ixN.action });
    check('benchmark — 기존 KODEX 200 단순 보유 그대로(변경 없음) · 세 전략 benchmarkDiffPct의 기준',
      bt.benchmark.code === '069500' && bt.benchmark.name === 'KODEX 200' && bt.benchmark.source === 'kodex200' &&
      bt.benchmark.curve.length === bt.equityCurve.length &&
      Math.abs(stg.trendSwing.summary.benchmarkDiffPct - r2(stg.trendSwing.summary.totalReturnPct - bt.benchmark.totalReturnPct)) < 0.02);
    check('업스트림 일봉 조회 — 유니버스+관심종목 추가분+벤치마크(23종목) 각 1회 · 동시성 4 제한 · 네이버 차트 API만 호출(주문 API 없음)',
      calls.chart === 23 && Object.keys(calls.byCode).length === 23 && calls.byCode['069500'] === 1 && calls.byCode['000950'] === 1 && calls.byCode['207940'] === 1 &&
      maxUpActive <= 4 && calls.urls.every(u => u.includes('api.finance.naver.com/siseJson.naver')),
      { chart: calls.chart, codes: Object.keys(calls.byCode).length, maxActive: maxUpActive });

    // ── 기간 선택(기본 recent1y · 직전 1년 prev1y · 전체 2년 2y) — 같은 720봉 캐시에서 잘라 계산, 업스트림 추가 호출 없음 ──
    const dAll = tradingDates(720);
    check('기간 메타 — fetchBars 720 · period recent1y · periodRange ' + dAll[470] + '~' + dAll[719] + ' · warmupBars 470 · availablePeriods 3개(최근 1년·직전 1년·전체 2년)',
      j.meta.fetchBars === 720 && j.period === 'recent1y' && j.periodLabel === '최근 1년' &&
      j.periodRange && j.periodRange.startDate === dAll[470] && j.periodRange.endDate === dAll[719] && j.periodRange.tradingDays === 250 &&
      j.meta.warmupBars === 470 && j.meta.periodOffset === 0 && j.meta.periodDays === 250 &&
      Array.isArray(j.availablePeriods) && j.availablePeriods.length === 3 &&
      j.availablePeriods.map(p => p.key).join(',') === 'recent1y,prev1y,2y' &&
      j.availablePeriods.every(p => p.ok === true && p.label && p.startDate && p.endDate && p.tradingDays > 0),
      { range: j.periodRange, meta: j.meta && { fetchBars: j.meta.fetchBars, warmupBars: j.meta.warmupBars }, periods: j.availablePeriods });

    const prevRes = await http('GET', '/api/jelly-plan?period=prev1y');
    const pj = prevRes.json || {};
    check('GET /api/jelly-plan?period=prev1y — 200 · 직전 1년 ' + dAll[220] + '~' + dAll[469] + ' · 250거래일 · warmup 220 · 캐시 재사용(업스트림 추가 호출 없음)',
      prevRes.status === 200 && pj.ok === true && pj.period === 'prev1y' && pj.periodLabel === '직전 1년' && pj.cached === true &&
      pj.periodRange && pj.periodRange.startDate === dAll[220] && pj.periodRange.endDate === dAll[469] && pj.periodRange.tradingDays === 250 &&
      pj.backtest.startDate === dAll[220] && pj.backtest.endDate === dAll[469] && pj.backtest.tradingDays === 250 &&
      pj.meta.warmupBars === 220 && pj.meta.periodOffset === 250 && pj.meta.backtestDays === 250 && calls.chart === 23,
      { status: prevRes.status, range: pj.periodRange, meta: pj.meta && { w: pj.meta.warmupBars, off: pj.meta.periodOffset }, chart: calls.chart });
    check('prev1y 경계 — 끝(' + dAll[469] + ')은 최근 1년 시작일(' + dAll[470] + ')의 직전 거래일 · 겹침 없음 · 기간 날짜가 최근 1년과 다름',
      pj.periodRange && pj.periodRange.endDate < j.periodRange.startDate && dAll[469] === pj.periodRange.endDate && dAll[470] === j.periodRange.startDate &&
      pj.periodRange.tradingDays === j.periodRange.tradingDays);
    check('prev1y 다음 거래일 주문표 없음 — plan null · nextDayAvailable false · 안내 문구 "과거 검증 구간(YYYY~YYYY) — 다음 거래일 주문표는 최근 1년 기준" · 세 전략 nextDay null',
      pj.nextDayAvailable === false && pj.plan === null &&
      /^과거 검증 구간\(\d{4}~\d{4}\) — 다음 거래일 주문표는 최근 1년 기준$/.test(pj.nextDayNote || '') &&
      ['v1', 'trendSwing', 'indexSwitch'].every(k => pj.strategies && pj.strategies[k] && pj.strategies[k].nextDay === null &&
        pj.strategies[k].summary && pj.strategies[k].curve.length === 250),
      { note: pj.nextDayNote, plan: pj.plan && pj.plan.asOf });
    check('prev1y 초기 자본 1,000,000원 리셋 · 세 전략 첫날 평가액 1,000,000원 · 수익률=평가액/1,000,000−1 · 벤치마크도 직전 1년 구간',
      pj.strategies && ['v1', 'trendSwing', 'indexSwitch'].every(k => {
        const s = pj.strategies[k].summary;
        return s.initialCapital === 1000000 && pj.strategies[k].curve[0].equity === 1000000 &&
          Math.abs(s.totalReturnPct - r2((s.finalEquity / 1000000 - 1) * 100)) < 0.02 && s.tradingDays === 250 && s.startDate === dAll[220] && s.endDate === dAll[469];
      }) && pj.backtest.initialCapital === 1000000 && pj.backtest.equityCurve[0].equity === 1000000 &&
      pj.backtest.benchmark.finalEquity > 0 &&
      Math.abs(pj.backtest.benchmark.totalReturnPct - r2((pj.backtest.benchmark.finalEquity / 1000000 - 1) * 100)) < 0.02,
      pj.strategies && { v1: pj.strategies.v1.summary.finalEquity, ts: pj.strategies.trendSwing.summary.finalEquity, ix: pj.strategies.indexSwitch.summary.finalEquity, bm: pj.backtest.benchmark.finalEquity });

    const twoRes = await http('GET', '/api/jelly-plan?period=2y');
    const tj = twoRes.json || {};
    check('GET /api/jelly-plan?period=2y — 200 · 전체 2년 500거래일 ' + dAll[220] + '~' + dAll[719] + ' · warmup 220 · 직전 1년 시작일과 같은 날 시작 · 최신 봉 포함 · 캐시 재사용',
      twoRes.status === 200 && tj.ok === true && tj.period === '2y' && tj.periodLabel === '전체 2년' && tj.cached === true &&
      tj.periodRange && tj.periodRange.startDate === dAll[220] && tj.periodRange.endDate === dAll[719] && tj.periodRange.tradingDays === 500 &&
      tj.backtest.tradingDays === 500 && tj.meta.warmupBars === 220 && tj.meta.backtestDays === 500 &&
      tj.periodRange.startDate === pj.periodRange.startDate && tj.periodRange.endDate === j.periodRange.endDate && calls.chart === 23,
      { status: twoRes.status, range: tj.periodRange, meta: tj.meta && { w: tj.meta.warmupBars, days: tj.meta.backtestDays }, chart: calls.chart });
    check('2y 다음 거래일 주문표 있음 — nextDayAvailable true · plan.asOf 2026-12-18 · 세 전략 nextDay 존재 · 2년 곡선 500개 · 직전 1년+최근 1년 연속',
      tj.nextDayAvailable === true && tj.nextDayNote === null && tj.plan && tj.plan.asOf === '2026-12-18' &&
      tj.strategies && ['v1', 'trendSwing', 'indexSwitch'].every(k => tj.strategies[k] && tj.strategies[k].nextDay && tj.strategies[k].curve.length === 500 &&
        tj.strategies[k].summary.initialCapital === 1000000 && tj.strategies[k].curve[0].equity === 1000000) &&
      tj.strategies.v1.curve[249].date === pj.periodRange.endDate && tj.strategies.v1.curve[250].date === j.periodRange.startDate &&
      JSON.stringify(tj.strategies.v1.curve.slice(0, 250).map(x => x.date)) === JSON.stringify(pj.strategies.v1.curve.map(x => x.date)),
      { planAsOf: tj.plan && tj.plan.asOf, boundary: [tj.strategies && tj.strategies.v1.curve[249].date, tj.strategies && tj.strategies.v1.curve[250].date] });

    const recRes = await http('GET', '/api/jelly-plan?period=recent1y');
    const rj = recRes.json || {};
    check('?period=recent1y — 기본 응답(period 없음)과 완전히 동일 · 최근 1년 4전략 결과 보존 · 캐시 재사용 · 업스트림 추가 호출 없음',
      recRes.status === 200 && rj.period === 'recent1y' && rj.cached === true && rj.asOf === '2026-12-18' &&
      JSON.stringify(rj.strategies.v1.summary) === JSON.stringify(j.strategies.v1.summary) &&
      JSON.stringify(rj.strategies.trendSwing.summary) === JSON.stringify(j.strategies.trendSwing.summary) &&
      JSON.stringify(rj.strategies.indexSwitch.summary) === JSON.stringify(j.strategies.indexSwitch.summary) &&
      JSON.stringify(rj.backtest.benchmark) === JSON.stringify(j.backtest.benchmark) && calls.chart === 23,
      { chart: calls.chart, v1: rj.strategies && rj.strategies.v1.summary.finalEquity });

    const badPeriod = await http('GET', '/api/jelly-plan?period=3y');
    check('지원하지 않는 period — 400 · error 안내 · availablePeriods(recent1y·prev1y·2y·10y 4개) 반환 · 업스트림 호출 없음',
      badPeriod.status === 400 && badPeriod.json && badPeriod.json.ok === false && /지원하지 않는 period/.test(badPeriod.json.error || '') &&
      Array.isArray(badPeriod.json.availablePeriods) && badPeriod.json.availablePeriods.length === 4 &&
      badPeriod.json.availablePeriods.map(p => p.key).join(',') === 'recent1y,prev1y,2y,10y' && calls.chart === 23,
      { status: badPeriod.status, body: badPeriod.json });

    const second = await http('GET', '/api/jelly-plan');
    check('20분 메모리 캐시 — 두 번째 요청 cached:true · cacheAgeSec · 업스트림 재호출 없음',
      second.status === 200 && second.json.cached === true && typeof second.json.cacheAgeSec === 'number' && calls.chart === 23);

    const refreshBlocked = await http('GET', '/api/jelly-plan?refresh=1', undefined, { noAuth: true });
    check('?refresh=1 인증 없이 — 전체 잠금 후 401(업스트림 재호출 없음)',
      refreshBlocked.status === 401 && calls.chart === 23, { s: refreshBlocked.status, calls: calls.chart });

    const basic = 'Basic ' + Buffer.from('owner:testpass').toString('base64');
    const ownerRefresh = await http('GET', '/api/jelly-plan?refresh=1', { Authorization: basic });
    // 종목 일봉(getTerminalChart)은 별도 10분 차트 캐시가 있어 재계산해도 업스트림을 다시 부르지 않을 수 있다.
    check('?refresh=1 소유자 — 쿨다운 무시하고 젤리 계획 재계산(cached:false · refreshSkipped 없음)',
      ownerRefresh.status === 200 && ownerRefresh.json.cached === false && ownerRefresh.json.refreshSkipped === undefined &&
      ownerRefresh.json.plan && ownerRefresh.json.plan.orders.length === 1, { cached: ownerRefresh.json.cached, calls: calls.chart });

    server.__ageJellyCache(server.JELLY_CACHE_MS + 1000);
    const expired = await http('GET', '/api/jelly-plan');
    check('20분 캐시 만료 후 일반 요청도 재계산(cached:false)',
      expired.status === 200 && expired.json.cached === false && expired.json.backtest && expired.json.plan, { cached: expired.json.cached, calls: calls.chart });

    /* ── 전체 10년 (?period=10y) — 별도 2,700봉 조회 + 6시간 전용 캐시(jelly10yCache) · 연도별 수익률 · 다운샘플 곡선 ── */
    const dLong = tradingDates(2700);
    const before10 = { chart: calls.chart, longChart: calls.longChart, urlsLen: calls.urls.length };
    maxUpActive = 0; calls.longUrls = [];
    const longRes = await http('GET', '/api/jelly-plan?period=10y');
    const lj = longRes.json || {};
    check('GET /api/jelly-plan?period=10y — 200 · ok · cached false · period 10y · 전체 10년 · 2,500거래일 ' + dLong[200] + '~' + dLong[2699] + ' · warmup 200 · nextDayAvailable false 안내',
      longRes.status === 200 && lj.ok === true && lj.cached === false && lj.period === '10y' && lj.periodLabel === '전체 10년' &&
      lj.periodRange && lj.periodRange.startDate === dLong[200] && lj.periodRange.endDate === dLong[2699] && lj.periodRange.tradingDays === 2500 &&
      lj.backtest.startDate === dLong[200] && lj.backtest.endDate === dLong[2699] && lj.backtest.tradingDays === 2500 &&
      lj.meta.warmupBars === 200 && lj.meta.periodDays === 2500 && lj.meta.backtestDays === 2500 &&
      lj.nextDayAvailable === false && lj.plan === null &&
      lj.nextDayNote === '전체 10년 검증 구간 — 다음 거래일 주문표는 최근 1년 탭에서 확인' &&
      ['v1', 'trendSwing', 'indexSwitch'].every(k => lj.strategies[k] && lj.strategies[k].nextDay === null && lj.strategies[k].summary.tradingDays === 2500),
      { status: longRes.status, range: lj.periodRange, meta: lj.meta && { f: lj.meta.fetchBars, w: lj.meta.warmupBars }, note: lj.nextDayNote });
    check('10y 업스트림 조회 — 2,700봉 요청(startTime ≤ 20160101) · 유니버스+벤치마크 23종목 + v3용 ETF 3종 = 26종목 각 1회(10y 전용) · 동시성 ≤4 · 기존 720봉 조회와 분리',
      calls.longChart - before10.longChart === 26 && Object.keys(calls.longByCode).length === 26 && calls.longByCode['069500'] === 1 && calls.longByCode['000950'] === 1 &&
      calls.longByCode['133690'] === 1 && calls.longByCode['132030'] === 1 && calls.longByCode['153130'] === 1 &&
      maxUpActive <= 4 && calls.longUrls.every(u => u.includes('api.finance.naver.com/siseJson.naver')) &&
      calls.longUrls.every(u => { const st = (u.match(/[?&]startTime=(\d{8})/) || [])[1] || '9'; return Number(st) <= 20160101; }),
      { longChart: calls.longChart, codes: Object.keys(calls.longByCode).length, maxActive: maxUpActive, urls: calls.longUrls.length });
    check('10y meta — 실제 조회 봉 수/시작일/종료일/벤치마크 봉 · fetchBars 2700 · requestedBars 2700 · cacheTtlMs 6시간 · barsByCode 26종목 · strategyEtfs 4개(한국·미국·금·단기채)',
      lj.meta.fetchBars === 2700 && lj.meta.requestedBars === 2700 && lj.meta.cacheTtlMs === 6 * 60 * 60 * 1000 &&
      lj.meta.barsFetched && lj.meta.barsFetched.min === 2700 && lj.meta.barsFetched.max === 2700 && lj.meta.barsFetched.median === 2700 && lj.meta.barsFetched.stocks === 26 &&
      lj.meta.firstBarDate === dLong[0] && lj.meta.lastBarDate === dLong[2699] &&
      lj.meta.benchmarkBars && lj.meta.benchmarkBars.count === 2700 && lj.meta.benchmarkBars.startDate === dLong[0] && lj.meta.benchmarkBars.endDate === dLong[2699] &&
      lj.meta.barsByCode && Object.keys(lj.meta.barsByCode).length === 26 && lj.meta.barsByCode['069500'].bars === 2700 &&
      lj.meta.failed.length === 0 && lj.meta.fetched === 26 &&
      Array.isArray(lj.meta.strategyEtfs) && lj.meta.strategyEtfs.length === 4 &&
      lj.meta.strategyEtfs.some(e => e.role === 'korea' && e.code === '069500' && e.bars === 2700) &&
      lj.meta.strategyEtfs.some(e => e.role === 'us' && e.code === '133690' && e.bars === 2700) &&
      lj.meta.strategyEtfs.some(e => e.role === 'gold' && e.code === '132030' && e.bars === 2700) &&
      lj.meta.strategyEtfs.some(e => e.role === 'bond' && e.code === '153130' && e.bars === 2700) &&
      /생존편향/.test(lj.listingNote || '') && /상장 후 SMA120 워밍업/.test(lj.listingNote || '') &&
      lj.meta.listingNote === lj.listingNote,
      { barsFetched: lj.meta.barsFetched, bm: lj.meta.benchmarkBars, first: lj.meta.firstBarDate, last: lj.meta.lastBarDate, etfs: lj.meta.strategyEtfs });
    const Y8 = ['v1', 'trendSwing', 'indexSwitch', 'dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx', 'benchmark'];
    check('10y strategies 8전략 — 기존 3키 + 신규 4키(dualMomentum·coreSatellite·meanReversion·turtleAdx) 모두 summary·curve·ruleText · 전부 cagrPct 포함 · nextDay null',
      lj.ok === true && lj.strategies && Object.keys(lj.strategies).sort().join(',') === ['coreSatellite', 'dualMomentum', 'indexSwitch', 'meanReversion', 'trendSwing', 'turtleAdx', 'v1'].sort().join(',') &&
      ['v1', 'trendSwing', 'indexSwitch', 'dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx'].every(k => {
        const s = lj.strategies[k];
        return s && s.summary && s.summary.tradingDays === 2500 && s.summary.initialCapital === 1000000 &&
          typeof s.summary.finalEquity === 'number' && typeof s.summary.totalReturnPct === 'number' && typeof s.summary.mddPct === 'number' &&
          typeof s.summary.cagrPct === 'number' && Math.abs(s.summary.cagrPct - r2((Math.pow(s.summary.finalEquity / 1000000, 252 / 2500) - 1) * 100)) < 0.02 &&
          Array.isArray(s.ruleText) && s.ruleText.length >= 4 && s.nextDay === null &&
          (k === 'coreSatellite' ? (s.summary.winRatePct === null && typeof s.summary.trades === 'number' && s.summary.rebalances >= 1) : (typeof s.summary.trades === 'number' && (s.summary.trades === 0 ? s.summary.winRatePct === null : typeof s.summary.winRatePct === 'number')));
      }) &&
      /126거래일/.test(lj.strategies.dualMomentum.ruleText.join(' ')) && /95%/.test(lj.strategies.dualMomentum.ruleText.join(' ')) && /증권거래세 0%/.test(lj.strategies.dualMomentum.ruleText.join(' ')) &&
      /70/.test(lj.strategies.coreSatellite.ruleText.join(' ')) && /30/.test(lj.strategies.coreSatellite.ruleText.join(' ')) && /0\.015%/.test(lj.strategies.coreSatellite.ruleText.join(' ')) &&
      /Bollinger/.test(lj.strategies.meanReversion.ruleText.join(' ')) && /RSI\(14\) < 35/.test(lj.strategies.meanReversion.ruleText.join(' ')) && /ADX\(14\) < 35/.test(lj.strategies.meanReversion.ruleText.join(' ')) && /-5%/.test(lj.strategies.meanReversion.ruleText.join(' ')) &&
      /SuperTrend\(10, 3\)/.test(lj.strategies.turtleAdx.ruleText.join(' ')) && /45%/.test(lj.strategies.turtleAdx.ruleText.join(' ')) && /ADX\(14\) ≥ 20/.test(lj.strategies.turtleAdx.ruleText.join(' ')),
      lj.strategies && Object.keys(lj.strategies).map(k => ({ k, fin: lj.strategies[k].summary.finalEquity, ret: lj.strategies[k].summary.totalReturnPct, cagr: lj.strategies[k].summary.cagrPct, trades: lj.strategies[k].summary.trades })));
    check('10y yearly — 2016~2026 연도별 rows · 각 해 8열(v1·trendSwing·indexSwitch·dualMomentum·coreSatellite·meanReversion·turtleAdx·benchmark) 수익률과 KODEX 200 대비(%p) · 1위 전략 · 부분 연도 표시',
      lj.yearly && lj.yearly.ok === true && Array.isArray(lj.yearly.rows) && lj.yearly.rows.length >= 10 &&
      lj.yearly.rows[0].year === dLong[200].slice(0, 4) && lj.yearly.rows[lj.yearly.rows.length - 1].year === '2026' &&
      lj.yearly.rows.every(r => Y8.every(k => typeof r.returns[k] === 'number') &&
        Y8.every(k => Math.abs(r.diffs[k] - r2(r.returns[k] - r.returns.benchmark)) < 0.02) &&
        r.winner && Y8.includes(r.winner) && r.winnerReturnPct === r.returns[r.winner] &&
        r.diffs.benchmark === 0 && r.startDate && r.endDate && r.tradingDays > 0 && typeof r.partial === 'boolean') &&
      lj.yearly.rows[0].partial === true && lj.yearly.rows[lj.yearly.rows.length - 1].partial === true &&
      lj.yearly.strategies.v1.byYear[String(dLong[200].slice(0, 4))].startEquity === 1000000 &&
      lj.yearly.strategies.v1.byYear['2026'].endEquity === lj.strategies.v1.summary.finalEquity &&
      lj.yearly.strategies.benchmark.byYear['2026'].endEquity === lj.backtest.benchmark.finalEquity &&
      Y8.every(k => lj.yearly.strategies[k] && lj.yearly.strategies[k].byYear['2026'].endEquity === (k === 'benchmark' ? lj.backtest.benchmark.finalEquity : lj.strategies[k].summary.finalEquity)) &&
      lj.yearly.rows.every(r => { const mx = Math.max(...Y8.map(k => r.returns[k])); return r.winnerReturnPct === mx; }),
      { years: lj.yearly && lj.yearly.years, first: lj.yearly && lj.yearly.rows[0], last: lj.yearly && lj.yearly.rows[lj.yearly.rows.length - 1] });
    check('10y 다운샘플 곡선 — curveSampling step 10 · 251점(2,500거래일) · 7전략 curve·backtest.equityCurve·benchmark.curve 모두 251개 · 첫날 1,000,000원 · 마지막날 평가액 = summary.finalEquity',
      lj.meta.curveSampling && lj.meta.curveSampling.step === 10 && lj.meta.curveSampling.points === 251 && lj.meta.curveSampling.fullPoints === 2500 &&
      ['v1', 'trendSwing', 'indexSwitch', 'dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx'].every(k => lj.strategies[k].curve.length === 251 && lj.strategies[k].curve[0].equity === 1000000 &&
        lj.strategies[k].curve[250].equity === lj.strategies[k].summary.finalEquity) &&
      lj.backtest.equityCurve.length === 251 && lj.backtest.benchmark.curve.length === 251 &&
      lj.backtest.benchmark.curve[250] === lj.backtest.benchmark.finalEquity &&
      lj.strategies.v1.curve[250].date === dLong[2699] && lj.strategies.v1.curve[0].date === dLong[200],
      lj.meta.curveSampling);
    check('10y 응답 경량화 — 전체 JSON 300KB 이하 · 곡선 격주 251점 · closedTrades 최근 30건 · tradeLog 최근 30건 · 전체 건수 보존 · meta.lite 표시',
      Buffer.byteLength(longRes.text, 'utf8') <= 300 * 1024 &&
      lj.meta.lite && lj.meta.lite.curveStep === 10 && lj.meta.lite.curvePoints === 251 && lj.meta.lite.fullPoints === 2500 &&
      Array.isArray(lj.backtest.closedTrades) && lj.backtest.closedTrades.length <= 30 &&
      typeof lj.backtest.closedTradesTotal === 'number' && lj.backtest.closedTradesTotal >= lj.backtest.closedTrades.length &&
      Array.isArray(lj.backtest.tradeLog) && lj.backtest.tradeLog.length <= 30 &&
      ['v1', 'trendSwing', 'indexSwitch', 'dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx'].every(k => lj.strategies[k].trades.length <= 30) &&
      lj.strategies.v1.summary.trades === lj.backtest.trades,
      { bytes: Buffer.byteLength(longRes.text, 'utf8'), kb: Math.round(Buffer.byteLength(longRes.text, 'utf8') / 102.4) / 10, lite: lj.meta.lite, closed: lj.backtest.closedTrades && lj.backtest.closedTrades.length });
    // curve MDD 정합성 — 같은 mock 일봉으로 일봉 전체 백테스트를 다시 돌려 비교(요약·MDD는 전체 일봉, 응답 곡선은 샘플)
    {
      const lSeriesFull = {};
      for (const code of Object.keys(calls.longByCode)) {
        const bars = mockBarsFor(code, true);
        const nm = code === '069500' ? 'KODEX 200' : (code === '005930' ? '삼성전자' : code);
        lSeriesFull[code] = { code, name: nm, bars };
      }
      // 기존 v1·trendSwing·indexSwitch·coreSatellite는 v3용 ETF 3종을 뺀 원본 23종목 시리즈로 계산해야 수치가 그대로다.
      const lSeries = {};
      for (const code of Object.keys(lSeriesFull)) if (!['133690', '132030', '153130'].includes(code)) lSeries[code] = lSeriesFull[code];
      const directV1 = JS.backtestJellyPortfolio(lSeries, { benchmarkCode: '069500', backtestDays: 2500, periodOffset: 0 });
      const directIx = JS.backtestIndexSwitch(lSeries, { benchmarkCode: '069500', backtestDays: 2500, periodOffset: 0 });
      const directTs = JS.backtestTrendSwing(lSeries, { benchmarkCode: '069500', backtestDays: 2500, periodOffset: 0 });
      const directCs = JS.backtestCoreSatellite(lSeries, { benchmarkCode: '069500', backtestDays: 2500, periodOffset: 0 });
      const directDm = JS.backtestDualMomentum(lSeriesFull, { benchmarkCode: '069500', backtestDays: 2500, periodOffset: 0 });
      const directMr = JS.backtestMeanReversion(lSeriesFull, { benchmarkCode: '069500', backtestDays: 2500, periodOffset: 0 });
      const directTa = JS.backtestTurtleAdx(lSeriesFull, { benchmarkCode: '069500', backtestDays: 2500, periodOffset: 0 });
      const idxs = server.jellyCurveSampleIndices(2500, 10);
      const sampledEq = idxs.map(i => directV1.equityCurve[i]);
      const sampledMdd = Math.min(...sampledEq.map(p => p.drawdownPct));
      const sV1 = lj.strategies.v1.summary, sIx = lj.strategies.indexSwitch.summary;
      check('10y curve MDD 정합성 — summary.mddPct = 일봉 2,500거래일 전체 MDD(직접 재계산과 일치, ≤ 다운샘플 곡선 최저 drawdown) · 최종 평가액·연도별 수익률도 일봉 전체 기준(직접 계산과 일치)',
        directV1.ok === true && directV1.tradingDays === 2500 &&
        Math.abs(sV1.mddPct - directV1.mddPct) < 0.02 && sV1.mddPct <= r2(sampledMdd) + 1e-9 &&
        Math.abs(sV1.finalEquity - directV1.finalEquity) < 0.02 && Math.abs(sIx.mddPct - directIx.mddPct) < 0.02 && Math.abs(sIx.finalEquity - directIx.finalEquity) < 0.02 &&
        JSON.stringify(lj.strategies.v1.curve.map(p => p.equity)) === JSON.stringify(sampledEq.map(p => p.equity)) &&
        JSON.stringify(lj.yearly.rows.map(r => r.returns.v1)) === JSON.stringify(JS.computeYearlyReturns(directV1.equityCurve.map(p => p.date), { v1: directV1.equityCurve, benchmark: directV1.benchmark.curve }, 1000000).rows.map(r => r.returns.v1)) &&
        idxs.length === 251 && idxs[0] === 0 && idxs[250] === 2499,
        { summaryMdd: sV1.mddPct, directMdd: directV1.mddPct, sampledMdd, eq: [sV1.finalEquity, directV1.finalEquity], pMdd: sIx.mddPct, dMdd: directIx.mddPct });
      check('10y 신규 4전략 직접 재계산 일치 — 응답 summary(finalEquity·totalReturnPct·mddPct·cagrPct)와 다운샘플 곡선이 mock 일봉 직접 계산과 일치 · coreSatellite 구성 = 기존 indexSwitch/tendSwing 그대로 · ETF 3종 제외 시 기존 3전략 수치 불변',
        [['trendSwing', directTs], ['indexSwitch', directIx], ['coreSatellite', directCs], ['dualMomentum', directDm], ['meanReversion', directMr], ['turtleAdx', directTa]].every(([k, d]) => {
          const s = lj.strategies[k].summary;
          return d.ok === true && Math.abs(s.finalEquity - d.finalEquity) < 0.02 && Math.abs(s.totalReturnPct - d.totalReturnPct) < 0.02 &&
            Math.abs(s.mddPct - d.mddPct) < 0.02 &&
            JSON.stringify(lj.strategies[k].curve.map(p => p.equity)) === JSON.stringify(idxs.map(i => d.equityCurve[i]).map(p => p.equity));
        }) &&
        directCs.ok === true && directCs.state.components.core.finalEquity === directIx.finalEquity && directCs.state.components.satellite.finalEquity === directTs.finalEquity &&
        JSON.stringify(lj.yearly.rows.map(r => r.returns.dualMomentum)) === JSON.stringify(JS.computeYearlyReturns(directV1.equityCurve.map(p => p.date), { v1: directV1.equityCurve, dualMomentum: directDm.equityCurve, benchmark: directV1.benchmark.curve }, 1000000).rows.map(r => r.returns.dualMomentum)) &&
        directDm.trades > 0 && directTa.trades > 0,
        { dm: [directDm.finalEquity, directDm.trades], cs: [directCs.finalEquity, directCs.rebalances], mr: [directMr.finalEquity, directMr.trades], ta: [directTa.finalEquity, directTa.trades] });
    }
    // 전용 6시간 캐시 — 두 번째 10y 요청은 캐시 재사용(업스트림 추가 호출 0)
    const longCalls2 = calls.longChart;
    const longRes2 = await http('GET', '/api/jelly-plan?period=10y');
    check('10y 전용 캐시(jelly10yCache) — 두 번째 요청 cached:true · cacheAgeSec · 업스트림 추가 호출 0 · 목표 TTL 6시간·쿨다운 10분 상수',
      longRes2.status === 200 && longRes2.json.cached === true && typeof longRes2.json.cacheAgeSec === 'number' &&
      calls.longChart === longCalls2 && server.JELLY_10Y_CACHE_MS === 6 * 60 * 60 * 1000 &&
      server.JELLY_10Y_REFRESH_COOLDOWN_MS === 10 * 60 * 1000 && server.JELLY_FETCH_BARS_10Y === 2700,
      { cached: longRes2.json.cached, age: longRes2.json.cacheAgeSec, calls: calls.longChart });
    const longRefreshBlocked = await http('GET', '/api/jelly-plan?period=10y&refresh=1', undefined, { noAuth: true });
    check('10y ?refresh=1 인증 없이 — 전체 잠금 후 401(업스트림 재호출 없음)',
      longRefreshBlocked.status === 401 && calls.longChart === longCalls2, { s: longRefreshBlocked.status, calls: calls.longChart });
    check('10y availablePeriods(10y 응답) — 기존 3기간(캐시에서) + 10y 날짜·거래일 포함 4개',
      Array.isArray(lj.availablePeriods) && lj.availablePeriods.length === 4 &&
      lj.availablePeriods.map(p => p.key).join(',') === 'recent1y,prev1y,2y,10y' &&
      lj.availablePeriods[3].ok === true && lj.availablePeriods[3].startDate === dLong[200] && lj.availablePeriods[3].endDate === dLong[2699] && lj.availablePeriods[3].tradingDays === 2500 &&
      lj.availablePeriods.slice(0, 3).every(p => p.ok === true && p.startDate && p.tradingDays > 0),
      lj.availablePeriods);
    // 기존 3개 기간 비파괴 — 10y 조회 뒤에도 최근 1년·직전 1년·전체 2년 응답이 이전과 완전히 동일(수치·곡선·캐시 분리)
    {
      const longCallsBeforeRecent = calls.longChart;
      const recAfter = await http('GET', '/api/jelly-plan?period=recent1y');
      const recAfterJ = recAfter.json || {};
      const prevAfter = await http('GET', '/api/jelly-plan?period=prev1y');
      const twoAfter = await http('GET', '/api/jelly-plan?period=2y');
      check('기존 기간 비파괴 — 10y 조회 뒤 recent1y·prev1y·2y 응답이 이전과 동일(summary·curve 길이 250/250/500·meta.fetchBars 720·availablePeriods 3개 유지) · 10y 업스트림 추가 호출 없음',
        recAfter.status === 200 && recAfterJ.cached === true && recAfterJ.period === 'recent1y' &&
        JSON.stringify(recAfterJ.strategies.v1.summary) === JSON.stringify(rj.strategies.v1.summary) &&
        JSON.stringify(recAfterJ.strategies.trendSwing.summary) === JSON.stringify(rj.strategies.trendSwing.summary) &&
        JSON.stringify(recAfterJ.strategies.indexSwitch.summary) === JSON.stringify(rj.strategies.indexSwitch.summary) &&
        JSON.stringify(recAfterJ.backtest.benchmark) === JSON.stringify(rj.backtest.benchmark) &&
        recAfterJ.strategies.v1.curve.length === 250 && recAfterJ.meta.fetchBars === 720 && recAfterJ.availablePeriods.length === 3 &&
        recAfterJ.yearly === undefined && recAfterJ.listingNote === undefined &&
        prevAfter.json.period === 'prev1y' && prevAfter.json.cached === true && prevAfter.json.strategies.v1.curve.length === 250 && prevAfter.json.meta.fetchBars === 720 &&
        twoAfter.json.period === '2y' && twoAfter.json.cached === true && twoAfter.json.strategies.v1.curve.length === 500 && twoAfter.json.meta.fetchBars === 720 &&
        calls.longChart === longCallsBeforeRecent,
        { cached: recAfterJ.cached, fetchBars: recAfterJ.meta && recAfterJ.meta.fetchBars, periods: recAfterJ.availablePeriods && recAfterJ.availablePeriods.length, longCalls: calls.longChart });
    }
    // 캐시 분리 — 20분 캐시만 만료시켜도 10y 6시간 캐시는 살아 있다
    server.__ageJellyCache(server.JELLY_CACHE_MS + 1000);
    const longCallsBeforeShort = calls.longChart;
    const shortExpired = await http('GET', '/api/jelly-plan?period=recent1y');
    const longStill = await http('GET', '/api/jelly-plan?period=10y');
    check('캐시 분리 — 20분 jellyCache만 만료하면 recent1y는 재계산(cached:false) · 10y는 6시간 jelly10yCache에서 그대로 cached:true(같은 yearly) · longChart 추가 호출 0',
      shortExpired.status === 200 && shortExpired.json.cached === false &&
      longStill.status === 200 && longStill.json.cached === true &&
      JSON.stringify(longStill.json.yearly) === JSON.stringify(lj.yearly) &&
      calls.longChart === longCallsBeforeShort,
      { short: shortExpired.json.cached, long: longStill.json.cached, longCalls: calls.longChart - longCallsBeforeShort });
    // 6시간 TTL 경계 — 6시간 - 1분은 캐시, 6시간 + 1초는 만료 후 재계산
    server.__ageJelly10yCache(server.JELLY_10Y_CACHE_MS - 60 * 1000);
    const longNearTtl = await http('GET', '/api/jelly-plan?period=10y');
    const beforeRecompute = calls.longChart;
    server.__ageJelly10yCache(2 * 60 * 1000);
    const longExpired = await http('GET', '/api/jelly-plan?period=10y');
    check('10y 6시간 TTL 경계 — 5시간 59분은 cached:true · 6시간 초과 후 요청은 cached:false로 재계산(2,700봉 23종목 다시 조회) · 캐시 age 초기화',
      longNearTtl.status === 200 && longNearTtl.json.cached === true &&
      longExpired.status === 200 && longExpired.json.cached === false && longExpired.json.ok === true &&
      longExpired.json.periodRange && longExpired.json.periodRange.tradingDays === 2500 &&
      calls.longChart - beforeRecompute === 26 &&
      longExpired.json.cacheAgeSec === undefined && typeof longExpired.json.yearly.rows.length === 'number',
      { near: longNearTtl.json.cached, expired: longExpired.json.cached, calls: calls.longChart - beforeRecompute });
    // 10y 실패 종목 안전 스킵 — 일부 종목이 일봉 0건으로 실패해도 나머지로 10y 계산(전용 캐시 만료 후 1회만 실패하도록 mock 조정)
    {
      server.__clearCaches();
      const origFetch = globalThis.fetch;
      const failCode = '000950';
      let failedOnce = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.includes('siseJson.naver') && u.includes('symbol=' + failCode)) { failedOnce++; return textRes(200, "[['날짜', '시가', '고가', '저가', '종가', '거래량']]\n]"); }
        return origFetch(url, init);
      };
      const partRes = await http('GET', '/api/jelly-plan?period=10y');
      globalThis.fetch = origFetch;
      const pj10 = partRes.json || {};
      check('10y 실패 종목 안전 스킵 — 000950이 일봉 0건이어도 200 · ok · meta.failed에 000950 기록 · fetched 22 · 2,500거래일·연도별 수익률 정상 계산',
        partRes.status === 200 && pj10.ok === true && pj10.period === '10y' && pj10.periodRange.tradingDays === 2500 &&
        pj10.meta.failed.some(f => f.code === failCode) && pj10.meta.fetched === 25 && failedOnce === 1 &&
        pj10.yearly && Array.isArray(pj10.yearly.rows) && pj10.yearly.rows.length >= 10 &&
        pj10.strategies.v1.summary && pj10.strategies.v1.summary.tradingDays === 2500,
        { status: partRes.status, failed: pj10.meta && pj10.meta.failed, fetched: pj10.meta && pj10.meta.fetched, failedOnce });
    }

    // pickJellyUniverse 단위 검사
    const u = server.pickJellyUniverse({ categories: [{ stocks: [{ code: '005930', name: '삼성전자' }, { code: '111111', name: '신규종목' }, { code: '069500', name: 'KODEX 200' }] }] });
    check('pickJellyUniverse — 대표 종목 먼저 · 관심종목 중 겹치지 않는 코드만 추가 · 벤치마크(069500)는 제외 · 중복 제거',
      u[0].code === '005930' && u.some(x => x.code === '111111' && x.name === '신규종목') && !u.some(x => x.code === '069500') &&
      new Set(u.map(x => x.code)).size === u.length && u.length === server.JELLY_UNIVERSE.length + 1, u.length);
    const manyCats = { categories: Array.from({ length: 9 }, (_, ci) => ({ id: 'c' + ci, name: 'C' + ci, stocks: Array.from({ length: 20 }, (_, i) => ({ code: String(500000 + ci * 100 + i), name: 'S' + ci + '-' + i })) })) };
    const cappedU = server.pickJellyUniverse(manyCats);
    check('pickJellyUniverse — 관심종목이 9카테고리·180종목이어도 추가분은 섹터 라운드로빈 최대 12개(JELLY_WATCHLIST_MAX)',
      cappedU.length === server.JELLY_UNIVERSE.length + server.JELLY_WATCHLIST_MAX && cappedU[server.JELLY_UNIVERSE.length].code === '500000'
      && cappedU[server.JELLY_UNIVERSE.length + 1].code === '500100' && new Set(cappedU.map(x => x.code)).size === cappedU.length, cappedU.length);
  }

  console.log('\n[10] 정리');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  console.log('\n' + (fail ? fail + '건 실패' : '전부 통과') + ` (${pass}개 확인)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('테스트 실행 중 오류:', e);
  process.exit(1);
});
