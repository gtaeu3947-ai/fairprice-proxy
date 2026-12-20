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
  check('히어로 카드 — 최종 평가액/총수익률/MDD/승률/손익비 + 단순 보유 대비 (id 5종)',
    ['heroFinal', 'kpiReturn', 'kpiMdd', 'kpiWin', 'kpiPf', 'kpiVsBench', 'heroCompare'].every(id => pageSrc.includes('id="' + id + '"')) &&
    pageSrc.includes('최종 평가액') && pageSrc.includes('최대낙폭 MDD') && pageSrc.includes('승률') && pageSrc.includes('손익비') && pageSrc.includes('단순 보유 대비'));
  check('자산 곡선 Canvas — equityChart · 전략(파랑 실선) vs 벤치마크(회색 점선) · devicePixelRatio 대응',
    pageSrc.includes('<canvas id="equityChart"') && pageSrc.includes('function drawChart()') && pageSrc.includes('setLineDash([5, 4])') && pageSrc.includes('window.devicePixelRatio') && pageSrc.includes("addEventListener('fp-theme-change'"));
  check('다음 거래일 후보 · 가상 주문표 — 손절/1차 익절/2차 익절 · 진입 사유 배지 · 클릭 시 terminal.html?code=...&preset=optimal',
    pageSrc.includes('다음 거래일 장전 후보 · 가상 주문표') && pageSrc.includes('orderList') &&
    pageSrc.includes('손절 (') && pageSrc.includes('1차 익절') && pageSrc.includes('2차 익절') && pageSrc.includes('jl-reasons') &&
    pageSrc.includes("'terminal.html?code=' + encodeURIComponent(code) + '&preset=optimal'"));
  check('절대 방어 룰 & 자금 배분 — 60/30/10 시각화 + 서킷브레이커 4줄',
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
  check('jelly.html — Math.random 미사용 · $() 참조 ID 모두 존재',
    !/Math\.random/.test(pageSrc) && (() => {
      const refs = Array.from(pageSrc.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)).map(m => m[1]);
      return Array.from(new Set(refs)).every(id => pageSrc.includes('id="' + id + '"'));
    })());

  check('terminal-shell.js 전역 탭 — 젤리(jelly.html)가 종합 다음·계산기 앞(공개, 10번째 탭)',
    /\{ key: 'jelly',\s*href: 'jelly\.html',\s*label: '젤리' \}/.test(shellJs) &&
    shellJs.indexOf("key: 'optimal'") < shellJs.indexOf("key: 'jelly'") && shellJs.indexOf("key: 'jelly'") < shellJs.indexOf("key: 'calculator'") &&
    (shellJs.match(/href: '[a-z-]+\.html'/g) || []).length === 10 && !/key: 'jelly'[^}]*owner/.test(shellJs));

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
    '000950': buildCandidateBars(),
    '000660': buildSmoothBars({ n: 420, start: 1200000, rate: 1.0002 }),
    '069500': buildSmoothBars({ n: 420, start: 25000, rate: 1.0006 }),
    '005930': buildDipStopBars({ volFrom: 150 - 16 }),
  };
  function mockBarsFor(code) {
    if (MOCK_BARS[code]) return MOCK_BARS[code];
    // 나머지 종목: 코드별로 살짝 다른 가격대의 완만한 상승(신호 없음)
    const start = 20000 + (parseInt(code.slice(-3), 10) % 40) * 1000;
    return buildSmoothBars({ start, rate: 1.0009 });
  }
  function chartApiText(code) {
    const bars = mockBarsFor(code);
    const lines = ["[['날짜', '시가', '고가', '저가', '종가', '거래량', '외국인소진율']"];
    for (const b of bars) lines.push(`["${b.date.replace(/-/g, '')}", ${b.open}, ${b.high}, ${b.low}, ${b.close}, ${b.volume}, 45.61]`);
    lines.push(']');
    return lines.join('\n');
  }

  const calls = { chart: 0, byCode: {}, urls: [] };
  let activeUp = 0, maxUpActive = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.urls.push(u);
    if (u.includes('api.finance.naver.com/siseJson.naver')) {
      calls.chart++;
      const code = (u.match(/[?&]symbol=(\d{6})/) || [])[1] || '';
      calls.byCode[code] = (calls.byCode[code] || 0) + 1;
      activeUp++; maxUpActive = Math.max(maxUpActive, activeUp);
      await sleep(8);
      activeUp--;
      return textRes(200, chartApiText(code));
    }
    throw new Error('unexpected upstream fetch: ' + u);
  };

  const server = require('./server.js');
  const base = 'http://127.0.0.1:' + process.env.PORT;
  async function http(method, p, headers) {
    const r = await realFetch(base + p, { method, headers: headers || {} });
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
    check('GET /api/health — jellyTab·jellyPlan 기능 표식 true · BUILD에 젤리 포함',
      health.json && health.json.features.jellyTab === true && health.json.features.jellyPlan === true && /젤리/.test(health.json.build || ''));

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
    check('업스트림 일봉 조회 — 유니버스+관심종목 추가분+벤치마크(23종목) 각 1회 · 동시성 4 제한 · 네이버 차트 API만 호출(주문 API 없음)',
      calls.chart === 23 && Object.keys(calls.byCode).length === 23 && calls.byCode['069500'] === 1 && calls.byCode['000950'] === 1 && calls.byCode['207940'] === 1 &&
      maxUpActive <= 4 && calls.urls.every(u => u.includes('api.finance.naver.com/siseJson.naver')),
      { chart: calls.chart, codes: Object.keys(calls.byCode).length, maxActive: maxUpActive });

    const second = await http('GET', '/api/jelly-plan');
    check('20분 메모리 캐시 — 두 번째 요청 cached:true · cacheAgeSec · 업스트림 재호출 없음',
      second.status === 200 && second.json.cached === true && typeof second.json.cacheAgeSec === 'number' && calls.chart === 23);

    const refreshBlocked = await http('GET', '/api/jelly-plan?refresh=1');
    check('?refresh=1 비소유자 — 3분 쿨다운으로 차단(refreshSkipped:"cooldown" · 업스트림 재호출 없음)',
      refreshBlocked.status === 200 && refreshBlocked.json.cached === true && refreshBlocked.json.refreshSkipped === 'cooldown' && refreshBlocked.json.cooldownRemainSec > 0 && calls.chart === 23);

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

    // pickJellyUniverse 단위 검사
    const u = server.pickJellyUniverse({ categories: [{ stocks: [{ code: '005930', name: '삼성전자' }, { code: '111111', name: '신규종목' }, { code: '069500', name: 'KODEX 200' }] }] });
    check('pickJellyUniverse — 대표 종목 먼저 · 관심종목 중 겹치지 않는 코드만 추가 · 벤치마크(069500)는 제외 · 중복 제거',
      u[0].code === '005930' && u.some(x => x.code === '111111' && x.name === '신규종목') && !u.some(x => x.code === '069500') &&
      new Set(u.map(x => x.code)).size === u.length && u.length === server.JELLY_UNIVERSE.length + 1, u.length);
  }

  console.log('\n[10] 정리');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  console.log('\n' + (fail ? fail + '건 실패' : '전부 통과') + ` (${pass}개 확인)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('테스트 실행 중 오류:', e);
  process.exit(1);
});
