/**
 * 종합 최적화 모델 테스트 — composite-signal.js 단위 검사 · /optimal.html · GET /api/optimal-signals
 *
 * 실제 네이버에는 접속하지 않는다. 모든 업스트림 응답은 이 파일 안의 mock이다.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-optimal-'));
process.env.WATCHLIST_FILE = path.join(tmpDir, 'watchlist.json');
process.env.INTRADAY_STATE_FILE = path.join(tmpDir, 'intraday-state.json');
process.env.FAIRPRICE_DATA_DIR = tmpDir;
process.env.STATS_USER = 'owner';
process.env.STATS_PASS = 'testpass';
process.env.PORT = '39993';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.UPSTASH_URL;
delete process.env.UPSTASH_TOKEN;

let fail = 0, pass = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + JSON.stringify(detail === undefined ? null : detail).slice(0, 500)); }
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
/** optimal.html 인라인 스크립트에서 `function name(...) {...}` 본문을 중괄호 짝으로 잘라 꺼낸다(단위 테스트용). */
function extractInlineFn(src, name) {
  const i = String(src).indexOf('function ' + name + '(');
  if (i < 0) return null;
  let depth = 0, started = false;
  for (let k = i; k < src.length; k++) {
    const ch = src[k];
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') { depth--; if (started && depth === 0) return src.slice(i, k + 1); }
  }
  return null;
}

/* ───────────── mock 일봉 시리즈 ───────────── */

const SERIES_DATES = (() => {
  const out = [];
  let d = new Date(Date.UTC(2026, 11, 18));
  while (out.length < 180) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) out.unshift(d.toISOString().slice(0, 10));
    d = new Date(d.getTime() - 86400000);
  }
  return out;
})();

const SERIES_FN = {
  up: i => 100 + i * 0.5,                                                   // 완만한 상승 + 저평가
  pullback: i => (i < 140 ? 100 + i * 0.8 : (212 - (i - 140) * 1.4 + Math.sin(i) * 0.3)), // 2파 눌림
  quad: i => (i < 150 ? 100 : 100 + Math.pow(i - 150, 2) * 0.03),           // 가속 상승(3파·SQZ lime)
  flatup: i => (i < 150 ? 100 + Math.sin(i * 0.5) * 0.4 : 100 + (i - 150) * 0.9),
  down: i => 300 - i * 0.8,                                                 // 하락 추세
};
const barsFromFn = fn => SERIES_DATES.map((date, i) => {
  const c = Math.round(fn(i) * 100) / 100;
  return { date, open: Math.round((c - 0.3) * 100) / 100, high: Math.round((c + 0.8) * 100) / 100, low: Math.round((c - 0.8) * 100) / 100, close: c, volume: 1000000 + (i % 7) * 100000 };
});
function makeBars(kind) {
  const fn = SERIES_FN[kind] || SERIES_FN.up;
  return barsFromFn(fn);
}
/* Squeeze 전환 타점 픽스처 — 180봉 사인파(주기·위상·기울기 조정) */
const SQUEEZE_FIX = {
  fireUp: barsFromFn(i => 100 + 5 * Math.sin(2 * Math.PI * i / 50 + 2) + 0.5 * i),     // 176봉 전후 응축 ON → 해제 + 양수 발산
  zeroCross: barsFromFn(i => 100 + 5 * Math.sin(2 * Math.PI * i / 20 + 1.5) + 0.2 * i), // 179봉 0선 상향 돌파(양수 lime)
  turnUpOn: barsFromFn(i => 100 + 5 * Math.sin(2 * Math.PI * i / 35 + 4.5) + 0.5 * i),  // 179봉 진한 파랑(red) → 연한 하늘색(maroon) + 응축 ON
  turnUpOff: barsFromFn(i => 100 + 5 * Math.sin(2 * Math.PI * i / 20 + 0.5)),            // 179봉 하늘색 전환(응축 해제 상태)
};
const CODE_SERIES = { '005930': 'up', '000660': 'down', '207940': 'pullback', '373220': 'quad' };
function chartApiText(code) {
  const bars = makeBars(CODE_SERIES[code] || 'up');
  const lines = ["[['날짜', '시가', '고가', '저가', '종가', '거래량', '외국인소진율']"];
  for (const r of bars) lines.push(`["${r.date.replace(/-/g, '')}", ${r.open}, ${r.high}, ${r.low}, ${r.close}, ${r.volume}, 45.61]`);
  lines.push(']');
  return lines.join('\n');
}
function trendRows(code) {
  const dates = SERIES_DATES.slice(-20);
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
    { id: 'bio', name: '바이오', stocks: [
      { code: '207940', name: '삼성바이오로직스' },
    ] },
  ],
};
const INTRADAY_STATE = {
  version: 1,
  updatedAt: '2026-12-19T03:00:00.000Z',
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

(async () => {
  /* ══════════════ 1. 정적 검사 — optimal.html · 종합 탭 ══════════════ */

  console.log('\n[1] optimal.html · 종합 탭 정적 검사');
  const optSrc = fs.readFileSync(path.join(__dirname, 'public', 'optimal.html'), 'utf8');
  const shellJs = fs.readFileSync(path.join(__dirname, 'public', 'terminal-shell.js'), 'utf8');
  const termSrc = fs.readFileSync(path.join(__dirname, 'public', 'terminal.html'), 'utf8');
  const srvSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const compSrc = fs.readFileSync(path.join(__dirname, 'composite-signal.js'), 'utf8');

  check('optimal.html 존재 · 공통 셸(terminal-shell.css·js · shellRoot · data-shell-active="optimal")',
    optSrc.includes('FairPrice Terminal') && optSrc.includes('<link rel="stylesheet" href="terminal-shell.css">') && optSrc.includes('<script src="terminal-shell.js"></script>') && optSrc.includes('id="shellRoot"') && optSrc.includes('data-shell-active="optimal"'));
  check('Apple HIG 라이트/다크 자동 대응 — 조기 테마 스크립트 + CSS 토큰(var(--...)) + shell 테마 토글', optSrc.includes("localStorage.getItem(\"fp_theme\")") && optSrc.includes('var(--panel-bg)') && optSrc.includes('var(--ink') && optSrc.includes('var(--green') && optSrc.includes('terminal-shell.js'));
  check('상단 요약 카드 4개 — 스캔 종목 수 / 4/5 이상 일치 / 3/5 일치 / 기준 시각', ['kpiScanned', 'kpiMatch4', 'kpiMatch3', 'kpiTime'].every(id => optSrc.includes('id="' + id + '"')) && optSrc.includes('스캔 종목 수') && optSrc.includes('4/5 이상 일치') && optSrc.includes('3/5 일치') && optSrc.includes('기준 시각'));
  check('필터 칩 6종 — 전체 · 4/5 이상 · 3/5 이상 · 저평가+파동 · 저평가+Squeeze · 저평가+ST', ['all', 'm4', 'm3', 'valWave', 'valSqz', 'valSt'].every(k => optSrc.includes('data-filter="' + k + '"')) && ['전체', '4/5 이상', '3/5 이상', '저평가+파동', '저평가+Squeeze', '저평가+ST'].every(t => optSrc.includes('>' + t + ' <')));
  check('종목 카드 — 종합 점수(0~100) · 일치 배지(N/5 충족) · 현재가·적정가·괴리율 · 5개 지표 배지(ON/OFF)', optSrc.includes('optcard') && optSrc.includes('totalScore') && optSrc.includes('matchCount') && optSrc.includes("'/5 충족</span>'") && optSrc.includes('적정가 ') && optSrc.includes('괴리율 ') && optSrc.includes("ITEM_KEYS = ['value', 'flow', 'wave', 'squeeze', 'trend']") && optSrc.includes("'optbadge ' + (pass ? ('on'") && optSrc.includes(": 'off')"));
  check('종목 카드 — 오늘(전일 대비) 등락 칩 optchg · /api/realtime 배치 · 한국식 색(상승 빨강/하락 파랑/보합 회색)',
    optSrc.includes("todayChangeChipHtml(rtQuoteFor(r.code), 'optchg')") && optSrc.includes("api/realtime?codes=") &&
    optSrc.includes('.optchg.kr-up') && optSrc.includes('.optchg.kr-down') && optSrc.includes('.optchg.kr-flat'));
  check('종목 카드·추적 카드 — 거래대금 한 줄(오늘 KRX 실값 · 최근 N일 평균 · 평균 대비 배수 · 1억 미만 앰버 유동성 낮음) + 한국식 단위(만·억·조) + 근사 표기',
    optSrc.includes('function fmtTradingValueKorean(won)') && optSrc.includes('function fmtTurnoverRatio(ratio)') &&
    optSrc.includes('function turnoverRowHtml(o, cls)') && optSrc.includes('function rtTradingValueFor(code)') &&
    optSrc.includes("turnoverRowHtml({ today: rtTradingValueFor(r.code), avg: r.avgTradingValue20d, days: r.avgTradingValueDays }, 'opt')") &&
    optSrc.includes("turnoverRowHtml({ today: rtTradingValueFor(e.code), avg: e.avgTradingValue20d, days: e.avgTradingValueDays }, 'trk')") &&
    optSrc.includes('q.krxTradingValue') && optSrc.includes('TV_LOW_THRESHOLD = 1e8') && optSrc.includes('유동성 낮음') &&
    optSrc.includes('.opttv-row') && optSrc.includes('.opttv-row .tv-low') && optSrc.includes('var(--warn-bg)') && optSrc.includes('var(--warn-fg)') &&
    optSrc.includes('일봉 종가×거래량 근사') && optSrc.includes('오늘 봉 제외') && optSrc.includes('KRX 정규장 누적 거래대금'));
  check('종목 클릭 → /terminal.html?code={코드}&preset=optimal 이동', optSrc.includes("'terminal.html?code=' + encodeURIComponent(code) + '&preset=optimal'") && optSrc.includes('openTerminal('));
  check('참고용 스크리닝 · 투자 권유 아님 안내 문구', optSrc.includes('투자 권유가 아닙니다') && optSrc.includes('참고용 스크리닝 기준') && optSrc.includes('수익 보장이 아닙니다'));
  check('모바일 390px 가로 넘침 방지 CSS — overflow-wrap:anywhere · min-width:0 · 1열 그리드', optSrc.includes('overflow-wrap:anywhere') && optSrc.includes('min-width:0') && optSrc.includes('grid-template-columns:minmax(0,1fr)') && optSrc.includes('@media (max-width:560px)') && optSrc.includes('max-width:100%'));
  check('terminal-shell.js 전역 탭 — 종합(optimal.html)이 터미널 다음·계산기 앞(공개)', /\{ key: 'optimal',\s*href: 'optimal\.html',\s*label: '종합' \}/.test(shellJs) && shellJs.indexOf("key: 'terminal'") < shellJs.indexOf("key: 'optimal'") && shellJs.indexOf("key: 'optimal'") < shellJs.indexOf("key: 'calculator'") && !/key: 'optimal'[^}]*owner/.test(shellJs));
  check('server.js — GET /optimal.html 라우트 · GET /api/optimal-signals 라우트 · 15분 캐시/3분 쿨다운/동시성 4/최대 30 · 관심종목 몫 상한 12', srvSrc.includes("app.get('/optimal.html'") && srvSrc.includes("app.get('/api/optimal-signals'") && srvSrc.includes('OPTIMAL_CACHE_MS = 15 * 60 * 1000') && srvSrc.includes('OPTIMAL_REFRESH_COOLDOWN_MS = 3 * 60 * 1000') && srvSrc.includes('OPTIMAL_CONCURRENCY = 4') && srvSrc.includes('OPTIMAL_MAX_STOCKS = 30') && srvSrc.includes('OPTIMAL_WATCHLIST_MAX = 12') && srvSrc.includes('OPTIMAL_BARS = 180'));
  check('SCORING MODEL — Squeeze 1차 선취매(하늘색 전환)·2차 발산돌파 기준 한 줄 반영', optSrc.includes('1차 선취매') && optSrc.includes('2차 발산돌파') && optSrc.includes('연한 하늘색 전환 첫 1~3봉') && optSrc.includes('응축 해제↑') && optSrc.includes('장기 둔화 8'));
  check('terminal.html preset=optimal — fib·sqz·st·ut·sma 자동 ON 배선', termSrc.includes("if (preset === 'optimal'){") && termSrc.includes("['fib', 'sqz', 'st', 'ut', 'sma'].forEach") && termSrc.includes('applyUrlPreset();'));

  /* ══════════════ 2. composite-signal.js 단위 검사 ══════════════ */

  console.log('\n[2] composite-signal.js — 점수·5개 항목 일치 단위 테스트');
  const CS = require('./composite-signal.js');
  check('UMD · 가중치 합계 100 (가치 25 · 수급 15 · 파동 20 · Squeeze 20 · 추세 20)',
    CS.WEIGHTS.value === 25 && CS.WEIGHTS.flow === 15 && CS.WEIGHTS.wave === 20 && CS.WEIGHTS.squeeze === 20 && CS.WEIGHTS.trend === 20 && Object.values(CS.WEIGHTS).reduce((a, b) => a + b, 0) === 100 && typeof CS.evaluateSignal === 'function' && compSrc.includes("root.CompositeSignal = mod"));
  check('투자 권유 아님·참고용 스크리닝 안내 문구 포함', CS.DISCLAIMER.includes('투자 권유가 아닙니다') && CS.DISCLAIMER.includes('참고용 스크리닝 기준') && CS.DISCLAIMER.includes('미래 수익을 보장하지 않'));

  const v1 = CS.scoreValue(-31), v2 = CS.scoreValue(-6), v3 = CS.scoreValue(12), v4 = CS.scoreValue(null);
  check('가치(25점) — 저평가 -31% 만점 25점 · pass true · label "저평가 -31%"', v1.pass === true && v1.score === 25 && v1.label === '저평가 -31%' && v1.weight === 25, v1);
  check('가치(25점) — 저평가 폭에 비례(-6% → 5점) · 고평가/결측은 0점 fail', v2.pass === true && v2.score === 5 && v3.pass === false && v3.score === 0 && v4.pass === false && v4.score === 0 && /고평가/.test(v3.label) && /데이터 없음/.test(v4.label), { v2, v3, v4 });

  const barsUp = makeBars('up'), barsDown = makeBars('down'), barsPull = makeBars('pullback'), barsQuad = makeBars('quad'), barsFlatUp = makeBars('flatup');
  const f1 = CS.scoreFlow({ flowStrength: 0.05, volumeRatio: 1.5, shortReturnPct: 6 }, barsUp);
  const f2 = CS.scoreFlow({ flowStrength: -0.02, volumeRatio: 0.8, shortReturnPct: -3 }, barsDown);
  const f3 = CS.scoreFlow(null, []);
  check('수급·모멘텀(15점) — 순매수+거래량+단기상승 모두 충족 → 15점 pass true', f1.pass === true && f1.score === 15 && f1.label === '순매수 동반', f1);
  check('수급·모멘텀(15점) — 순매도·거래량 감소·하락 → pass false · 데이터 없음 처리', f2.pass === false && f3.pass === false && f3.score === 0 && /데이터 없음/.test(f3.label), { f2, f3 });

  const wPull = CS.scoreWave(barsPull), wQuad = CS.scoreWave(barsQuad), wUp = CS.scoreWave(barsUp), wDown = CS.scoreWave(barsDown);
  check('피보나치 파동(20점) — 최근 15봉 내 2파 눌림 매수(▲) → 20점 · label "2파 눌림"', wPull.pass === true && wPull.score === 20 && wPull.label === '2파 눌림' && wPull.tag === '2파', wPull);
  check('피보나치 파동(20점) — 3파 돌파 → 20점 · label "3파 돌파"', wQuad.pass === true && wQuad.score === 20 && wQuad.label === '3파 돌파', wQuad);
  check('피보나치 파동(20점) — waveGuide 상승 추세 지지/초입 구간도 통과 · 하락 추세는 fail', wUp.pass === true && wUp.score === 20 && /파동/.test(wUp.label) && wDown.pass === false && wDown.score === 0, { wUp, wDown });

  const sQuad = CS.scoreSqueeze(barsQuad), sPull = CS.scoreSqueeze(barsPull), sFlatUp = CS.scoreSqueeze(barsFlatUp), sDown = CS.scoreSqueeze(barsDown);
  const sFire = CS.scoreSqueeze(SQUEEZE_FIX.fireUp), sZero = CS.scoreSqueeze(SQUEEZE_FIX.zeroCross), sTurnOn = CS.scoreSqueeze(SQUEEZE_FIX.turnUpOn), sTurnOff = CS.scoreSqueeze(SQUEEZE_FIX.turnUpOff);
  check('Squeeze 최고(20점, pass) — 발산돌파: fireUp(응축 해제 상방 발산) → 20점 · "SQZ 발산돌파"', sFire.pass === true && sFire.score === 20 && sFire.label === 'SQZ 발산돌파' && sFire.tier === 'fireUp', sFire);
  check('Squeeze 최고(20점, pass) — 발산돌파: zeroCrossUp(0선 상향 돌파) + 양수 lime 가속 확인 → 20점 · "SQZ 발산돌파"', sZero.pass === true && sZero.score === 20 && sZero.label === 'SQZ 발산돌파' && sZero.tier === 'zeroCrossUp' && /lime/.test(sZero.confirm || ''), sZero);
  check('Squeeze 높음(18점, pass) — 선취매(전환): turnUp1(진한 파랑 → 연한 하늘색 전환 첫 봉) + 응축 ON → 18점 · "SQZ 선취매(전환)"', sTurnOn.pass === true && sTurnOn.score === 18 && sTurnOn.label === 'SQZ 선취매(전환)' && sTurnOn.tier === 'turnUp1' && /응축 ON/.test(sTurnOn.detail), sTurnOn);
  check('Squeeze 선취매(전환) — 응축 해제 상태의 하늘색 전환 첫 봉은 16점 · 같은 "SQZ 선취매(전환)"', sTurnOff.pass === true && sTurnOff.score === 16 && sTurnOff.label === 'SQZ 선취매(전환)' && /응축 해제/.test(sTurnOff.detail), sTurnOff);
  check('Squeeze 보통(16점, pass) — 양수 상승 가속(lime) → 16점 · "SQZ 상승가속"', sQuad.pass === true && sQuad.score === 16 && sQuad.label === 'SQZ 상승가속', sQuad);
  check('Squeeze 보통(14점, pass) — 응축 해제(sqzOff) → 14점 · "SQZ 응축해제"', sFlatUp.pass === true && sFlatUp.score === 14 && sFlatUp.label === 'SQZ 응축해제' && sFlatUp.tier === 'sqzOff', sFlatUp);
  check('Squeeze 약함(8점, fail) — 이미 4봉 이상 이어진 maroon(장기 둔화) → 8점 fail · "SQZ 둔화 지속"', sPull.pass === false && sPull.score === 8 && sPull.label === 'SQZ 둔화 지속' && /(\d+)봉째/.test(sPull.detail) && Number((sPull.detail.match(/(\d+)봉째/) || [])[1]) >= 4, sPull);
  check('Squeeze 0점(fail) — 하락 가속(red) → 0점 · "SQZ 하락가속"', sDown.pass === false && sDown.score === 0 && sDown.label === 'SQZ 하락가속', sDown);
  check('Squeeze 가중치 서열 — 발산돌파 20 > 선취매 18 > 상승가속 16 > 응축해제 14 > 장기 둔화 8 > 하락가속 0', sFire.score > sTurnOn.score && sTurnOn.score > sQuad.score && sQuad.score > sFlatUp.score && sFlatUp.score > sPull.score && sPull.score > sDown.score, [sFire.score, sTurnOn.score, sQuad.score, sFlatUp.score, sPull.score, sDown.score]);

  const tUp = CS.scoreTrend(barsUp), tDown = CS.scoreTrend(barsDown), tPull = CS.scoreTrend(barsPull);
  check('추세 전환(20점) — SuperTrend 상승 추세/BUY → 20점 · "ST 상승추세"', tUp.pass === true && tUp.score === 20 && /^ST /.test(tUp.label), tUp);
  check('추세 전환(20점) — 하락 추세(2파 눌림 조정 포함) → fail 0점', tDown.pass === false && tDown.score === 0 && tPull.pass === false && tPull.score === 0, { tDown, tPull });

  const allPass = CS.evaluateSignal({ code: '005930', name: '삼성전자', price: 70000, fairPrice: 100000, flow: { flowStrength: 0.05, volumeRatio: 1.5, shortReturnPct: 6 }, bars: barsUp });
  const itemSum = Object.values(allPass.items).reduce((s, it) => s + it.score, 0);
  check('evaluateSignal — 5개 항목 모두 충족: totalScore 94(가치 25 + 수급 15 + 파동 20 + SQZ 응축해제 14 + 추세 20) · matchCount 5/5 · 괴리율 -30% 자동 계산', allPass.totalScore === 94 && allPass.maxMatches === 5 && allPass.matchCount === 5 && allPass.gapPct === -30 && itemSum === allPass.totalScore && allPass.items.squeeze.score === 14 && allPass.disclaimer === CS.DISCLAIMER, { total: allPass.totalScore, match: allPass.matchCount, gap: allPass.gapPct });
  check('evaluateSignal — 각 항목에 pass(boolean)·score(number)·label(string) 반환', ['value', 'flow', 'wave', 'squeeze', 'trend'].every(k => { const it = allPass.items[k]; return it && typeof it.pass === 'boolean' && typeof it.score === 'number' && it.score >= 0 && it.score <= it.weight && typeof it.label === 'string' && it.label.length > 0; }));
  const bad = CS.evaluateSignal({ code: '000660', name: 'SK하이닉스', price: 120000, fairPrice: 100000, flow: { flowStrength: -0.05, volumeRatio: 1.46, shortReturnPct: -4 }, bars: barsDown });
  check('evaluateSignal — 고평가·수급 약세·하락 추세: 낮은 점수(≤30) · 일치 1개 이하 · 가치 fail', bad.totalScore <= 30 && bad.matchCount <= 1 && bad.items.value.pass === false && bad.gapPct === 20, { total: bad.totalScore, match: bad.matchCount, gap: bad.gapPct });
  const empty = CS.evaluateSignal({ code: '999999', name: '빈종목', price: null, fairPrice: null, flow: null, bars: [] });
  check('evaluateSignal — 데이터 없음/빈 봉일 때 예외 없이 0점·0/5·각 항목 fail', empty.totalScore === 0 && empty.matchCount === 0 && ['value', 'flow', 'wave', 'squeeze', 'trend'].every(k => empty.items[k].pass === false && empty.items[k].score === 0));

  /* ══════════════ 2-2. 거래대금 표시 단위·곱수·행 렌더 단위 테스트(optimal.html 인라인 함수) ══════════════ */

  console.log('\n[2-2] 거래대금 한국식 단위·평균 대비 배수·행 렌더 단위 테스트');
  {
    const fnNames = ['fmtTradingValueKorean', 'fmtTurnoverRatio', 'turnoverInfo', 'turnoverRowHtml'];
    const fnCode = fnNames.map(n => extractInlineFn(optSrc, n));
    check('optimal.html 인라인 거래대금 함수 4개 추출 가능', fnCode.every(t => typeof t === 'string' && t.length > 10), fnNames.filter((n, i) => !fnCode[i]));
    const inlineNum = v => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return isFinite(n) ? n : null; };
    const inlineEsc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const TV = new Function('num', 'esc', 'var TV_LOW_THRESHOLD = 1e8;\n' + fnCode.join('\n') +
      '\nreturn { fmtTradingValueKorean: fmtTradingValueKorean, fmtTurnoverRatio: fmtTurnoverRatio, turnoverInfo: turnoverInfo, turnoverRowHtml: turnoverRowHtml };')(inlineNum, inlineEsc);
    const f = TV.fmtTradingValueKorean;
    check('fmtTradingValueKorean — 1조 이상 "1.2조" · 100조 이상 "1,234조"', f(1.2e12) === '1.2조' && f(1.4796e12) === '1.5조' && f(1234e12) === '1,234조', [f(1.2e12), f(1.4796e12), f(1234e12)]);
    check('fmtTradingValueKorean — 1억 이상 "12.3억" / "1,234억"', f(1.23e9) === '12.3억' && f(1.234e11) === '1,234억' && f(4.8e8) === '4.8억', [f(1.23e9), f(1.234e11), f(4.8e8)]);
    check('fmtTradingValueKorean — 1억 미만 "8,500만" / "340만" / "0원" / "5,000원"', f(8.5e7) === '8,500만' && f(3.4e6) === '340만' && f(0) === '0원' && f(5000) === '5,000원', [f(8.5e7), f(3.4e6), f(0), f(5000)]);
    check('fmtTradingValueKorean — 값 없음·음수·NaN → null(가짜 0원 금지)', f(null) === null && f(undefined) === null && f('') === null && f(-5) === null && f('abc') === null);
    const r = TV.fmtTurnoverRatio;
    check('fmtTurnoverRatio — 1 미만 0.25× · 1~10 2.3× · 10 이상 12× · 0/음수/null null', r(0.25) === '0.25×' && r(2.34) === '2.3×' && r(12.6) === '13×' && r(0) === null && r(-1) === null && r(null) === null, [r(0.25), r(2.34), r(12.6)]);
    const both = TV.turnoverRowHtml({ today: 1.2e8, avg: 4.8e8, days: 20 }, 'opt');
    check('turnoverRowHtml — 오늘 1.2억 · 20일 평균 4.8억 · 0.25× (1억 이상이라 유동성 낮음 없음)',
      both.includes('opttv-row opt') && both.includes('>오늘<') && both.includes('1.2억') && both.includes('20일 평균') && both.includes('4.8억') &&
      both.includes('>0.25×<') && both.includes('KRX 정규장 누적 실값') && both.includes('종가×거래량 근사') && !both.includes('유동성 낮음'), both);
    const low = TV.turnoverRowHtml({ today: 3.4e6, avg: 8.5e7, days: 20 }, 'opt');
    check('turnoverRowHtml — 평균 1억 미만이면 앰버 톤 "유동성 낮음" 배지 · 340만/8,500만 · 0.04×',
      low.includes('tv-low') && low.includes('유동성 낮음') && low.includes('340만') && low.includes('8,500만') && low.includes('0.04×'), low);
    const partialDays = TV.turnoverRowHtml({ today: null, avg: 1.2e12, days: 5 }, 'trk');
    check('turnoverRowHtml — 오늘 값 없으면 오늘·배수·앞 구분점 생략 · 데이터 부족 시 "5일 평균" · 1.2조', partialDays.includes('5일 평균') && partialDays.includes('1.2조') && !partialDays.includes('>오늘<') && !partialDays.includes('tv-ratio') && !partialDays.includes('tv-sep'), partialDays);
    const onlyToday = TV.turnoverRowHtml({ today: 8.5e7, avg: null, days: 0 }, 'trk');
    check('turnoverRowHtml — 평균 없으면 평균 항목·배지 생략하고 오늘만 표시', onlyToday.includes('>오늘<') && onlyToday.includes('8,500만') && !onlyToday.includes('평균') && !onlyToday.includes('tv-low'), onlyToday);
    check('turnoverRowHtml — 둘 다 없으면 빈 문자열(가짜 0원 표시 없음)', TV.turnoverRowHtml({ today: null, avg: null, days: 0 }, 'opt') === '' && TV.turnoverRowHtml({}, 'opt') === '');
  }

  /* ══════════════ 3. 서버 기동 + /optimal.html · GET /api/optimal-signals ══════════════ */

  console.log('\n[3] GET /optimal.html · GET /api/optimal-signals');
  fs.writeFileSync(process.env.WATCHLIST_FILE, JSON.stringify(WATCHLIST));
  fs.writeFileSync(process.env.INTRADAY_STATE_FILE, JSON.stringify(INTRADAY_STATE));

  const realFetch = globalThis.fetch;
  const server = require('./server.js');
  const base = 'http://127.0.0.1:' + process.env.PORT;

  {
    console.log('\n[3-1] 거래대금 계산 단위 테스트 — toWonAmount · avgTradingValueFromBars · attachAvgTradingValue');
    check('toWonAmount — 원시값 우선 · "1조 4,796억" 복합 단위 · "1,144억" · "340만" · "0원" · 무효 "-"/빈값 → null',
      server.toWonAmount('1479569000000', '1조 4,796억') === 1479569000000 &&
      server.toWonAmount(null, '1조 4,796억') === 1479600000000 &&
      server.toWonAmount(null, '1,144억') === 114400000000 &&
      server.toWonAmount(null, '2,730억') === 273000000000 &&
      server.toWonAmount(null, '340만') === 3400000 &&
      server.toWonAmount(null, '0원') === 0 &&
      server.toWonAmount(null, '-') === null && server.toWonAmount(null, '') === null && server.toWonAmount(null, null) === null,
      [server.toWonAmount(null, '1조 4,796억'), server.toWonAmount(null, '1,144억'), server.toWonAmount(null, '-')]);
    const tvBars = [];
    for (let i = 1; i <= 25; i++) tvBars.push({ date: '2026-11-' + String(i).padStart(2, '0'), close: 1000 * i, volume: 10 * i });
    tvBars.push({ date: '2026-12-28', close: 99999, volume: 99999 });   // 오늘(장중) 봉 — 평균에서 제외
    const tv1 = server.avgTradingValueFromBars(tvBars, { today: '2026-12-28' });
    // 최근 완료 20거래일 = 11-06..11-25 (i=6..25): close×volume = 1000i × 10i = 10000·i²
    const expSum = Array.from({ length: 20 }, (_, k) => 10000 * (6 + k) * (6 + k)).reduce((a, b) => a + b, 0);
    check('avgTradingValueFromBars — 오늘 봉 제외 · 최근 완료 20거래일 종가×거래량 평균 · days 20 · 기간 · basis close_x_volume',
      tv1 && tv1.days === 20 && tv1.avg === expSum / 20 && tv1.basis === 'close_x_volume' && tv1.fromDate === '2026-11-06' && tv1.toDate === '2026-11-25', tv1);
    check('avgTradingValueFromBars — 오늘 날짜 봉을 오늘로 넣지 않음(오늘 봉 있으면 toDate가 어제 이전)', tv1.toDate < '2026-12-28');
    const tv5 = server.avgTradingValueFromBars(tvBars.slice(0, 5), { today: '2026-12-28' });
    check('avgTradingValueFromBars — 데이터 부족(5거래일) → 실제 보유 일수 5일 평균', tv5 && tv5.days === 5 && tv5.avg === (10000 * (1 + 4 + 9 + 16 + 25)) / 5 && tv5.fromDate === '2026-11-01' && tv5.toDate === '2026-11-05', tv5);
    const tvBad = server.avgTradingValueFromBars([
      { date: '2026-12-24', close: 1000, volume: 0 }, { date: '2026-12-25', close: null, volume: 100 }, { date: '2026-12-26', close: 2000, volume: 50 }, null,
    ], { today: '2026-12-28' });
    check('avgTradingValueFromBars — 거래량 0·종가 null 봉은 건너뛰고 유효 봉만 평균(days 1)', tvBad && tvBad.days === 1 && tvBad.avg === 100000 && tvBad.fromDate === '2026-12-26', tvBad);
    check('avgTradingValueFromBars — 빈 배열·비배열 → null', server.avgTradingValueFromBars([], { today: '2026-12-28' }) === null && server.avgTradingValueFromBars(null) === null);
    const att = server.attachAvgTradingValue({ code: '005930' }, tvBars, { today: '2026-12-28' });
    check('attachAvgTradingValue — avgTradingValue20d(반올림 원)·avgTradingValueDays·basis·from·to 필드를 덧붙임',
      att.code === '005930' && att.avgTradingValue20d === expSum / 20 && att.avgTradingValueDays === 20 && att.avgTradingValueBasis === 'close_x_volume' &&
      att.avgTradingValueFrom === '2026-11-06' && att.avgTradingValueTo === '2026-11-25', att);
    const attEmpty = server.attachAvgTradingValue({}, [], { today: '2026-12-28' });
    check('attachAvgTradingValue — 봉 없음 → avgTradingValue20d null · days 0 · basis null(가짜 0 금지)',
      attEmpty.avgTradingValue20d === null && attEmpty.avgTradingValueDays === 0 && attEmpty.avgTradingValueBasis === null && attEmpty.avgTradingValueFrom === null && attEmpty.avgTradingValueTo === null, attEmpty);
  }

  const calls = { chart: 0, trend: 0, byCode: {} };
  let activeUp = 0, maxUpActive = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('api.finance.naver.com/siseJson.naver')) {
      calls.chart++;
      const code = (u.match(/[?&]symbol=(\d{6})/) || [])[1] || '';
      calls.byCode[code] = calls.byCode[code] || { chart: 0, trend: 0 };
      calls.byCode[code].chart++;
      activeUp++; maxUpActive = Math.max(maxUpActive, activeUp);
      await sleep(8);
      activeUp--;
      return textRes(200, chartApiText(code));
    }
    if (u.includes('m.stock.naver.com/api/stock/') && u.includes('/trend')) {
      calls.trend++;
      const code = (u.match(/\/api\/stock\/(\d{6})\/trend/) || [])[1] || '';
      calls.byCode[code] = calls.byCode[code] || { chart: 0, trend: 0 };
      calls.byCode[code].trend++;
      activeUp++; maxUpActive = Math.max(maxUpActive, activeUp);
      await sleep(8);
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
  check('테스트 서버 기동', ready === true);
  if (!ready) throw new Error('server did not start');

  {
    // mapLimit 동시성 제한 단위 검사
    let act = 0, mx = 0;
    const mr = await server.mapLimit(Array.from({ length: 12 }, (_, i) => i), 4, async (x) => {
      act++; mx = Math.max(mx, act);
      await sleep(10);
      act--;
      return x * 2;
    });
    check('mapLimit — 동시 실행 4개 제한 · 결과 순서 보존', mx <= 4 && mr.length === 12 && mr.every((v, i) => v === i * 2), { mx });

    // pickOptimalUniverse — 최대 30개·중복 제거·관심종목→저평가 신호(괴리율 큰 순)
    const bigWatch = { categories: [{ id: 'c', name: 'c', stocks: Array.from({ length: 40 }, (_, i) => ({ code: String(100000 + i), name: 'W' + i })) }] };
    const capped = server.pickOptimalUniverse(bigWatch, null);
    check('pickOptimalUniverse — 관심종목 40개여도 관심종목 몫 상한(12개)로 제한 · 중복 제거', capped.length === server.OPTIMAL_WATCHLIST_MAX && capped.length === 12 && new Set(capped.map(x => x.code)).size === 12, capped.length);
    const twoCats = { categories: [
      { id: 'a', name: 'A', stocks: [{ code: '000001', name: 'A1' }, { code: '000002', name: 'A2' }] },
      { id: 'b', name: 'B', stocks: [{ code: '000011', name: 'B1' }, { code: '000012', name: 'B2' }] },
    ] };
    const rr = server.pickOptimalUniverse(twoCats, null);
    check('pickOptimalUniverse — 섹터를 번갈아 라운드로빈(A1,B1,A2,B2)', rr.map(x => x.code).join(',') === '000001,000011,000002,000012', rr.map(x => x.code));
    const smallWatch = { categories: [{ id: 'c', name: 'c', stocks: [{ code: '005930', name: '삼성전자' }] }] };
    const fakeState = { signals: { undervalued: [
      { code: '111111', name: 'A', gapPct: -10 },
      { code: '222222', name: 'B', gapPct: -40 },
      { code: '333333', name: 'C', gapPct: -25 },
      { code: '005930', name: '삼성전자', gapPct: -30 },
    ] }, snapshot: { '444444': { price: 50, fairPrice: 100 }, '555555': { price: 120, fairPrice: 100 } } };
    const picked = server.pickOptimalUniverse(smallWatch, fakeState);
    check('pickOptimalUniverse — 관심종목 우선 · 저평가 신호/스냅샷은 괴리율 큰 순으로 추가 · 고평가 스냅샷 제외', picked.map(x => x.code).join(',') === '005930,222222,333333,111111,444444', picked.map(x => x.code + ':' + x.origin));

    const page = await http('GET', '/optimal.html');
    check('GET /optimal.html — 공개 200 HTML · Cache-Control no-store', page.status === 200 && /text\/html/.test(page.headers.get('content-type') || '') && page.text.includes('종합 최적화 모델') && page.text.includes('id="optFilters"') && /no-store/.test(page.headers.get('cache-control') || ''), page.status);

    calls.chart = 0; calls.trend = 0; calls.byCode = {};
    const first = await http('GET', '/api/optimal-signals');
    const res = (first.json && first.json.results) || [];
    check('GET /api/optimal-signals — 200 · ok true · cached false · 결과 4종목', first.status === 200 && first.json.ok === true && first.json.cached === false && res.length === 4, { status: first.status, n: res.length });
    check('대상 종목 — 관심종목 3 + 저평가 신호/스냅샷 373220(LG에너지솔루션)', res.map(r => r.code).sort().join(',') === '000660,005930,207940,373220' && res.some(r => r.code === '373220' && r.name === 'LG에너지솔루션' && r.origin === 'undervalued'));
    check('종합 점수 내림차순 정렬 · totalScore 0~100 · matchCount 0~5', res.every((r, i) => r.totalScore >= 0 && r.totalScore <= 100 && r.matchCount >= 0 && r.matchCount <= 5 && (i === 0 || res[i - 1].totalScore >= r.totalScore)));
    check('각 결과 — 종목명·코드·현재가·적정가·괴리율 + items 5개 항목(pass·score·label)', res.every(r => r.code && r.name && typeof r.price === 'number' && typeof r.fairPrice === 'number' && typeof r.gapPct === 'number' && ['value', 'flow', 'wave', 'squeeze', 'trend'].every(k => { const it = r.items[k]; return it && typeof it.pass === 'boolean' && typeof it.score === 'number' && typeof it.label === 'string'; })));
    const upDoneBars = makeBars('up').filter(b => b.date < server.kstDate());
    const expAvgUp = Math.round(upDoneBars.slice(-20).reduce((a, b) => a + b.close * b.volume, 0) / 20);
    check('각 결과 — avgTradingValue20d(최근 완료 20거래일 종가×거래량 평균·오늘 봉 제외) · avgTradingValueDays 20 · basis close_x_volume · 기간',
      res.every(r => typeof r.avgTradingValue20d === 'number' && r.avgTradingValue20d > 0 && r.avgTradingValueDays === 20 && r.avgTradingValueBasis === 'close_x_volume' && typeof r.avgTradingValueFrom === 'string' && typeof r.avgTradingValueTo === 'string') &&
      res.find(r => r.code === '005930').avgTradingValue20d === expAvgUp &&
      res.find(r => r.code === '005930').avgTradingValueTo === upDoneBars[upDoneBars.length - 1].date &&
      res.find(r => r.code === '005930').avgTradingValueFrom === upDoneBars[upDoneBars.length - 20].date,
      { got: res.find(r => r.code === '005930').avgTradingValue20d, exp: expAvgUp, days: res.find(r => r.code === '005930').avgTradingValueDays, to: res.find(r => r.code === '005930').avgTradingValueTo });
    const s005930 = res.find(r => r.code === '005930');
    const s000660 = res.find(r => r.code === '000660');
    const s207940 = res.find(r => r.code === '207940');
    check('삼성전자(005930) — 저평가 -30%·수급 순매수·상승 추세: 5/5 충족 · totalScore ≥ 90', s005930 && s005930.matchCount === 5 && s005930.totalScore >= 90 && s005930.gapPct === -30 && s005930.items.value.label === '저평가 -30%' && s005930.price === 70000 && s005930.fairPrice === 100000, s005930 && { total: s005930.totalScore, match: s005930.matchCount, items: Object.fromEntries(Object.entries(s005930.items).map(([k, v]) => [k, v.label + ':' + v.pass + ':' + v.score])) });
    check('SK하이닉스(000660) — 고평가 +20%·수급 약세·하락 추세: 낮은 점수 · Samsung보다 낮음', s000660 && s000660.matchCount <= 1 && s000660.totalScore <= 30 && s005930.totalScore > s000660.totalScore && s000660.items.value.pass === false, s000660 && { total: s000660.totalScore, match: s000660.matchCount });
    check('삼성바이오로직스(207940) — 저평가 -25% + 2파 눌림 + SQZ 둔화 지속(8점 fail) → 3/5 충족', s207940 && s207940.matchCount === 3 && s207940.items.wave.label === '2파 눌림' && s207940.items.value.pass === true && s207940.items.trend.pass === false && s207940.items.squeeze.label === 'SQZ 둔화 지속' && s207940.items.squeeze.score === 8 && s207940.items.squeeze.pass === false, s207940 && { total: s207940.totalScore, match: s207940.matchCount, items: Object.fromEntries(Object.entries(s207940.items).map(([k, v]) => [k, v.label + ':' + v.pass + ':' + v.score])) });
    check('요약 summary — scanned 4 · matched4 2(삼성전자·LG에너지솔루션) · matched3 3 · universe 4', first.json.summary && first.json.summary.universe === 4 && first.json.summary.scanned === 4 && first.json.summary.matched4 === 2 && first.json.summary.matched3 === 3 && first.json.sourceStateAt === INTRADAY_STATE.updatedAt && first.json.options.regime === 'up' && first.json.options.kbasePct === 4.64, first.json.summary);
    check('응답에 투자 권유 아님 안내 문구(disclaimer) 포함', typeof first.json.disclaimer === 'string' && first.json.disclaimer.includes('투자 권유가 아닙니다') && first.json.disclaimer.includes('참고용 스크리닝 기준'));
    check('일봉 180봉·수급 1회씩 업스트림 호출(4종목) · 동시 요청은 4종목 내', calls.chart === 4 && calls.trend === 4 && Object.keys(calls.byCode).length === 4 && maxUpActive <= 8, { calls, maxUpActive });

    const second = await http('GET', '/api/optimal-signals');
    check('15분 메모리 캐시 — 두 번째 요청 cached:true · 업스트림 재호출 없음', second.status === 200 && second.json.cached === true && calls.chart === 4 && calls.trend === 4 && second.json.results.length === 4, { cached: second.json.cached, calls });

    const refreshBlocked = await http('GET', '/api/optimal-signals?refresh=1', undefined, { noAuth: true });
    check('?refresh=1 인증 없이 — 전체 잠금 후 401(재계산/업스트림 없음)', refreshBlocked.status === 401 && calls.chart === 4 && calls.trend === 4, { s: refreshBlocked.status, calls });

    const basic = 'Basic ' + Buffer.from('owner:testpass').toString('base64');
    const ownerRefresh = await http('GET', '/api/optimal-signals?refresh=1', { Authorization: basic });
    check('?refresh=1 소유자(Basic) — 쿨다운 무시하고 재계산(cached:false · refreshSkipped 없음)', ownerRefresh.status === 200 && ownerRefresh.json.cached === false && ownerRefresh.json.refreshSkipped === undefined && ownerRefresh.json.results.length === 4, { cached: ownerRefresh.json.cached, skipped: ownerRefresh.json.refreshSkipped });

    server.__ageOptimalCache(server.OPTIMAL_REFRESH_COOLDOWN_MS + 1000);
    const coolRefresh = await http('GET', '/api/optimal-signals?refresh=1');
    check('?refresh=1 쿨다운 경과 후에는 재계산 허용(cached:false)', coolRefresh.status === 200 && coolRefresh.json.cached === false && coolRefresh.json.refreshSkipped === undefined, { cached: coolRefresh.json.cached, skipped: coolRefresh.json.refreshSkipped });

    server.__ageOptimalCache(server.OPTIMAL_CACHE_MS + 1000);
    const expired = await http('GET', '/api/optimal-signals');
    check('15분 캐시 만료 후 일반 요청도 재계산(cached:false)', expired.status === 200 && expired.json.cached === false, expired.json.cached);
  }

  console.log('\n[4] 정리');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  console.log('\n' + (fail ? fail + '건 실패' : '전부 통과') + ` (${pass}개 확인)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('테스트 실행 중 오류:', e);
  process.exit(1);
});
