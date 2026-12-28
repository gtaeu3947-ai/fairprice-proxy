/**
 * 터미널(/terminal.html) 및 공개 읽기 API 테스트
 *
 *  1) 정적 페이지 검사 — terminal.html 구성 요소·정책 문구·내비게이션 링크
 *  2) GET /terminal.html 라우트 (공개) 및 기존 소유자 전용 인증 규칙 유지
 *  3) GET /api/chart/:code   — 네이버 차트 API 파싱·캐시·HTML 대체 경로·실패 처리
 *  4) GET /api/market-strip  — KOSPI·KOSDAQ 지수 파싱·캐시·부분 실패
 *  5) GET /api/terminal/flow/:code — 수급 파싱·기간 절단·캐시·데이터 없음
 *
 * 실제 네이버에는 접속하지 않는다. 모든 업스트림 응답은 이 파일 안의 mock이다.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const IND = require('./public/indicators.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-terminal-'));
process.env.WATCHLIST_FILE = path.join(tmpDir, 'watchlist.json');
process.env.INTRADAY_STATE_FILE = path.join(tmpDir, 'intraday-state.json');
process.env.FAIRPRICE_DATA_DIR = tmpDir;
process.env.STATS_USER = 'owner';
process.env.STATS_PASS = 'testpass';
process.env.PORT = '39992';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.UPSTASH_URL;
delete process.env.UPSTASH_TOKEN;

let fail = 0, pass = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + JSON.stringify(detail === undefined ? null : detail).slice(0, 400)); }
  else { pass++; console.log('  OK    ' + name); }
}
function near(a, b, eps) { return a != null && b != null && Math.abs(a - b) <= (eps == null ? 0.01 : eps); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ───────────── 업스트림 mock 데이터 ───────────── */

function ymd(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}
function dash(ymdStr) { return `${ymdStr.slice(0, 4)}-${ymdStr.slice(4, 6)}-${ymdStr.slice(6, 8)}`; }

// 최근 평일 120거래일 (최신이 마지막)
const CHART_DATES = (() => {
  const out = [];
  let d = new Date(2026, 11, 18); // 2026-12-18
  while (out.length < 120) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) out.unshift(ymd(d));
    d = new Date(d.getTime() - 86400000);
  }
  return out;
})();
const CHART_ROWS = CHART_DATES.map((dt, i) => {
  const close = 150000 + ((i * 7919) % 40000);
  const open = close - 1000 + ((i * 31) % 2000);
  const high = Math.max(open, close) + 900;
  const low = Math.min(open, close) - 700;
  const vol = 12000000 + ((i * 977) % 8000000);
  return { date: dt, open, high, low, close, volume: vol };
});
function chartApiText() {
  const lines = ["[['날짜', '시가', '고가', '저가', '종가', '거래량', '외국인소진율']"];
  CHART_ROWS.forEach(r => {
    lines.push(`["${r.date}", ${r.open}, ${r.high}, ${r.low}, ${r.close}, ${r.volume}, 45.61]`);
  });
  lines.push(']');
  return lines.join('\n');
}
function htmlFallbackPage() {
  const rows = CHART_ROWS.slice(-10).reverse().map(r => {
    const dot = `${r.date.slice(0, 4)}.${r.date.slice(4, 6)}.${r.date.slice(6, 8)}`;
    const fmt = n => Math.round(n).toLocaleString('en-US');
    return `<tr><td>${dot}</td><td>${fmt(r.close)}</td><td>-1,200</td><td>${fmt(r.open)}</td><td>${fmt(r.high)}</td><td>${fmt(r.low)}</td><td>${fmt(r.volume)}</td></tr>`;
  }).join('\n');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><table class="type_2">
  <tr><th>날짜</th><th>종가</th><th>전일비</th><th>시가</th><th>고가</th><th>저가</th><th>거래량</th></tr>
  ${rows}</table></body></html>`;
}

// 최근 20거래일 수급 (최신이 index 0)
const TREND_ROWS = (() => {
  const out = [];
  const dates = CHART_DATES.slice(-20).reverse();
  dates.forEach((dt, i) => {
    const inst = i === 0 ? -315112 : (i % 3 === 0 ? -500000 - i * 11000 : 900000 + i * 133000);
    const frn = i === 0 ? -388332 : (i % 2 === 0 ? 250000 + i * 31000 : -1200000 - i * 41000);
    out.push({
      itemCode: '005930',
      bizdate: dt,
      foreignerPureBuyQuant: frn.toLocaleString('en-US'),
      foreignerHoldRatio: '45.61%',
      organPureBuyQuant: (inst > 0 ? '+' : '') + inst.toLocaleString('en-US'),
      individualPureBuyQuant: '+100',
      closePrice: '177,800',
      compareToPreviousClosePrice: '-1,200',
      compareToPreviousPrice: { code: '5', text: '하락', name: 'FALLING' },
      accumulatedTradingVolume: (17000000 + i * 113000).toLocaleString('en-US'),
    });
  });
  return out;
})();

// 네이버 모바일 분봉 API 응답 mock — 2026-12-17 09:00~09:59(60개) + 2026-12-18 09:00~10:59(120개) = 180개 1분봉
const MINUTE_ROWS = (() => {
  const out = [];
  const push = (day, hh, mm, k) => {
    const base = 1200000 + k * 10;
    const close = base + ((k % 5) - 2) * 5;
    out.push({
      localDateTime: day + String(hh).padStart(2, '0') + String(mm).padStart(2, '0') + '00',
      currentPrice: close, openPrice: base,
      highPrice: Math.max(base, close) + 100, lowPrice: Math.min(base, close) - 100,
      accumulatedTradingVolume: 1000 + k,
    });
  };
  let k = 0;
  for (let m = 0; m < 60; m++) push('20261217', 9 + Math.floor(m / 60), m % 60, k++);
  for (let m = 0; m < 120; m++) push('20261218', 9 + Math.floor(m / 60), m % 60, k++);
  return out;
})();
// 테스트 독립 계산용 — 1분봉을 N분 버킷(자정 기준 내림)으로 묶는다
function expectedResample(rows, minutes) {
  const out = [];
  for (const r of rows) {
    const dt = r.localDateTime;
    const date = `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)}`;
    const hh = Number(dt.slice(8, 10)), mm = Number(dt.slice(10, 12));
    const bm = Math.floor((hh * 60 + mm) / minutes) * minutes;
    const key = `${date} ${String(Math.floor(bm / 60)).padStart(2, '0')}:${String(bm % 60).padStart(2, '0')}`;
    const last = out[out.length - 1];
    if (!last || last.date !== key) {
      out.push({ date: key, open: r.openPrice, high: r.highPrice, low: r.lowPrice, close: r.currentPrice, volume: r.accumulatedTradingVolume });
    } else {
      last.high = Math.max(last.high, r.highPrice);
      last.low = Math.min(last.low, r.lowPrice);
      last.close = r.currentPrice;
      last.volume += r.accumulatedTradingVolume;
    }
  }
  return out;
}
function sameBars(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((x, i) => x.date === b[i].date && near(x.open, b[i].open, 1e-6) && near(x.high, b[i].high, 1e-6) && near(x.low, b[i].low, 1e-6) && near(x.close, b[i].close, 1e-6) && near(x.volume, b[i].volume, 1e-6));
}

const INDEX_PAYLOAD = {
  KOSPI: {
    stockEndType: 'index', itemCode: 'KOSPI', stockName: '코스피', closePrice: '5,150.48',
    compareToPreviousClosePrice: '-3.18', compareToPreviousPrice: { code: '5', text: '하락', name: 'FALLING' },
    fluctuationsRatio: '-0.06', marketStatus: 'CLOSE', localTradedAt: '2026-12-18T20:15:00+09:00',
  },
  KOSDAQ: {
    stockEndType: 'index', itemCode: 'KOSDAQ', stockName: '코스닥', closePrice: '746.92',
    compareToPreviousClosePrice: '3.46', compareToPreviousPrice: { code: '2', text: '상승', name: 'RISING' },
    fluctuationsRatio: '0.47', marketStatus: 'CLOSE', localTradedAt: '2026-12-18T20:15:00+09:00',
  },
};

function textRes(status, text) {
  return {
    ok: status >= 200 && status < 300, status,
    text: async () => text,
    arrayBuffer: async () => Buffer.from(text, 'utf8'),
  };
}
function jsonRes(status, obj) { return textRes(status, JSON.stringify(obj)); }

(async () => {

  /* ══════════════ 1. 정적 페이지·내비게이션 검사 ══════════════ */

  console.log('\n[1] terminal.html · 공통 셸 정적 검사 · 내비게이션 링크');
  const termSrc = fs.readFileSync(path.join(__dirname, 'public', 'terminal.html'), 'utf8');
  const termCss = fs.readFileSync(path.join(__dirname, 'public', 'terminal-shell.css'), 'utf8');
  const indSrc = fs.readFileSync(path.join(__dirname, 'public', 'indicators.js'), 'utf8');
  const shellJs = fs.readFileSync(path.join(__dirname, 'public', 'terminal-shell.js'), 'utf8');
  check('terminal.html 존재·FairPrice Terminal 브랜드', termSrc.includes('FairPrice Terminal'));
  check('terminal.html이 공통 셸 CSS·JS를 사용', termSrc.includes('<link rel="stylesheet" href="terminal-shell.css">') && termSrc.includes('<script src="terminal-shell.js"></script>') && termSrc.includes('id="shellRoot"'));
  check('현재가 전일 대비 등락 — 금액+등락률 · 상승 빨강/하락 파랑/보합 회색 · focus 헤더 동일 · 누락/보합 안전',
    termSrc.includes('function quoteChangeInfo(lq, price, prev)') && termSrc.includes('function quoteChangeHtml(info)') && termSrc.includes('function focusChangeHtml(info)') &&
    termSrc.includes('quoteChangeHtml(ci)') && termSrc.includes('focusChangeHtml(ci)') && termSrc.includes("<span class=\"qc-lbl\">전일 대비</span>") &&
    termSrc.includes("<b class=\"qc-amt\">") && termSrc.includes('kr-up') && termSrc.includes('kr-down') && termSrc.includes('kr-flat') &&
    termCss.includes('--kr-up-fg:#D70015') && termCss.includes('--kr-down-fg:#0066CC') && termCss.includes('--kr-flat-fg:#6E6E73') &&
    termCss.includes('--kr-up-fg:#FF453A') && termCss.includes('--kr-down-fg:#0A84FF') &&
    termCss.includes('.quote-chg{') && termCss.includes('.quote-chg.kr-up{') && termCss.includes('.quote-chg.kr-down{') && termCss.includes('.quote-chg.kr-flat{') &&
    termCss.includes('.focus-title .fchg.kr-up{') && termCss.includes('.focus-title .fchg.kr-down{'));
  check('한국식 등락 색 통일 — 지수 스트립·차트 툴팁/리드아웃·초과이익 마진·수급·손익(.gain-t/.loss-t) 빨강(+)·파랑(−), 보합 회색 · 괴리율 저평가 초록/고평가 빨강 유지',
    termSrc.includes("var cls = c === null ? '' : (c > 0 ? 'kr-up' : (c < 0 ? 'kr-down' : 'kr-flat'));") &&
    termSrc.includes("var chgCls = chg === null ? '' : (chg > 0 ? 'kr-up' : (chg < 0 ? 'kr-down' : 'kr-flat'));") &&
    termSrc.includes("(chg > 0 ? 'kr-up' : chg < 0 ? 'kr-down' : 'kr-flat')") &&
    termSrc.includes("function flowCls(n){ var v = num(n); if (v === null) return 'mut'; return v > 0 ? 'kr-up' : (v < 0 ? 'kr-down' : 'kr-flat'); }") &&
    termSrc.includes("(margin > 0 ? 'kr-up' : (margin < 0 ? 'kr-down' : 'kr-flat'))") &&
    termSrc.includes("var marginCls = v.margin > 0 ? 'kr-up' : (v.margin < 0 ? 'kr-down' : 'kr-flat');") &&
    termSrc.includes("var(--kr-up-fg)") && termCss.includes('.charttip .ct-chg.kr-up{color:var(--kr-up-fg)}') &&
    termCss.includes('.gain-t{color:var(--kr-up-fg)}') && termCss.includes('.loss-t{color:var(--kr-down-fg)}') &&
    termCss.includes('.neg,.down-t{color:var(--green2)}') && termCss.includes('.pos,.up-t{color:var(--red2)}') &&
    shellJs.includes("var cls = c === null ? '' : (c > 0 ? 'kr-up' : (c < 0 ? 'kr-down' : 'kr-flat'));") &&
    shellJs.includes("['저평가', fmt(sm.undervaluedCount), 'g']"));
  [
    ['MARKET PULSE', 'MARKET PULSE'], ['WATCH GRID', 'WATCH GRID'], ['INTRADAY SIGNALS', 'INTRADAY SIGNALS'],
    ['REGIME MATRIX', 'REGIME MATRIX'], ['SCENARIO LAB', 'SCENARIO LAB'], ['FUNDAMENTALS', 'FUNDAMENTALS'],
    ['FLOW RADAR', 'FLOW RADAR'], ['DIAGNOSTICS / NOTES', 'DIAGNOSTICS / NOTES'],
  ].forEach(([label, needle]) => check('패널 헤더 ' + label, termSrc.includes(needle)));

  // 전역 뷰 탭 (공통 셸이 10개 탭을 렌더링) — 소유자 탭 4번째는 '저평가'(screener.html)
  ['터미널', '종합', '젤리', '계산기', '관심종목', '시뮬레이터', '저평가', '모멘텀', '미국장', '백테스트'].forEach(nm => {
    check('전역 뷰 탭에 ' + nm, shellJs.includes("label: '" + nm + "'") || shellJs.includes('>' + nm + '<') || shellJs.includes(nm + '<span'));
  });
  check('스크리너 탭 라벨 → 저평가(소유자) · 예전 라벨 제거', /key: 'screener',\s*href: 'screener\.html',\s*label: '저평가',\s*owner: true/.test(shellJs) && !/label: '스크리너'/.test(shellJs));
  check('소유자 전용 뷰 4개(저평가·모멘텀·미국장·백테스트)에 소유자 표시', (shellJs.match(/<span class="own">소유자<\/span>/g) || []).length === 1 && (shellJs.match(/owner: true/g) || []).length === 4);
  check('전역 탭 링크 11개 · 종합·젤리·듀얼모멘텀 탭은 터미널 다음(공개)', (shellJs.match(/href: '[a-z-]+\.html'/g) || []).length === 11 && /\{ key: 'terminal',\s*href: 'terminal\.html',\s*label: '터미널' \},\s*\{ key: 'optimal',\s*href: 'optimal\.html',\s*label: '종합' \},\s*\{ key: 'jelly',\s*href: 'jelly\.html',\s*label: '젤리' \},\s*\{ key: 'dual-momentum',\s*href: 'dual-momentum\.html',\s*label: '듀얼모멘텀' \},\s*\{ key: 'calculator',/.test(shellJs));

  // 차트: 직접 렌더링, 외부 차트 라이브러리 없음
  check('차트 지표 칩 바 — `지표 설정 · N ▾` 버튼 + ON 칩 동적 노출 + localStorage fp_chart_indicators', termSrc.includes('id="chartIndicatorChips"') && termSrc.includes('id="focusIndicatorChips"') && ['sma', 'ichi', 'bb', 'vp', 'st', 'psar', 'cci', 'obv', 'rsi', 'adx', 'macd', 'cmf', 'wr', 'fib', 'fibExt'].every(k => (termSrc.match(new RegExp('data-ind="' + k + '"', 'g')) || []).length >= 2) && ['이동평균선', '일목균형표', '볼린저밴드', '매물대', '파동 · 매매신호', '피보나치 되돌림'].every(t => termSrc.includes('>' + t + '<')) && termSrc.includes("IND_KEY = 'fp_chart_indicators'") && termSrc.includes('localStorage.setItem(IND_KEY') && termSrc.includes('localStorage.getItem(IND_KEY') && termSrc.includes("class=\"indsetbtn\"") && termSrc.includes('data-ind-count') && termSrc.includes('indset-count'));
  check('지표 설정 버튼 — 기본 차트·집중 차트 뷰 양쪽에 배치 (`지표 설정 · 개수 배지 ▾`)', (termSrc.match(/class="indsetbtn"/g) || []).length === 2 && (termSrc.match(/class="indset-name">지표 설정</g) || []).length === 2 && (termSrc.match(/class="indset-caret" aria-hidden="true">▾</g) || []).length === 2 && termSrc.includes('aria-controls="indSettingsModal"') && termSrc.includes("btn.setAttribute('aria-label', '지표 설정, ' + onItems.length + '개 켜짐')") && termSrc.includes('syncIndicatorChips();'));
  check('지표 기본값 — 이평선(sma) ON · 나머지 17종 OFF(TOP3 vwap·sqz·ut 포함) · 예전 키(ichimoku/boll) 마이그레이션', /IND_DEFAULT = \{ sma:true, ichi:false, bb:false, vp:false, st:false, psar:false, vwap:false, cci:false, obv:false, rsi:false, adx:false, macd:false, cmf:false, wr:false, sqz:false, fib:false, fibExt:false, ut:false \}/.test(termSrc) && termSrc.includes("it.key === 'ichi' && typeof j.ichimoku === 'boolean'") && termSrc.includes("it.key === 'bb' && typeof j.boll === 'boolean'") && termSrc.includes('IND_ITEMS.forEach(function(it){ out[it.key] = !!IND_DEFAULT[it.key]; })') && (termSrc.match(/key:'/g) || []).length >= 18);
  check('지표 계산 모듈 indicators.js 로드 · FairPriceIndicators 사용', termSrc.includes('<script src="indicators.js"></script>') && termSrc.includes('window.FairPriceIndicators') && fs.existsSync(path.join(__dirname, 'public', 'indicators.js')));
  check('지표 계산/렌더 코드(일목 전환·기준·선행스팬·후행·구름, 볼린저 20 ±2σ, 매물대 12구간)', termSrc.includes('IND.ichimoku(all)') && termSrc.includes('IND.bollinger(closes, 20, 2)') && termSrc.includes('IND.volumeProfile(vpBars, lo, hi, VP_N)') && termSrc.includes('VP_N = 12') && termSrc.includes('ichi.tenkan') && termSrc.includes('ichi.kijun') && termSrc.includes('ichi.chikou') && termSrc.includes('ichi.cloudA') && termSrc.includes('cloudUpFill') && termSrc.includes('cloudDownFill'));
  check('지표 토글 클릭 → 상태 저장·칩 동기화·차트 재렌더', termSrc.includes("closest('#chartIndicatorChips button[data-ind]')") && termSrc.includes('saveIndicators(); syncIndicatorChips(); renderChartPanel();'));
  /* ── 지표 즐겨찾기(★) 고정 칩 · 3.1 바텀시트 닫힘 방어 · 종합 프리셋 정적 검사 ── */
  check('지표 즐겨찾기(★) — localStorage fp_chart_fav_indicators 기본 sma·st·sqz·fib · 모달 18행 ★/☆ 토글', termSrc.includes("FAV_KEY = 'fp_chart_fav_indicators'") && termSrc.includes("FAV_DEFAULT = ['sma', 'st', 'sqz', 'fib']") && termSrc.includes('window.localStorage.getItem(FAV_KEY)') && termSrc.includes('window.localStorage.setItem(FAV_KEY') && (termSrc.match(/class="indfav"/g) || []).length === 18 && ['sma', 'st', 'sqz', 'fib', 'ut'].every(k => termSrc.includes('data-fav-ind="' + k + '"')) && termSrc.includes("fb.textContent = fav ? '★' : '☆'") && termSrc.includes('function toggleFavIndicator(key)') && termSrc.includes("closest('.indfav[data-fav-ind]')"));
  check('상단 칩 — ON ∪ 즐겨찾기 노출 · 즐겨찾기 OFF는 흐린 fav-off 아웃라인 · 비즐겨찾기 OFF는 숨김', termSrc.includes("var chipItems = IND_ITEMS.filter(function(it){ return !!(S.ind && S.ind[it.key]) || isFavIndicator(it.key); });") && termSrc.includes("b.className = 'ichip ' + (on ? 'on' : 'fav-off');") && termSrc.includes('if (fav && !on){') && termSrc.includes("b.title = it.name + (on ? ' 끄기' : ' 켜기');") && termCss.includes('.ichip.fav-off{') && termCss.includes('border-style:dashed') && termCss.includes('.ichip .ifavmark{') && termCss.includes('.indrow .indfav{') && termCss.includes('.indrow .indfav.on{color:#C93400}'));
  check('3.1 바텀시트 닫힘 방어 — 적용·배경·✕ preventDefault+stopPropagation · 닫힌 뒤 250ms 고스트 탭 캡처 차단', termSrc.includes('IND_MODAL_GHOST_MS = 250') && termSrc.includes('indModalCloseGuardUntil:0') && termSrc.includes("if (indOpenBtn){ e.preventDefault(); e.stopPropagation(); openIndSettings(); return; }") && termSrc.includes("if (indCloseEl){ e.preventDefault(); e.stopPropagation(); closeIndSettings(); return; }") && termSrc.includes("if (t && t.id === 'indApplyBtn'){ e.preventDefault(); e.stopPropagation(); closeIndSettings(); return; }") && termSrc.includes('S.indModalCloseGuardUntil = Date.now() + IND_MODAL_GHOST_MS;') && termSrc.includes('Date.now() < (S.indModalCloseGuardUntil || 0)') && termSrc.includes('e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();') && termSrc.includes("gt.closest('#indSettingsModal')"));
  check('preset=optimal 감지 — fib·sqz·st·ut·sma 지표 자동 ON', termSrc.includes("new URLSearchParams(location.search).get('preset')") && termSrc.includes("if (preset === 'optimal'){") && termSrc.includes("['fib', 'sqz', 'st', 'ut', 'sma'].forEach") && termSrc.includes('applyUrlPreset();') && termSrc.includes('S.favInd = readFavIndicators();'));
  check('지표 색상 라이트/다크 팔레트 분기(일목·볼린저·매물대·피보나치)', (termSrc.match(/tenkan:'#/g) || []).length === 2 && (termSrc.match(/cloudUpFill:'/g) || []).length === 2 && (termSrc.match(/cloudDownFill:'/g) || []).length === 2 && (termSrc.match(/bollLine:'#/g) || []).length === 2 && (termSrc.match(/vpBar:'/g) || []).length === 2 && (termSrc.match(/fibGold:'#/g) || []).length === 2 && (termSrc.match(/fibLine:'rgba/g) || []).length === 2 && (termSrc.match(/fibFill:'rgba/g) || []).length === 2 && (termSrc.match(/fibGoldFill:'rgba/g) || []).length === 2 && (termSrc.match(/fibLabelBg:'rgba/g) || []).length === 2);
  check('피보나치 렌더 — 뷰포트(baseIdx..viewStop-1) 기준 재계산 · 배경 채움·레벨선·0.618 골드 강조·추세 대각선·좌측 라벨', termSrc.includes('IND.fibonacciRetracement(all, baseIdx, viewStop - 1)') && termSrc.includes('fibOn = !!ind.fib') && termSrc.includes('fibLevels[fg].ratio') && termSrc.includes('P.fibGoldFill') && termSrc.includes('P.fibFill') && termSrc.includes('P.fibGold') && termSrc.includes('P.fibLine') && termSrc.includes('P.fibDiag') && termSrc.includes('fib.lowIdx - baseIdx') && termSrc.includes('fib.highIdx - baseIdx') && termSrc.includes("fnLv.label + ' (' + fmt(Math.round(fnLv.price)) + ')'") && termSrc.includes('P.fibLabelBg') && termSrc.includes("Math.abs(fLv.ratio - 0.618) < 1e-9") && termSrc.includes('data-fib-dir') && termSrc.includes("querySelectorAll('#chartLegend [data-fib-dir], #focusChartLegend [data-fib-dir]')"));
  check('피보나치 — 집중 차트 뷰·라인/캔들 모드 공용 drawChart + 범례 + 테마 전환 재렌더', termSrc.includes('function drawChart(target)') && termSrc.includes('if (ind.fib){') && termSrc.includes('피보나치 ') && termSrc.includes("addEventListener('fp-theme-change'") && termCss.includes('.ichip[data-ind="fib"].on .idot') && termCss.includes('html[data-theme="dark"] .ichip[data-ind="fib"].on .idot'));
  check('피보나치 확장 — 모달 항목 · 되돌림과 독립 토글 · localStorage 저장', (termSrc.match(/data-ind="fibExt"/g) || []).length >= 2 && termSrc.includes("{ key:'fibExt', name:'피보나치 확장',   cat:'wave' }") && termCss.includes('.ichip[data-ind="fibExt"].on .idot') && termCss.includes('html[data-theme="dark"] .ichip[data-ind="fibExt"].on .idot'));
  check('피보나치 확장 렌더 — 뷰포트(baseIdx..viewStop-1) 기준 재계산 · A→B→C 마커·연결선 · 5레벨선 · 161.8% 티얼 강조 · 우측 안쪽 라벨 · 범위 밖 배지·범례', termSrc.includes('IND.fibonacciExtension(all, baseIdx, viewStop - 1)') && termSrc.includes('fibExtOn = !!ind.fibExt') && termSrc.includes('fibExtOut') && termSrc.includes('Math.abs(xLv.ratio - 1.618) < 1e-9') && termSrc.includes('P.fibExtAccent') && termSrc.includes('P.fibExtLine') && termSrc.includes('P.fibExtDiag') && termSrc.includes('P.fibExtLabelBg') && termSrc.includes('P.fibExtText') && termSrc.includes("extPts = [[extAx, extAy, 'A', -8], [extBx, extBy, 'B', 0], [extCx, extCy, 'C', 8]]") && termSrc.includes('var fxRight = W - padR - 4') && termSrc.includes('data-fibext-dir') && termSrc.includes('data-fibext-off') && termSrc.includes('fibExtOffTxt') && termSrc.includes('extBadgeRow') && termSrc.includes('extCapHi'));
  check('피보나치 확장 팔레트 라이트/다크 분기 · 범례 방향 스크롤·줌 갱신 · 범위 밖 목록 차트 스케일 기준 · 집중 뷰 공용 drawChart', (termSrc.match(/fibExtAccent:'#/g) || []).length === 2 && (termSrc.match(/fibExtLine:'rgba/g) || []).length === 2 && (termSrc.match(/fibExtLabelBg:'rgba/g) || []).length === 2 && termSrc.includes('if (ind.fibExt){') && termSrc.includes("querySelectorAll('#chartLegend [data-fibext-dir], #focusChartLegend [data-fibext-dir]')") && termSrc.includes("querySelectorAll('#chartLegend [data-fibext-off], #focusChartLegend [data-fibext-off]')") && termSrc.includes("fibExtOut.filter(fibExtVisible).map(function(l){ return l.label + ' ' + fmt(Math.round(l.price)); })"));
  check('파동 위치 가이드 — indicators.js waveGuide 함수(UMD export) · 되돌림·확장 재사용', typeof IND.waveGuide === 'function' && indSrc.includes('function waveGuide(bars, startIdx, endIdx, currentPrice)') && indSrc.includes('williamsR: williamsR, squeezeMomentum: squeezeMomentum') && indSrc.includes('waveGuide: waveGuide'));
  check('파동 위치 가이드 DOM — 기본 차트·집중 차트 양쪽 범례 아래 #waveGuideBar·#focusWaveGuideBar (기본 숨김)', (termSrc.match(/id="waveGuideBar"/g) || []).length === 1 && (termSrc.match(/id="focusWaveGuideBar"/g) || []).length === 1 && /id="chartLegend"[^>]*><\/div>\s*<div class="waveguide" id="waveGuideBar" hidden>/.test(termSrc) && /id="focusChartLegend"[^>]*><\/div>\s*<div class="waveguide" id="focusWaveGuideBar" hidden>/.test(termSrc));
  check('파동 위치 가이드 렌더 — fib 또는 fibExt 하나라도 ON일 때만 표시 · 뷰포트(start..end) + 현재가로 갱신 · 둘 다 OFF면 숨김', termSrc.includes('var on = !!(ind.fib || ind.fibExt);') && termSrc.includes('g = IND.waveGuide(all, vStart, vEnd, cur);') && termSrc.includes("['waveGuideBar', 'focusWaveGuideBar'].forEach") && termSrc.includes('el.hidden = true; el.innerHTML = \'\'; el.className = \'waveguide\';') && termSrc.includes("el.className = 'waveguide wg-' + (g.tone || 'neutral');") && termSrc.includes('function updateWaveGuide()') && termSrc.includes('updateWaveGuide();'));
  check('파동 위치 가이드 갱신 시점 — 스크롤·줌(afterViewChange→refreshRangeLegend)·기간·종목·테마 전환(renderChartPanel→updateWaveGuide)', (() => { const n = (termSrc.match(/updateWaveGuide\(\);/g) || []).length; return n >= 2 && /function refreshRangeLegend\(\)[\s\S]*updateWaveGuide\(\);\s*\}/.test(termSrc) && /\$\('chartLegend'\)\.innerHTML = lgHtml;[\s\S]*updateWaveGuide\(\);/.test(termSrc) && termSrc.includes("addEventListener('fp-theme-change'") && termSrc.includes('renderChartPanel();'); })(), { calls: (termSrc.match(/updateWaveGuide\(\);/g) || []).length });
  check('파동 위치 가이드 "자동 파동 추정 · 참고용" 문구 · 투자 권유 아님 안내', termSrc.includes('자동 파동 추정 · ') && termSrc.includes('참고용</span>') && termSrc.includes("title', g.refLabel || g.badge") && indSrc.includes('초보자용 파동 위치 한 줄 가이드 (자동 파동 추정 · 참고용, 투자 권유 아님)'));
  check('파동 위치 가이드 톤 컬러 — Apple 시스템 컬러 라이트/다크 분기 (good 그린 · info 블루/티얼 · warn 앰버 · neutral 그레이)', termCss.includes('--wg-good-fg:#248A3D') && termCss.includes('--wg-info-fg:#0071A4') && termCss.includes('--wg-warn-fg:#C93400') && termCss.includes('--wg-neutral-fg:#6E6E73') && termCss.includes('--wg-good-fg:#30D158') && termCss.includes('--wg-info-fg:#64D2FF') && termCss.includes('--wg-warn-fg:#FF9F0A') && termCss.includes('--wg-neutral-fg:#98989D') && termCss.includes('.waveguide.wg-good{') && termCss.includes('.waveguide.wg-info{') && termCss.includes('.waveguide.wg-warn{') && termCss.includes('.waveguide.wg-neutral{') && termCss.includes('.waveguide[hidden]{display:none!important}'));
  check('파동 위치 가이드 모바일(390px) — flex-wrap·word-break + 560px 이하 압축(2줄 이내 감싸임·가로 넘침 없음)', termCss.includes('align-items:center;flex-wrap:wrap') && termCss.includes('min-width:0;max-width:100%;word-break:keep-all;overflow-wrap:anywhere') && termCss.includes('.waveguide .wg-note-long{display:none}') && termCss.includes('.waveguide .wg-ref{display:none}') && termCss.includes('.focus-chart .waveguide{'));
  check('파동 매수·매도 화살표 — indicators.js waveSignals 함수(UMD export) · 되돌림·확장 재사용', typeof IND.waveSignals === 'function' && indSrc.includes('function waveSignals(bars, startIdx, endIdx)') && indSrc.includes('waveSignals: waveSignals') && /function waveSignals\(bars, startIdx, endIdx\)[\s\S]*?var fib = fibonacciRetracement\(bars, startIdx, endIdx\);[\s\S]*?var ext = fibonacciExtension\(bars, startIdx, endIdx\);/.test(indSrc), {});
  check('파동 화살표 색상 — 한국 증시 관례 매수 빨강(#FF3B30 라이트·#FF453A 다크) · 익절 매도 파랑(#007AFF 라이트·#0A84FF 다크) · 반등 저항 앰버(#C93400/#FF9F0A) · 지지 이탈 회색(#8E8E93/#98989D) · CSS 토큰', (termSrc.match(/waveBuy:'#FF3B30'/g) || []).length === 1 && (termSrc.match(/waveBuy:'#FF453A'/g) || []).length === 1 && (termSrc.match(/waveSell:'#007AFF'/g) || []).length === 1 && (termSrc.match(/waveSell:'#0A84FF'/g) || []).length === 1 && (termSrc.match(/waveResist:'#C93400'/g) || []).length === 1 && (termSrc.match(/waveResist:'#FF9F0A'/g) || []).length === 1 && (termSrc.match(/waveInvalid:'#8E8E93'/g) || []).length === 1 && (termSrc.match(/waveInvalid:'#98989D'/g) || []).length === 1 && termCss.includes('--wave-buy:#FF3B30') && termCss.includes('--wave-sell:#007AFF') && termCss.includes('--wave-resist:#C93400') && termCss.includes('--wave-invalid:#8E8E93') && termCss.includes('--wave-buy:#FF453A') && termCss.includes('--wave-sell:#0A84FF') && termCss.includes('--wave-resist:#FF9F0A') && termCss.includes('--wave-invalid:#98989D') && termCss.includes('.wa-buy{color:var(--wave-buy)') && termCss.includes('.wa-sell{color:var(--wave-sell)') && termCss.includes('.wa-resist{color:var(--wave-resist)'), {});
  check('파동 마커 렌더 — fib/fibExt 중 하나라도 ON일 때만 · 뷰포트(baseIdx..viewStop-1) 기준 drawChart 공용(기본·집중 뷰) · kind별 색/마름모 분기 · 26px 겹침 오프셋 · 상하단 클램프', termSrc.includes('var waveOn = !!(ind.fib || ind.fibExt);') && termSrc.includes('IND.waveSignals(all, baseIdx, viewStop - 1)') && termSrc.includes("var wsBuy = wsig.kind === 'buy';") && termSrc.includes("var wsSell = wsig.kind === 'sell';") && termSrc.includes('var wsResist = wsig.kind === \'resist\';') && termSrc.includes('var wsInvalid = wsig.kind === \'invalid\';') && termSrc.includes('var wsBelow = wsBuy || wsInvalid;') && termSrc.includes('var wAnchorP = lineMode ? wb.close : (wsBelow ? wb.low : wb.high);') && termSrc.includes('var wTop = wsBelow ? (wAnchorY + wGap) : (wAnchorY - wGap - wGroupH);') && termSrc.includes('Math.abs(wpl.x - wsx) < 34 && Math.abs(wpl.top - wTop) < 26') && termSrc.includes('wTop += wsBelow ? 26 : -26;') && termSrc.includes('var wMinTop = 4, wMaxTop = H - padB - wGroupH - 2;') && termSrc.includes('if (wsBuy || wsSell){') && termSrc.includes('var wDmCy = (wTriTip + wTriBase) / 2, wDmR = wTriW / 2;') && termSrc.includes('function drawChart(target)') && termSrc.includes("if (S.focusOpen) drawChart('focus');"), {});
  check('파동 마커 범례·가이드 표기 — 차트 범례 + 파동 가이드 바 양쪽에 "▲ 매수(2·3파) · ▼ 익절(5파) · ◆ 반등 저항 (참고용)" (파란 ▼는 익절 매도에만)', termSrc.includes('<span class="lg wavearrows"><b class="wa-buy">▲</b> 매수(2·3파) · <b class="wa-sell">▼</b> 익절(5파) · <b class="wa-resist">◆</b> 반등 저항 <span class="mut">(참고용)</span></span>') && termSrc.includes('<span class="wg-sig"><b class="wa-buy">▲</b> 매수(2·3파) · <b class="wa-sell">▼</b> 익절(5파) · <b class="wa-resist">◆</b> 반등 저항 <span class="wg-sig-note">(참고용)</span></span>') && !termSrc.includes('매도(5파·반등)') && termCss.includes('.waveguide .wg-sig{') && termCss.includes('.waveguide .wg-sig-note{display:none}'), {});
  check('피보나치 확장 음수 목표가 숨김 — fibExtVisible(0 이하·invalid 제외) 를 스케일·라인·라벨·범례·상단 배지에 적용 · 좌측 Y축 배경 pill · padR 축소(모바일 <560px 84px, PC 92/100px) · 좌측 라벨 실측 폭으로 피보 라벨 X 동적', typeof IND.fibonacciExtension === 'function' && termSrc.includes('function fibExtVisible(lv){ return !!(lv && isFinite(lv.price) && lv.price > 0 && !lv.invalid); }') && termSrc.includes('if (!fibExtVisible(lv)) return;   // 음수·0 이하 목표가 레벨은 스케일·배지·라벨 어디에도 넣지 않는다') && termSrc.includes('if (!fibExtVisible(xLv)) continue;   // 음수·0 이하 목표가 레벨 생략') && termSrc.includes('if (!fibExtVisible(xnLv)) continue;   // 음수·0 이하 목표가 레벨 생략') && termSrc.includes('fibExtOut.filter(fibExtVisible).map(') && termSrc.includes('fibExtVisible(lv) && Math.abs(lv.ratio - 1.618) < 1e-9') && /var narrow = W < 560;/.test(termSrc) && termSrc.includes('var padR = narrow ? 84 : (isFocus ? 100 : 92);') && termSrc.includes("narrow ? fmtCompact(f.value) : fmt(Math.round(f.value))") && termSrc.includes("narrow ? fmtCompact(lastPrice) : fmt(Math.round(lastPrice))") && termSrc.includes('P.axisBg') && termSrc.includes('var GRID = 4, leftAxisMaxW = 0;') && termSrc.includes('Math.max(narrow ? 38 : 44, Math.ceil(leftAxisMaxW) + 8)'), {});
  check('x축 날짜 라벨 겹침 방지 — 글자 폭 측정 + 최소 간격(MIN_GAP) 검사 후 건너뛰기', termSrc.includes('var MIN_GAP = 8') && termSrc.includes('function fits(x0, x1)') && termSrc.includes('if (!fits(x0, x1)) return false') && termSrc.includes('ctx.measureText(text).width'));
  check('HTML5 Canvas 직접 렌더링', termSrc.includes('<canvas id="chartCanvas"') && termSrc.includes("getContext('2d')"));
  check('외부 차트 라이브러리 미사용', !/lightweight-charts|chart\.js|Chart\.js|d3\.min|highcharts|echarts|plotly/i.test(termSrc));
  check('캔들·이동평균(SMA20/60)·거래량·적정가 기준선 렌더 코드', termSrc.includes('SMA20') && termSrc.includes('SMA60') && termSrc.includes('VOL ') && termSrc.includes('적정가'));
  check('기간 프리셋 1M(22)·3M(65)·6M(130)·1Y(245)·전체', termSrc.includes('data-bars="22"') && termSrc.includes('data-bars="65"') && termSrc.includes('data-bars="130"') && termSrc.includes('data-bars="245"') && termSrc.includes('data-range="ALL"') && termSrc.includes('>1M<') && termSrc.includes('>1Y<') && termSrc.includes('>전체<') && termSrc.includes("var RANGE_PRESETS = { '1M': 22, '3M': 65, '6M': 130, '1Y': 245, 'ALL': 0 }"));
  check('장기 일봉 1200봉 1회 로드 · 메모리 캐시로 기간 전환 재호출 없음', termSrc.includes('var CHART_FETCH_DAYS = 1200') && termSrc.includes("?days=' + fetchDays") && termSrc.includes("var fetchDays = CHART_FETCH_DAYS") && termSrc.includes('chartMem.set(memKey, j)') && termSrc.includes('applyRangePreset(rk);') && !/rgBtn[^}]*loadChart\(/.test(termSrc));
  check('차트 뷰포트 상태 viewEnd·viewCount·최소 15봉', termSrc.includes('viewEnd:null, viewCount:65') && termSrc.includes('var CHART_MIN_VIEW = 15') && termSrc.includes('function clampView()') && termSrc.includes('S.viewEnd = Math.max(S.viewCount - 1') && termSrc.includes('S.viewCount = Math.max(Math.min(CHART_MIN_VIEW, len)'));
  check('뷰포트 패닝(드래그)·핀치 줌·마우스 휠 줌', termSrc.includes('function bindChartGestures(cvId, target)') && termSrc.includes("addEventListener('pointerdown'") && termSrc.includes('pointers.size >= 2 && pinch') && termSrc.includes("addEventListener('wheel'") && termSrc.includes('e.preventDefault()') && termCss.includes('touch-action:pan-y') && termCss.includes('body.focus-open #chartCanvas{touch-action:none}') && termCss.includes('#focusChartCanvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none'));
  check('확대/축소 버튼 − / + / 최신', termSrc.includes('data-zoom="out"') && termSrc.includes('data-zoom="in"') && termSrc.includes('data-zoom="latest"') && termSrc.includes("zk === 'latest'") && termSrc.includes('function zoomView(newCount, xFrac)') && termSrc.includes('function gotoLatest()'));
  /* ── 트레이딩뷰 스타일 지표 4종(CCI·OBV·RSI·슈퍼트렌드) 정적 검사 ── */
  check('CCI·OBV·RSI·슈퍼트렌드 — 모달 항목 · 기본 OFF · localStorage fp_chart_indicators 저장 대상', ['cci', 'obv', 'rsi', 'st'].every(k => (termSrc.match(new RegExp('data-ind="' + k + '"', 'g')) || []).length >= 2) && ['>CCI</b>', '>OBV</b>', '>RSI</b>', '>슈퍼트렌드</b>'].every(t => termSrc.includes(t)) && termSrc.includes("key:'cci'") && termSrc.includes("key:'obv'") && termSrc.includes("key:'rsi'") && termSrc.includes("key:'st'") && termSrc.includes('saveIndicators(); syncIndicatorChips(); renderChartPanel();'));
  check('지표 모듈 — cci·obv·rsi·supertrend 함수(UMD export) · 시그니처', typeof IND.cci === 'function' && typeof IND.obv === 'function' && typeof IND.rsi === 'function' && typeof IND.supertrend === 'function' && ['function cci(bars, period)', 'function obv(bars, signalPeriod)', 'function rsi(bars, period)', 'function supertrend(bars, period, multiplier)'].every(s => indSrc.includes(s)) && indSrc.includes('cci: cci, obv: obv, rsi: rsi, supertrend: supertrend, parabolicSar: parabolicSar, adx: adx, macd: macd, cmf: cmf, williamsR: williamsR, squeezeMomentum: squeezeMomentum'));
  check('CCI·OBV·RSI 서브차트 — ON인 것만 볼륨 아래 적층 · 컴팩트 높이(메인 68/78px · 집중 88/100px) · --subh로 래퍼 확장 · 모두 OFF면 숨김', termSrc.includes('IND.cci(all, 20)') && termSrc.includes('IND.obv(all, 20)') && termSrc.includes('IND.rsi(all, 14)') && termSrc.includes('var subH = isFocus ? (subNarrow0 ? 88 : 100) : (subNarrow0 ? 68 : 78);') && termSrc.includes('var subBlock = subCount ? subCount * (subH + subGap) : 0;') && termSrc.includes("wrap.style.setProperty('--subh', subVar)") && termSrc.includes('var totalH = H - padT - padB - subBlock;') && termCss.includes('height:calc(384px + var(--subh,0px))') && termCss.includes('height:calc(350px + var(--subh,0px))') && termCss.includes('height:calc(340px + var(--subh,0px))'));
  check('서브차트 라벨·기준선·음영 — 좌상단 지표명+현재값(CCI(20)·OBV·RSI(14)) · ±100/0 · 70/50/30 · 과매수/과매도 음영 · OBV 신호 SMA20', termSrc.includes("return 'CCI(20) ' + fmtSubVal(cv, 1) + ctag;") && termSrc.includes("return 'OBV ' + fmtObv(ov) + otag;") && termSrc.includes("return 'RSI(14) ' + fmtSubVal(rv, 1) + rtag;") && termSrc.includes("sbTitle(subBadgeText(sbKey, sbData, baseIdx + liveIdx, narrow), sbCols[sbKey] || P.axis, sbTop, isSel);") && termSrc.includes("var sbCLines = [[100, '+100', [4, 3], 0.9], [0, '0', [2, 4], 0.55], [-100, '-100', [4, 3], 0.9]];") && termSrc.includes("var sbRLines = [[70, '70', [4, 3], 0.9], [50, '50', [2, 4], 0.5], [30, '30', [4, 3], 0.9]];") && termSrc.includes('P.obZoneFill') && termSrc.includes('P.osZoneFill') && termSrc.includes('sbSeries(obvRes.signal, sbTop, subH, sbOlo, sbOhi, P.obvSignal, [3, 3], 1.1);') && termSrc.includes('function fmtObv(v)'));
  check('슈퍼트렌드 — 메인 차트 오버레이(상승 추세 빨강 · 하락 추세 딥 인디고) · 전환봉 ▲ BUY / ▼ SELL 마커 · 추세선 스케일 반영', termSrc.includes('IND.supertrend(all, 10, 3)') && termSrc.includes('extendLoHi(stRes.line[ks])') && termSrc.includes("ctx.strokeStyle = stPt.dir === 1 ? P.stUp : P.stDown;") && termSrc.includes("var smTxt = smBuy ? '▲ BUY' : '▼ SELL';") && termSrc.includes('P.stUpBg') && termSrc.includes('P.stDownBg'));
  check('슈퍼트렌드 범례 — 현재 상태 ST 매수/ST 매도 + ▲ BUY / ▼ SELL 색·CSS 토큰(라이트/다크)', termSrc.includes("var stStatusTxt = stUpNow ? 'ST 매수' : (stDownNow ? 'ST 매도' : 'ST 데이터 없음');") && termSrc.includes('<b class="st-buy">▲ BUY</b> 상승 전환 · <b class="st-sell">▼ SELL</b> 하락 전환') && termCss.includes('--st-up:#FF3B30; --st-down:#5856D6;') && termCss.includes('--st-up:#FF453A; --st-down:#7D7AFF;') && termCss.includes('.st-buy{color:var(--st-up)') && termCss.includes('.st-sell{color:var(--st-down)'));
  check('신규 지표 팔레트 라이트/다크 분기 — 슈퍼트렌드(#FF3B30/#FF453A 상승 · 종가선과 구분되는 #5856D6/#7D7AFF 딥 인디고 하락) · CCI · OBV · RSI · 서브차트 배경/음영', ["stUp:'#FF3B30'", "stDown:'#5856D6'", "stUp:'#FF453A'", "stDown:'#7D7AFF'", "cciLine:'#30B0C7'", "cciLine:'#40C8E0'", "obvLine:'#FF9500'", "obvLine:'#FF9F0A'", "rsiLine:'#AF52DE'", "rsiLine:'#BF5AF2'", "obZoneFill:'rgba(255,59,48,0.08)'", "obZoneFill:'rgba(255,69,58,0.10)'", "osZoneFill:'rgba(0,122,255,0.08)'", "osZoneFill:'rgba(10,132,255,0.10)'"].every(s => termSrc.includes(s)) && !termSrc.includes("stDown:'#007AFF'") && !termSrc.includes("stDown:'#0A84FF'"));
  check('신규 지표 칩 도트 색 — CCI·OBV·RSI·슈퍼트렌드 (라이트/다크)', termCss.includes('.ichip[data-ind="cci"].on .idot{background:#30B0C7}') && termCss.includes('html[data-theme="dark"] .ichip[data-ind="cci"].on .idot{background:#40C8E0}') && termCss.includes('.ichip[data-ind="obv"].on .idot{background:#FF9500}') && termCss.includes('.ichip[data-ind="rsi"].on .idot{background:#AF52DE}') && termCss.includes('.ichip[data-ind="st"].on .idot{background:#FF3B30}') && termCss.includes('html[data-theme="dark"] .ichip[data-ind="st"].on .idot{background:#FF453A}'));
  check('지표는 전체 로드 데이터로 계산 후 뷰포트 구간만 잘라 그리기', termSrc.includes('var baseIdx = viewStart();') && termSrc.includes('var viewStop = baseIdx + n;') && termSrc.includes('for (var k = baseIdx; k < viewStop; k++)') && termSrc.includes('IND.ichimoku(all)') && termSrc.includes('IND.bollinger(closes, 20, 2)') && termSrc.includes('all.slice(0, S.viewEnd + 1).filter'));
  /* ── 지표 5종 추가(PSAR·ADX/DMI·MACD·CMF·Williams %R) + 카테고리 설정 모달 정적 검사 ── */
  check('지표 설정 모달 DOM — #indSettingsModal · 검색창 #indSearchInput · 3개 카테고리(main·sub·wave) · 초기화/적용 · 18개 체크박스(TOP3 vwap·sqz·ut 포함)', termSrc.includes('id="indSettingsModal"') && termSrc.includes('role="dialog"') && termSrc.includes('aria-modal="true"') && termSrc.includes('id="indSearchInput"') && ['main', 'sub', 'wave'].every(c => termSrc.includes('<section class="indgroup" data-cat="' + c + '">')) && termSrc.includes('id="indResetBtn">초기화<') && termSrc.includes('id="indApplyBtn">적용<') && (termSrc.match(/class="indcheck"/g) || []).length === 18 && termSrc.includes('<h4>메인 지표</h4>') && termSrc.includes('<h4>보조 지표</h4>') && termSrc.includes('<h4>파동 · 매매신호</h4>') && termSrc.includes('ON 시 파동 가이드 + <b class="wa-buy">▲ 2·3파</b> / <b class="wa-sell">▼ 5파</b> / <b class="wa-resist">◆ 반등 저항</b> 자동 표시') && termSrc.includes('data-ind="psar"') && termSrc.includes('data-ind="adx"') && termSrc.includes('data-ind="macd"') && termSrc.includes('data-ind="cmf"') && termSrc.includes('data-ind="wr"') && termSrc.includes('data-ind="vwap"') && termSrc.includes('data-ind="sqz"') && termSrc.includes('data-ind="ut"'));
  check('지표 설정 모달 — 카테고리별 항목과 한 줄 설명(ADX(14) · 추세 세기 (25↑ 추세장) 등) · 검색용 한글/영문/약어', termSrc.includes('<b class="indrow-name">Parabolic SAR</b><small class="indrow-desc">추세 전환 점 · 캔들 위(파랑)/아래(빨강)</small>') && termSrc.includes('<b class="indrow-name">ADX/DMI</b><small class="indrow-desc">ADX(14) · 추세 세기 (25↑ 추세장)</small>') && termSrc.includes('<b class="indrow-name">MACD</b>') && termSrc.includes('<b class="indrow-name">CMF</b>') && termSrc.includes('<b class="indrow-name">Williams %R</b>') && termSrc.includes('<b class="indrow-name">피보나치 되돌림</b>') && ['psar', 'adx', 'macd', 'cmf', 'wr'].every(k => new RegExp('data-search="[^"]*' + k + '[^"]*"').test(termSrc)) && termSrc.includes('data-search="ichi ichimoku 일목균형표 일목 구름"') && termSrc.includes('data-search="wr williams %r 윌리엄스"'));
  check('지표 설정 모달 동작 — 열기/닫기(배경·✕·적용) · 체크 즉시 반영 · 초기화(기본값 복원) · 검색 실시간 필터 · ESC 먼저 닫기', termSrc.includes('function openIndSettings()') && termSrc.includes('function closeIndSettings()') && termSrc.includes('function setIndicator(key, on)') && termSrc.includes('function resetIndicators()') && termSrc.includes('function syncIndModal()') && termSrc.includes('function filterIndModal(q)') && termSrc.includes("e.target.closest('.indsetbtn')") && termSrc.includes("e.target.closest('[data-ind-close]')") && termSrc.includes("t.id === 'indResetBtn'") && termSrc.includes("t.id === 'indApplyBtn'") && termSrc.includes('setIndicator(t.getAttribute(\'data-ind\'), t.checked);') && termSrc.includes("indSearchEl.addEventListener('input', function(){ filterIndModal(this.value); });") && termSrc.includes('if (S.indModalOpen){ closeIndSettings(); return; }') && termSrc.includes('modal.hidden = false;') && termSrc.includes('row.hidden = !hit;') && termSrc.includes('g.querySelectorAll(\'.indrow:not([hidden])\').length === 0'));
  check('지표 5종 모듈 — parabolicSar·adx·macd·cmf·williamsR(UMD export) · 시그니처', typeof IND.parabolicSar === 'function' && typeof IND.adx === 'function' && typeof IND.macd === 'function' && typeof IND.cmf === 'function' && typeof IND.williamsR === 'function' && ['function parabolicSar(bars, step, maxStep)', 'function adx(bars, period)', 'function macd(bars, fast, slow, signal)', 'function cmf(bars, period)', 'function williamsR(bars, period)'].every(s => indSrc.includes(s)) && indSrc.includes('parabolicSar: parabolicSar, adx: adx, macd: macd, cmf: cmf, williamsR: williamsR'));
  check('PSAR 렌더 — 메인 캔버스 점(•) 오버레이 · 캔들 위(하락)=파랑/아래(상승)=빨강 · 스케일 반영 · 라이트/다크 팔레트', termSrc.includes('IND.parabolicSar(all)') && termSrc.includes('var psarOn = !!ind.psar') && termSrc.includes('extendLoHi(psarRes.sar[kps])') && termSrc.includes('ctx.arc(xC(psi), yP(psv), psarR, 0, Math.PI * 2)') && termSrc.includes('ctx.fillStyle = psd === -1 ? P.psarDown : P.psarUp;') && termSrc.includes("psarUp:'#FF453A', psarDown:'#0A84FF'") && termSrc.includes("psarUp:'#FF3B30', psarDown:'#007AFF'") && termSrc.includes('PSAR 상승(아래 점)') && termCss.includes('.ichip[data-ind="psar"].on .idot'));
  check('ADX/DMI 서브차트 — 굵은 ADX선 · +DI 빨강 · -DI 파랑 · 25 추세 기준선 · 25↑ 추세장 / 20↓ 횡보장 음영', termSrc.includes('IND.adx(all, 14)') && termSrc.includes("subKeys.push('adx')") && termSrc.includes('sbSeries(adxRes.adx, sbTop, subH, 0, sbAdxHi, P.adxLine, [], isFocus ? 2.6 : 2.2)') && termSrc.includes('sbSeries(adxRes.plusDI, sbTop, subH, 0, sbAdxHi, P.adxPlus') && termSrc.includes('sbSeries(adxRes.minusDI, sbTop, subH, 0, sbAdxHi, P.adxMinus') && termSrc.includes("var sbAdxLines = [[25, '25', [4, 3], 0.9], [20, '20', [2, 4], 0.55]];") && termSrc.includes('P.adxTrendFill') && termSrc.includes('P.adxSideFill') && termSrc.includes("return 'ADX(14) ' + fmtSubVal(av, 1)") && termSrc.includes("adxLine:'#FFD60A', adxPlus:'#FF453A', adxMinus:'#0A84FF'") && termSrc.includes("adxLine:'#B25000', adxPlus:'#FF3B30', adxMinus:'#007AFF'"));
  check('MACD 서브차트 — 0선 기준 히스토그램(양수 빨강/음수 파랑) · MACD선 · Signal선', termSrc.includes('IND.macd(all, 12, 26, 9)') && termSrc.includes("subKeys.push('macd')") && termSrc.includes('ctx.fillStyle = hv >= 0 ? P.macdHistUp : P.macdHistDown;') && termSrc.includes('sbSeries(macdRes.macd, sbTop, subH, sbMlo, sbMhi, P.macdLine') && termSrc.includes('sbSeries(macdRes.signal, sbTop, subH, sbMlo, sbMhi, P.macdSignal, [3, 3]') && termSrc.includes("return 'MACD(12,26,9) ' + fmtSubVal(mv, 1) + mtag;") && termSrc.includes("macdLine:'#64D2FF', macdSignal:'#FF9F0A'") && termSrc.includes("macdLine:'#0071A4', macdSignal:'#FF9500'"));
  check('CMF 서브차트 — 0선 기준 양수 매집(빨강)/음수 분산(파랑) 음영 · CMF선', termSrc.includes('IND.cmf(all, 20)') && termSrc.includes("subKeys.push('cmf')") && termSrc.includes('ctx.fillStyle = ccv >= 0 ? P.cmfPosFill : P.cmfNegFill;') && termSrc.includes('sbSeries(cmfArr, sbTop, subH, -sbCmfAbs, sbCmfAbs, P.cmfLine') && termSrc.includes("return 'CMF(20) ' + fmtSubVal(fv, 2) + ftag;") && termSrc.includes("cmfPosFill:'rgba(255,69,58,0.22)', cmfNegFill:'rgba(10,132,255,0.24)'") && termSrc.includes("cmfPosFill:'rgba(255,59,48,0.18)', cmfNegFill:'rgba(0,122,255,0.18)'"));
  check('Williams %R 서브차트 — -20 / -50 / -80 기준선 · 과매수/과매도 음영', termSrc.includes('IND.williamsR(all, 14)') && termSrc.includes("subKeys.push('wr')") && termSrc.includes("var sbWLines = [[-20, '-20', [4, 3], 0.9], [-50, '-50', [2, 4], 0.5], [-80, '-80', [4, 3], 0.9]];") && termSrc.includes('sbSeries(wrArr, sbTop, subH, -100, 0, P.wrLine') && termSrc.includes("return 'W%R(14) ' + fmtSubVal(wv, 1) + wtag;") && termSrc.includes('P.obZoneFill') && termSrc.includes('P.osZoneFill') && termSrc.includes("wrLine:'#FF375F'") && termSrc.includes("wrLine:'#D70036'"));
  check('서브차트 적층 순서 cci→obv→rsi→adx→macd→cmf→wr→sqz · 집중 뷰 높이 안에서 압축 · --subh 동적 확장 유지', (() => { const o = ['cci', 'obv', 'rsi', 'adx', 'macd', 'cmf', 'wr', 'sqz'].map(k => termSrc.indexOf("subKeys.push('" + k + "')")); return o.every((v, i) => v > 0 && (i === 0 || v > o[i - 1])) && termSrc.includes('var focusSubMax = Math.floor((focusAvailH * 0.64) / subCount) - subGap;') && termSrc.includes('if (subH > focusSubMax) subH = Math.max(40, focusSubMax);'); })());
  /* ── 트레이딩뷰 TOP 지표 3종(Squeeze Momentum·VWAP·UT Bot Alerts) + 분봉 UI 정적 검사 ── */
  check('TOP3 모달 편입 — VWAP(vwap·메인) · Squeeze Momentum(sqz·보조) · UT Bot Alerts(ut·파동·매매신호) · 기본 OFF · 검색어 한글/영문', ['vwap', 'sqz', 'ut'].every(k => (termSrc.match(new RegExp('data-ind="' + k + '"', 'g')) || []).length >= 2) && termSrc.includes("{ key:'vwap', name:'VWAP',           cat:'main' }") && termSrc.includes("{ key:'sqz',  name:'Squeeze Momentum', cat:'sub' }") && termSrc.includes("{ key:'ut',     name:'UT Bot Alerts',  cat:'wave' }") && ['>VWAP</b>', '>Squeeze Momentum</b>', '>UT Bot Alerts</b>'].every(t => termSrc.includes(t)) && ['vwap', 'sqz', 'ut'].every(k => new RegExp('data-search="[^"]*' + k + '[^"]*"').test(termSrc)) && /IND_DEFAULT = \{[^}]*vwap:false[^}]*sqz:false[^}]*ut:false \}/.test(termSrc))
  ;
  check('VWAP 렌더 — 분봉 세션(resetByDay=true)·일봉 뷰포트 앵커(resetByDay=false) · 메인 캔버스 굵은 점선 오버레이(티얼) · 스케일 반영', termSrc.includes('IND.vwap(all, true)') && termSrc.includes('IND.vwap(disp, false)') && termSrc.includes('vwapView') && termSrc.includes('P.vwapLine') && termSrc.includes('ctx.setLineDash([6, 4])') && termSrc.includes('extendLoHi(vwapView[kvp])') && termSrc.includes("vwapLine:'#2DD4BF'") && termSrc.includes("vwapLine:'#00897B'") && termSrc.includes('VWAP <span class="mut">'));
  check('Squeeze Momentum 렌더 — 하단 4색 막대(한국 증시 관례: 상승 빨강·하락 파랑) · 0선 응축/해제 점 · 제목 pill · 라이트/다크 팔레트', termSrc.includes('IND.squeezeMomentum(all)') && termSrc.includes("subKeys.push('sqz')") && termSrc.includes("scz === 'lime' ? P.sqzUpFast") && termSrc.includes("scz === 'red' ? P.sqzDownFast") && termSrc.includes('P.sqzOnDot') && termSrc.includes('P.sqzOffDot') && termSrc.includes("return 'Squeeze ' + fmtSubVal(sv, 1)") && termSrc.includes('응축 ON') && termSrc.includes("sqzUpFast:'#FF453A', sqzUpSlow:'#FF8A80', sqzDownFast:'#0A5BD6', sqzDownSlow:'#5EA9FF'") && termSrc.includes("sqzUpFast:'#FF3B30', sqzUpSlow:'#FF9E99', sqzDownFast:'#0050C8', sqzDownSlow:'#7FB6FF'") && termSrc.includes("sqzOnDot:'#FF9F0A'") && termSrc.includes("sqzOnDot:'#1D1D1F'"));
  check('UT Bot 렌더 — 트레일링 스톱 점선(포지션별 빨강/딥 틸) · ▲ UT(빨강)/▼ UT(딥 틸, 종가선 파랑과 구분) 마커 · 파동·ST 마커와 겹침 방지(markerBoxes) · 스케일 반영', termSrc.includes('IND.utBot(all, 1, 10)') && termSrc.includes('utRes.stop') && termSrc.includes('extendLoHi(utRes.stop[kut])') && termSrc.includes('var markerBoxes = [];') && termSrc.includes("var umTxt = umBuy ? '▲ UT' : '▼ UT';") && termSrc.includes('markerBoxes.push') && termSrc.includes('P.utUpBg') && termSrc.includes('P.utDownBg') && termSrc.includes("utUp:'#FF453A', utDown:'#2DD4BF'") && termSrc.includes("utUp:'#FF3B30', utDown:'#0D9488'") && termCss.includes('--ut-up:#FF3B30') && termCss.includes('--ut-up:#FF453A') && termCss.includes('--ut-down:#0D9488') && termCss.includes('--ut-down:#2DD4BF'));
  check('TOP3 범례·읽기줄 · 칩 도트 색(라이트/다크)', termSrc.includes('if (ind.vwap){') && termSrc.includes('if (ind.sqz){') && termSrc.includes('if (ind.ut){') && termSrc.includes("bits.push('VWAP ' + fmt(Math.round(md.sub.vwap[i])));") && termSrc.includes("bits.push('SQZ ' + fmtSubVal(md.sub.sqz.val[gI], 1)") && termSrc.includes("bits.push('UT ' + (md.sub.ut.pos[gI] === 1 ? '롱' : (md.sub.ut.pos[gI] === -1 ? '숏' : '대기')));") && ['vwap', 'sqz', 'ut'].every(k => termCss.includes('.ichip[data-ind="' + k + '"].on .idot') && termCss.includes('html[data-theme="dark"] .ichip[data-ind="' + k + '"].on .idot')));
  check('분봉 선택 UI — 기본·집중 차트 기간 줄에 `분봉 ▾` 버튼(2개) + 2행 8주기(1·3·5·10·15·30·45·60분) 메뉴 · Apple HIG', (termSrc.match(/class="minutebtn"/g) || []).length === 2 && termSrc.includes('id="btnMinuteMain"') && termSrc.includes('id="btnMinuteFocus"') && termSrc.includes('id="minuteMenu"') && termSrc.includes("var MINUTE_TF_LABEL = { '1m':'1분', '3m':'3분', '5m':'5분', '10m':'10분', '15m':'15분', '30m':'30분', '45m':'45분', '60m':'60분' };") && ['1m', '3m', '5m', '10m', '15m', '30m', '45m', '60m'].every(k => termSrc.includes('data-minute="' + k + '"')) && termSrc.includes('role="menuitemradio"') && (termSrc.match(/<span class="mt-lbl">분봉<\/span><span class="mt-caret"/g) || []).length === 2 && termCss.includes('.minutebtn{') && termCss.includes('.minutemenu{') && termCss.includes('grid-template-columns:repeat(4,minmax(0,1fr))') && termCss.includes('.minutemenu[hidden]{display:none!important}'));
  check('분봉 동작 — 열기/닫기·주기 전환·바깥 클릭·ESC·메뉴 위치 재계산 · 기간 버튼 누르면 일봉 복귀', termSrc.includes('function toggleMinuteMenu(btn)') && termSrc.includes('function openMinuteMenu(btn)') && termSrc.includes('function closeMinuteMenu()') && termSrc.includes('function setTimeframe(tf)') && termSrc.includes('function switchToDailyRange(rk)') && termSrc.includes("e.target.closest('#minuteMenu [data-minute]')") && termSrc.includes('setTimeframe(minOpt.getAttribute(\'data-minute\'));') && termSrc.includes('if (S.minuteMenuOpen){ closeMinuteMenu(); return; }') && termSrc.includes('positionMinuteMenu(S.minuteMenuBtn)') && termSrc.includes("if (chartTf() !== '1d'){ switchToDailyRange(rk); return; }"));
  check('분봉 조회·표시 — tf 쿼리(일봉 하루 로드 유지) · 코드+tf 메모리 캐시 · X축 MM-DD HH:mm · 읽기줄 YYYY-MM-DD HH:mm · 적정가 오버레이 기존 로직 재사용', termSrc.includes("('api/chart/' + code + '?tf=' + encodeURIComponent(tf))") && termSrc.includes("chartMemKey(code, tf)") && termSrc.includes(':tf:') && termSrc.includes('String(b.date).slice(isIntraday ? 5 : 2)') && termSrc.includes('var isIntraday = !!(S.chart && S.chart.isIntraday);') && termSrc.includes('currentFairLines()') && termSrc.includes('function chartInitialRange(tf)') && termSrc.includes("tf === '1d' ? (S.lastDailyRange || S.rangeKey || '3M') : 'ALL'") && termSrc.includes("var chartKindTxt = S.chart.isIntraday"));
  check('모바일 390px 분봉 메뉴 — max-width calc(100vw − 16px) · 4열 2행 그리드 · 560px 이하 압축', termCss.includes('max-width:calc(100vw - 16px)') && termCss.includes('.minutemenu-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px}') && termCss.includes('@media (max-width:560px){') && termCss.includes('.minutemenu-grid button{height:32px;font-size:11.5px}'));
  /* ── v3: 차트 뭉개짐 해소(preset=optimal 3M 강제·마커 밀도 제한·피보 라벨 상단 배지 겹침·Squeeze 점) · ST/UT 하락 색 분리 ── */
  check('preset=optimal 진입 시 기간 3M 강제 + 최신 봉끝 초기화 (이전 기간·차트 캐시 상태 무시)', termSrc.includes("var OPTIMAL_PRESET_RANGE = '3M';") && termSrc.includes('S.optimalPreset = true;') && termSrc.includes('S.rangeKey = OPTIMAL_PRESET_RANGE;') && termSrc.includes('S.lastDailyRange = OPTIMAL_PRESET_RANGE;') && termSrc.includes('S.viewCount = RANGE_PRESETS[OPTIMAL_PRESET_RANGE];') && termSrc.includes("if (tf === '1d' && S.optimalPreset){") && termSrc.includes('applyRangePreset(OPTIMAL_PRESET_RANGE);') && termSrc.includes('S.viewEnd = Math.max(0, chartAll().length - 1);') && termSrc.includes("if (S.viewEnd === null || (tf === '1d' && S.optimalPreset)) chartInitialRange(tf);") && termSrc.includes('S.optimalPreset = false;'));
  check('ST·UT 마커 밀도 제한 상수 — 최소 간격 52px · 최대 모바일 6 / PC 10', termSrc.includes('var ST_UT_MARKER_MIN_GAP = 52;') && termSrc.includes('var ST_UT_MARKER_MAX_NARROW = 6;') && termSrc.includes('var ST_UT_MARKER_MAX_WIDE = 10;') && termSrc.includes('function pickDenseMarkerSignals(signals, baseIdx, n, xOf, opts)') && termSrc.includes('pickDenseMarkerSignals(stRes.signals, baseIdx, n, xC, { minGap: ST_UT_MARKER_MIN_GAP, max: narrow ? ST_UT_MARKER_MAX_NARROW : ST_UT_MARKER_MAX_WIDE })') && termSrc.includes('pickDenseMarkerSignals(utRes.signals, baseIdx, n, xC, { minGap: ST_UT_MARKER_MIN_GAP, max: narrow ? ST_UT_MARKER_MAX_NARROW : ST_UT_MARKER_MAX_WIDE })') && termSrc.includes('for (var smi = 0; smi < stPicked.length; smi++)') && termSrc.includes('for (var umi = 0; umi < utPicked.length; umi++)'));
  (() => {
    // 단위 검사: pickDenseMarkerSignals 를 실제 소스에서 추출해 1200봉·65봉 밀집 신호로 검증
    const start = termSrc.indexOf('function pickDenseMarkerSignals(');
    const endMark = 'return out;\n  }';
    const end = start >= 0 ? termSrc.indexOf(endMark, start) : -1;
    let pickDense = null;
    try {
      if (start >= 0 && end > start) {
        const fnBody = termSrc.slice(start, end + endMark.length);
        pickDense = new Function('ST_UT_MARKER_MIN_GAP', 'ST_UT_MARKER_MAX_WIDE', fnBody + '; return pickDenseMarkerSignals;')(52, 10);
      }
    } catch (e) { pickDense = null; }
    check('pickDenseMarkerSignals 단위 — 최신 신호 우선 유지 · 최소 52px 간격 · 모바일 최대 6개(1200봉=0.248px/봉)', (() => {
      if (typeof pickDense !== 'function') return false;
      const plotW = 298, n = 1200, slot = plotW / n;
      const sigs = []; for (let i = 5; i < 1195; i += 4) sigs.push({ idx: i, side: i % 8 === 1 ? 'buy' : 'sell', time: 't' + i });
      const picked = pickDense(sigs, 0, n, rel => 8 + slot * (rel + 0.5), { minGap: 52, max: 6 });
      if (!picked.length || picked.length > 6) return false;
      if (picked[picked.length - 1].idx !== 1193) return false;   // 최근 신호 최우선 유지
      for (let i = 1; i < picked.length; i++) { if (picked[i].idx <= picked[i - 1].idx) return false; if (picked[i].x - picked[i - 1].x < 52 - 1e-6) return false; }
      return true;
    })(), pickDense ? 'ok' : 'extract failed');
    check('pickDenseMarkerSignals 단위 — PC 최대 10개 · 65봉(3M) 밀집 신호도 간격 유지 · 뷰포트 밖 신호 제외', (() => {
      if (typeof pickDense !== 'function') return false;
      const n = 65, slot = 298 / n;
      const sigs = []; for (let i = 0; i < 130; i++) sigs.push({ idx: i, side: i % 2 ? 'buy' : 'sell' });
      const picked = pickDense(sigs, 0, n, rel => 8 + slot * (rel + 0.5), { minGap: 52, max: 10 });
      if (!picked.length || picked.length > 10) return false;
      if (picked.some(p => p.idx < 0 || p.idx >= n)) return false;
      if (picked[picked.length - 1].idx !== 64) return false;
      for (let i = 1; i < picked.length; i++) if (picked[i].x - picked[i - 1].x < 52 - 1e-6) return false;
      const wideSigs = []; for (let i = 0; i < 200; i++) wideSigs.push({ idx: i * 6, side: 'buy' });
      const wide = pickDense(wideSigs, 0, 1200, rel => 8 + 0.25 * (rel + 0.5), { minGap: 52, max: 10 });
      if (!(wide.length <= 10 && wide.length >= 2)) return false;
      for (let i = 1; i < wide.length; i++) if (wide[i].x - wide[i - 1].x < 52 - 1e-6) return false;
      return wide[wide.length - 1].idx === 1194;
    })());
    check('resolveMarkerY 단위 — 겹치면 바깥쪽→안쪽 순으로 밀고 플롯 밖으로 안 나감 (ST·UT 공통)', (() => {
      const rStart = termSrc.indexOf('function resolveMarkerY(');
      const rEndMark = 'return Math.max(minY, Math.min(maxY - h, baseY));\n  }';
      const rEnd = rStart >= 0 ? termSrc.indexOf(rEndMark, rStart) : -1;
      if (!(rStart >= 0 && rEnd > rStart)) return false;
      let resolveY = null;
      try { resolveY = new Function(termSrc.slice(rStart, rEnd + rEndMark.length) + '; return resolveMarkerY;')(); } catch (e) { resolveY = null; }
      if (typeof resolveY !== 'function') return false;
      const boxes = [{ x: 100, y: 200, w: 50, h: 14 }];
      const y1 = resolveY(200, 100, 50, 14, true, boxes, 80, 260);   // 아래로 18px 밀려야 함
      if (y1 !== 218) return false;
      const y2 = resolveY(200, 100, 50, 14, false, boxes, 80, 260);  // 위쪽은 비어 있음 → 182
      if (y2 !== 182) return false;
      const y3 = resolveY(246, 100, 50, 14, true, boxes, 80, 260);   // 아래 여유 없음 → 반대(위)쪽으로
      if (!(y3 >= 80 && y3 + 14 <= 260)) return false;
      const y4 = resolveY(250, 100, 50, 14, true, [{ x: 100, y: 80, w: 50, h: 180 }], 240, 260); // 모든 자리 막힘 → 플롯 안 클램프(246)
      return y4 === 246;
    })());
  })();
  check('ST·UT 마커 렌더 — pickDenseMarkerSignals + resolveMarkerY 공통 사용(markerBoxes 기준, 파동 마커와도 충돌 회피)', termSrc.includes('resolveMarkerY(smY0, smX, smW, smH, smBuy, markerBoxes, priceTop + 1, priceBot - 1)') && termSrc.includes('resolveMarkerY(umY0, umX, umW, umH, umBuy, markerBoxes, priceTop + 1, priceBot - 1)') && termSrc.includes('function resolveMarkerY(baseY, x, w, h, preferBelow, boxes, minY, maxY)'));
  check('피보나치 라벨 ↔ 상단 적정가 배지 겹침 해소 — topBadges 만큼 padT 확보 · 라벨은 priceTop 위(배지 영역)로 절대 안 넘김 · 자리 부족 시 범위 밖 라벨부터 생략', termSrc.includes('var topBadges = aboveN + extBadgeRow;') && termSrc.includes('var padT = basePadT + topBadges * badgeGap;') && termSrc.includes('var fibTopBound = priceTop + fibLabelH / 2 + 2;') && termSrc.includes('var fibBotBound = priceBot - fibLabelH / 2 - 2;') && termSrc.includes('var fibSlots = (fibBotBound >= fibTopBound) ? (Math.floor((fibBotBound - fibTopBound) / fibStep) + 1) : 0;') && termSrc.includes('if (a.gold !== b.gold) return a.gold ? -1 : 1;') && termSrc.includes('if (a.inRange !== b.inRange) return a.inRange ? -1 : 1;') && termSrc.includes('fibPlaced = fibPlaced.slice(0, Math.max(0, fibSlots));') && termSrc.includes('if (fpl.y < fibTopBound - 0.5 || fpl.y > fibBotBound + 0.5) continue;') && termSrc.includes('var fibBoxes = [];') && termSrc.includes("if (fbx0 < mbox.x + mbox.w + 2 && fbx1 + 2 > mbox.x && fby0 < mbox.y + mbox.h + 2 && fby1 + 2 > mbox.y){ fClash = true; break; }") && termSrc.includes('if (fibDrawY === null) continue;') && termSrc.includes('var fxTopBound = priceTop + fxLabelH / 2 + 2;') && termSrc.includes('if (xpl.y < fxTopBound - 0.5 || xpl.y > fxBotBound + 0.5) continue;'));
  check('Squeeze Momentum 0선 점 밀도 제한 — barStep(slot)이 작으면 점 건너뛰고 가늘게(1200봉 띠 방지)', termSrc.includes('var SQZ_DOT_MIN_PX = 3.2;') && termSrc.includes('var sqzDotStep = Math.max(1, Math.ceil(SQZ_DOT_MIN_PX / Math.max(slot, 0.01)));') && termSrc.includes('var sqzDotScale = Math.max(0.5, Math.min(1, slot / SQZ_DOT_MIN_PX));') && termSrc.includes('for (var sbSd = n - 1; sbSd >= 0; sbSd -= sqzDotStep){') && termSrc.includes('var sbDotR = (onS ? (isFocus ? 2.8 : 2.3) : (isFocus ? 1.8 : 1.5)) * sqzDotScale;') && (() => { const step = slot => Math.max(1, Math.ceil(3.2 / Math.max(slot, 0.01))); return step(0.248) === 13 && step(2.0) === 2 && step(4.0) === 1; })());
  /* ── Squeeze 전환 타점 표시(▲) · 최소 픽셀 간격 18px · 읽기줄 전환 표기 ── */
  check('Squeeze 하늘색 전환 ▲ 마커 — turnUp1 첫 봉의 막대 끝 아래 상향 삼각형 · 색 sqzTurnUp(라이트 빨강·다크 오렌지)', termSrc.includes('var SQZ_TURN_MIN_PX = 18;') && termSrc.includes('if (!sqzRes.turnUp1 || !sqzRes.turnUp1[gst]) continue;') && termSrc.includes('var sty = sbYsqz(stv);') && termSrc.includes('ctx.moveTo(stx, triBase - triH);') && termSrc.includes('ctx.lineTo(stx - triW / 2, triBase);') && termSrc.includes('ctx.lineTo(stx + triW / 2, triBase);') && termSrc.includes('ctx.fillStyle = P.sqzTurnUp;') && termSrc.includes("sqzOnDot:'#FF9F0A', sqzOffDot:'#636366', sqzTurnUp:'#FF9F0A'") && termSrc.includes("sqzOnDot:'#1D1D1F', sqzOffDot:'#AEAEB2', sqzTurnUp:'#FF3B30'") && termSrc.includes('sqzTurnUp') && termSrc.includes('5EA9FF') && termSrc.includes('7FB6FF'));
  check('Squeeze 전환 ▲ 최소 간격 18px — 오른쪽(최신)부터 그리며 간격 미달이면 건너뜀(1200봉 겹침 방지)', termSrc.includes('if (sqzTurnLastX - stx < SQZ_TURN_MIN_PX) continue;') && termSrc.includes('for (var sbSt = n - 1; sbSt >= 0; sbSt--){') && termSrc.includes('sqzTurnLastX = stx;') && termSrc.includes('var triH = isFocus ? 7 : 5.6, triW = isFocus ? 8.4 : 7;') && (() => { const skip = (lastX, stx) => (lastX - stx < 18); return skip(100, 95) === true && skip(100, 83) === true && skip(100, 82) === false && skip(0, -20) === false; })());
  check('Squeeze 읽기줄·제목 pill 전환 표기 — · 하늘색 전환 / · 0선 돌파 / · 응축 해제↑ (sqzTurnTag, 호버·최신 공통)', termSrc.includes('function sqzTurnTag(sq, gi){') && termSrc.includes("if (sq.fireUp && sq.fireUp[gi]) return ' · 응축 해제↑';") && termSrc.includes("if (sq.zeroCrossUp && sq.zeroCrossUp[gi]) return ' · 0선 돌파';") && termSrc.includes("if (sq.turnUp1 && sq.turnUp1[gi]) return ' · 하늘색 전환';") && termSrc.includes("+ sqzTurnTag(md.sub.sqz, gI));") && termSrc.includes("+ sqzTurnTag(sq, gI);") && termSrc.includes("sbTitle(subBadgeText(sbKey, sbData, baseIdx + liveIdx, narrow), sbCols[sbKey] || P.axis, sbTop, isSel);") && termSrc.includes('▲</b>하늘색 전환(1차)'));
  check('ST·UT 하락(SELL) 색상 분리 — 종가 라인 파랑(#007AFF/#0A84FF)과 겹치지 않는 딥 인디고 ST(#5856D6/#7D7AFF) · 딥 틸 UT(#0D9488/#2DD4BF) · BUY 빨강 유지', termSrc.includes("line:'#0A84FF'") && termSrc.includes("line:'#007AFF'") && termSrc.includes("stUp:'#FF453A', stDown:'#7D7AFF'") && termSrc.includes("stUp:'#FF3B30', stDown:'#5856D6'") && termSrc.includes("utUp:'#FF453A', utDown:'#2DD4BF'") && termSrc.includes("utUp:'#FF3B30', utDown:'#0D9488'") && termCss.includes('--st-up:#FF453A; --st-down:#7D7AFF;') && termCss.includes('--st-up:#FF3B30; --st-down:#5856D6;') && termCss.includes('--ut-down:#2DD4BF') && termCss.includes('--ut-down:#0D9488') && termCss.includes('.ichip[data-ind="ut"].on .idot{background:linear-gradient(135deg,#FF3B30 0 50%,#0D9488 50% 100%)}') && termSrc.includes('ctx.strokeStyle = stPt.dir === 1 ? P.stUp : P.stDown;') && termSrc.includes('ctx.strokeStyle = utPt.pos === -1 ? P.utDown : P.utUp;'));
  check('신규 지표 범례·읽기줄 · 집중 뷰/다크모드 즉시 연동(공통 renderChartPanel·drawChart)', termSrc.includes('if (ind.psar){') && termSrc.includes('if (ind.adx){') && termSrc.includes('if (ind.macd){') && termSrc.includes('if (ind.cmf){') && termSrc.includes('if (ind.wr){') && termSrc.includes("bits.push('PSAR ' + (psdv === 1 ? '상승' : (psdv === -1 ? '하락' : '—')));") && termSrc.includes("if (indR.adx && md.sub.adx) bits.push('ADX ' + fmtSubVal(md.sub.adx.adx[gI], 1));") && termSrc.includes("if (indR.macd && md.sub.macd) bits.push('MACD ' + fmtSubVal(md.sub.macd.macd[gI], 1));") && termSrc.includes("if (indR.cmf && md.sub.cmf) bits.push('CMF ' + fmtSubVal(md.sub.cmf[gI], 2));") && termSrc.includes("if (indR.wr && md.sub.wr) bits.push('W%R ' + fmtSubVal(md.sub.wr[gI], 1));") && termSrc.includes("addEventListener('fp-theme-change'"));
  check('신규 지표 칩 도트 색 CSS — psar·adx·macd·cmf·wr (라이트/다크)', ['psar', 'adx', 'macd', 'cmf', 'wr'].every(k => termCss.includes('.ichip[data-ind="' + k + '"].on .idot') && termCss.includes('html[data-theme="dark"] .ichip[data-ind="' + k + '"].on .idot')));
  check('지표 설정 모달 CSS — Apple HIG 카드(라운드 22px·배경딤) · 토글 스위치 · 600px 이하 바텀시트 · 가로 넘침 방지(min-width:0)', termCss.includes('.indmodal[hidden]{display:none!important}') && termCss.includes('.indmodal{position:fixed;inset:0;z-index:1300;') && termCss.includes('.indmodal-card{') && termCss.includes('border-radius:22px;') && termCss.includes('.indrow .indcheck:checked{background:var(--green);border-color:var(--green)}') && termCss.includes('@media (max-width:600px){') && termCss.includes('.indmodal{align-items:flex-end;padding:0}') && termCss.includes('border-radius:22px 22px 0 0;') && termCss.includes('.indrow-txt{display:flex;flex-direction:column;gap:1px;flex:1 1 auto;min-width:0}') && termCss.includes('.indgroup[hidden]{display:none}') && termCss.includes('.indrow[hidden]{display:none}') && termCss.includes('body.ind-modal-open{overscroll-behavior:none}'));
  check('현재가·적정가 pill 겹침 방지 — 우측 가격축·간격 배치(layoutPills)', termSrc.includes('function layoutPills(list, top, bottom, gap)') && termSrc.includes("'현재 ' + (narrow ? fmtCompact(lastPrice) : fmt(Math.round(lastPrice)))") && termSrc.includes('layoutPills(rightLabels') && termSrc.includes('axisX = W - padR + 4'));
  check('집중 차트 뷰 버튼(전체화면 ⤢) · 탭은 십자선 고정으로 바뀌고 집중 뷰는 버튼으로 연다', termSrc.includes('id="btnChartFocus"') && termSrc.includes('전체화면 ⤢') && termSrc.includes('openChartFocus()') && !termSrc.includes("!g.moved && !g.pinched && target === 'main' && !S.focusOpen) openChartFocus()"));
  /* ── 터치 십자선·축 배지·플로팅 툴팁 정적/단위 검사 ── */
  (() => {
    const grabN = (re) => { const m = termSrc.match(re); return m ? Number(m[1]) : NaN; };
    check('십자선 임계값 — 탭 이동 < 8px · 탭 < 260ms · 롱프레스 ≥ 240ms · 롱프레스 이동 < 8px', grabN(/var CHART_TAP_MOVE = (\d+);/) === 8 && grabN(/var CHART_TAP_MS = (\d+);/) === 260 && grabN(/var CHART_LONGPRESS_MS = (\d+);/) === 240 && grabN(/var CHART_LONG_MOVE = (\d+);/) === 8);
    check('십자선 고정 상태 — pinnedIdx·focusPinnedIdx, CHART_TARGETS pin·tip 매핑, 종목·기간 전환 시 해제', termSrc.includes("hover:'hoverIdx', pin:'pinnedIdx', tip:'chartTip'") && termSrc.includes("hover:'focusHoverIdx', pin:'focusPinnedIdx', tip:'focusChartTip'") && termSrc.includes("S.hoverIdx = null; S.focusHoverIdx = null; S.pinnedIdx = null; S.focusPinnedIdx = null;") && termSrc.includes('id="chartTip"') && termSrc.includes('id="focusChartTip"') && typeof (termSrc.match(/S\.pinnedIdx = null/g) || []).length === 'number' && (termSrc.match(/S\.pinnedIdx = null/g) || []).length >= 4);
    check('십자선 탭 고정/해제 — 같은 봉 다시 탭 또는 플롯 밖 빈 곳 → 해제 · 다른 봉 → 고정', termSrc.includes('function togglePin(idx){') && termSrc.includes('if (S[T.pin] === gIdx){ unpin(); return; }') && termSrc.includes('if (idx < 0){ unpin(); return; }') && termSrc.includes('togglePin(idx);') && termSrc.includes('function pinchAt(idx){') && termSrc.includes('S[T.pin] = m.baseIdx + idx;') && termSrc.includes('function unpin(){'));
    check('롱프레스 vs 패닝 분기 — inspecting 모드 좌우 이동은 십자선 봉 이동(패닝보다 먼저 return), 이동 ≥ 임계 시 타이머 취소 후 패닝', (() => {
      const pd = termSrc.slice(termSrc.indexOf("cv.addEventListener('pointerdown'"), termSrc.indexOf("cv.addEventListener('pointermove'"));
      const pm = termSrc.slice(termSrc.indexOf("cv.addEventListener('pointermove'"), termSrc.indexOf('function endPointer'));
      const iInsp = pm.indexOf('if (gesture.inspecting){');
      const iPan = pm.indexOf('if (!gesture.moved && Math.abs(dx) < moveThr');
      return pd.includes('gref.longTimer = setTimeout(function(){') && pd.includes('}, CHART_LONGPRESS_MS);') && pd.includes('gref.inspecting = true;') && pd.includes('navigator.vibrate?.(10)') && iInsp > 0 && iPan > iInsp && pm.slice(iInsp, iPan).includes('return;') && pm.includes('clearLongTimer(gesture); gesture.moved = true;') && pd.includes('gesture.inspecting = false; clearLongTimer(gesture);') && termSrc.includes("if (g.inspecting){\n          var hi = S[T.hover];") && termSrc.includes('pinchAt(hi);');
    })());
    check('짧은 탭 판정 — 터치 이동 < 8px · 시간 < 260ms, 마우스 클릭은 고정/해제 · 마우스 호버는 실시간 십자선', termSrc.includes('var dt = Date.now() - g.downAt;') && termSrc.includes('isTap = dt < CHART_TAP_MS && tdx < CHART_TAP_MOVE && tdy < CHART_TAP_MOVE;') && termSrc.includes("if (e.pointerType === 'mouse' && chartAll().length){") && termSrc.includes('setHover(idx);'));
    check('플로팅 툴팁 위치 자동 회피 — 오른쪽 절반 봉이면 왼쪽(side-left), 왼쪽 절반이면 오른쪽(side-right) + 플롯 절반 폭 제한', termSrc.includes('var onRightHalf = idx >= (md.n - 1) / 2;') && termSrc.includes("el.className = 'charttip ' + (onRightHalf ? 'side-left' : 'side-right');") && termSrc.includes("if (onRightHalf){ el.style.left = Math.round(md.padL + 4) + 'px'; el.style.right = 'auto'; }") && termSrc.includes("else { el.style.right = Math.round(padR2 + 4) + 'px'; el.style.left = 'auto'; }") && termSrc.includes('var maxW = Math.max(112, Math.floor(md.plotW * 0.5) - 6);') && termCss.includes('.charttip.side-left{') && termCss.includes('.charttip.side-right{') && ((idx, n) => idx >= (n - 1) / 2)(49, 65) === true && ((idx, n) => idx >= (n - 1) / 2)(31, 65) === false && ((idx, n) => idx >= (n - 1) / 2)(32, 65) === true);
    const badgeSrc = termSrc.match(/function fmtBadgeTime\(dateStr, isIntraday\)\{[\s\S]*?\n  \}/);
    const tipSrc = termSrc.match(/function fmtTipTime\(dateStr, isIntraday\)\{[\s\S]*?\n  \}/);
    const fmtFns = (badgeSrc && tipSrc) ? new Function(badgeSrc[0] + '\n' + tipSrc[0] + '; return { badge: fmtBadgeTime, tip: fmtTipTime };')() : null;
    check('날짜·시간 포맷 단위 — 일봉 2026-05-11 · X축 배지 분봉 26-12-18 14:30 · 툴팁 분봉 2026-12-18 14:30', !!fmtFns && fmtFns.badge('2026-05-11', false) === '2026-05-11' && fmtFns.badge('2026-12-18 14:30', true) === '26-12-18 14:30' && fmtFns.tip('2026-05-11', false) === '2026-05-11' && fmtFns.tip('2026-12-18 14:30', true) === '2026-12-18 14:30');
    check('십자선 드로잉 — 세로 점선(서브차트 관통)·가로 점선(종가)·halo 점·Y축 가격 배지·X축 날짜/시간 배지', termSrc.includes("ctx.strokeStyle = P.crossStrong; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);") && termSrc.includes('ctx.moveTo(hx, priceTop); ctx.lineTo(hx, volBot + subBlock); ctx.stroke();') && termSrc.includes('ctx.moveTo(padL, hy); ctx.lineTo(plotRight, hy); ctx.stroke();') && termSrc.includes('ctx.arc(xC(hi2), yP(hb.close), isFocus ? 7 : 6, 0, Math.PI * 2);') && termSrc.includes('ctx.fillStyle = P.haloDot; ctx.fill();') && termSrc.includes('drawPill(fmt(Math.round(hb.close)), axisX, hLabelY, { bg: P.crossBadgeBg, fg: P.crossBadgeFg,') && termSrc.includes('var xbTxt = fmtBadgeTime(hb.date, isIntraday);') && termSrc.includes('var xbY = volBot + subBlock + padB / 2 + 1;'));
    check('플로팅 툴팁 카드 내용 — 날짜/시간 · 종가+전봉 대비 등락률 · 시고저거래량 2열 · 켜진 메인 오버레이 지표만(줄 제한 없음)', termSrc.includes('function updateChartTip(target, idx){') && termSrc.includes('<div class="ct-date">') && termSrc.includes('esc(fmtTipTime(b.date, intra))') && termSrc.includes('<span class="ct-chg ') && termSrc.includes("'<div class=\"ct-grid\">'") && termSrc.includes('<span><i>시</i><b>') && termSrc.includes('<span><i>거래량</i><b>') && termSrc.includes('fmtVolCompact(b.volume)') && termSrc.includes('<div class="ct-ind">') && termSrc.includes('chartIndicatorBits(md, indR, gI, idx, { mainOnly: true })') && termSrc.includes('updateChartTip(target, activeIdx);') && !termCss.includes('-webkit-line-clamp:3'));
    check('지표 핵심값 공용 함수 — SMA20/SMA60·ST·SQZ·UT·RSI·MACD·CCI·OBV·ADX·CMF·W%R·VWAP·PSAR + 읽기줄(전체)·툴팁(mainOnly)', termSrc.includes('function chartIndicatorBits(md, indR, gI, i, opts){') && termSrc.includes('var mainOnly = !!(opts && opts.mainOnly);') && termSrc.includes("bits.push('SMA20 ' + fmt(Math.round(md.sub.sma20[gI])));") && termSrc.includes("bits.push('SMA60 ' + fmt(Math.round(md.sub.sma60[gI])));") && termSrc.includes("bits.push('ST ' + (stdv === 1 ? '매수' : (stdv === -1 ? '매도' : '—')));") && termSrc.includes("+ sqzTurnTag(md.sub.sqz, gI));") && termSrc.includes("bits.push('UT ' + (md.sub.ut.pos[gI] === 1 ? '롱' : (md.sub.ut.pos[gI] === -1 ? '숏' : '대기')));") && termSrc.includes('var bits = chartIndicatorBits(md, indR, gI, i);') && termSrc.includes('sma20: s20, sma60: s60') && termSrc.includes('updateReadout(chartActiveIdx(\'main\'), \'main\');'));
    check('십자선 팔레트 라이트/다크 + 툴팁 CSS — Apple HIG 반투명 라운드 카드·hidden 규칙', termSrc.includes("crossStrong:'rgba(235,235,245,0.58)', halo:'rgba(10,132,255,0.26)', haloDot:'#0A84FF'") && termSrc.includes("crossStrong:'rgba(29,29,31,0.58)', halo:'rgba(0,122,255,0.18)', haloDot:'#007AFF'") && termSrc.includes("crossBadgeBg:'#F5F5F7', crossBadgeFg:'#000000'") && termSrc.includes("crossBadgeBg:'#1D1D1F', crossBadgeFg:'#FFFFFF'") && termCss.includes('.charttip[hidden]{display:none!important}') && termCss.includes('.charttip{') && termCss.includes('border-radius:14px') && termCss.includes('backdrop-filter:var(--topbar-blur)') && termCss.includes('html[data-theme="dark"] .charttip{'));
    /* ── 서브차트 패널 배지 실시간 연동 · 툴팁 거래량 잘림 해소/지표 분리 단위 검사 ── */
    (() => {
      const grabFn = (name) => {
        const m = termSrc.match(new RegExp('  function ' + name + '\\([^\\n]*\\)\\{[\\s\\S]*?\\n  \\}'));
        return m ? m[0] : '';
      };
      const fnNames = ['num', 'fmt', 'fmtSubVal', 'fmtObv', 'fmtVol', 'fmtVolCompact', 'sqzTurnTag', 'subBadgeLiveIdx', 'subBadgeText', 'chartIndicatorBits'];
      const fnSrc = fnNames.map(grabFn).join('\n');
      const F = fnSrc.includes('function subBadgeText') ? new Function(fnSrc + '; return { ' + fnNames.join(', ') + ' };')() : null;
      check('서브차트 배지 단위 함수 추출(num·fmtVol·fmtVolCompact·sqzTurnTag·subBadgeLiveIdx·subBadgeText·chartIndicatorBits)', !!F && fnNames.every(n => typeof F[n] === 'function'));

      check('subBadgeLiveIdx — 십자선 없음 → 최신 봉(n−1) · 호버 idx → 그 봉 · 핀 전역 idx → 뷰포트 상대 idx · 뷰포트 밖 핀 → 최신 봉', !!F && (() => {
        const a = F.subBadgeLiveIdx(null, null, 100, 65);
        const b = F.subBadgeLiveIdx(48, null, 100, 65);
        const c = F.subBadgeLiveIdx(null, 149, 100, 65);
        const d = F.subBadgeLiveIdx(null, 20, 100, 65);
        const e = F.subBadgeLiveIdx(5, 149, 100, 65);
        return a.idx === 64 && a.active === false && b.idx === 48 && b.active === true && c.idx === 49 && c.active === true && d.idx === 64 && d.active === false && e.idx === 5 && e.active === true;
      })());

      const mkSqz = () => {
        const sq = { val: [], sqzOn: [], sqzOff: [], noSqz: [], fireUp: [], zeroCrossUp: [], turnUp1: [] };
        for (let i = 0; i < 65; i++){
          sq.val[i] = i === 49 ? -26213.3 : -1675.1;
          sq.sqzOn[i] = i === 64; sq.sqzOff[i] = i !== 64; sq.noSqz[i] = false;
          sq.fireUp[i] = false; sq.zeroCrossUp[i] = false; sq.turnUp1[i] = false;
        }
        return sq;
      };
      const bd = {
        cci: Array.from({ length: 65 }, (_, i) => i === 49 ? 123.4 : -50),
        obv: { obv: Array.from({ length: 65 }, (_, i) => i === 49 ? 12400000 : 15500000), signal: Array.from({ length: 65 }, (_, i) => i === 49 ? 12000000 : 16000000) },
        rsi: Array.from({ length: 65 }, (_, i) => i === 49 ? 28.4 : 62.2),
        adx: { adx: Array.from({ length: 65 }, (_, i) => i === 49 ? 32.5 : 15), plusDI: Array.from({ length: 65 }, () => 20), minusDI: Array.from({ length: 65 }, () => 10) },
        macd: { macd: Array.from({ length: 65 }, () => -120.5), signal: Array.from({ length: 65 }, () => -100) },
        cmf: Array.from({ length: 65 }, (_, i) => i === 49 ? -0.15 : 0.12),
        wr: Array.from({ length: 65 }, (_, i) => i === 49 ? -85 : -15),
        sqz: mkSqz(),
      };
      check('서브차트 배지 — 십자선 idx 봉의 값·상태(Squeeze -26,213.3 · 해제 / RSI 28.4 · 과매도 / CCI · 과매수 / ADX · 추세 / CMF · 분산 / W%R · 과매도 / OBV · 신호 위)', !!F && F.subBadgeText('sqz', bd, 49, true) === 'Squeeze -26,213.3 · 해제' && F.subBadgeText('rsi', bd, 49, true) === 'RSI(14) 28.4 · 과매도' && F.subBadgeText('cci', bd, 49, true) === 'CCI(20) 123.4 · 과매수' && F.subBadgeText('obv', bd, 49, true) === 'OBV 1240만 · 신호 위' && F.subBadgeText('adx', bd, 49, true) === 'ADX(14) 32.5 · 추세' && F.subBadgeText('adx', bd, 49, false) === 'ADX(14) 32.5 · +DI 20.0 / -DI 10.0 · 추세' && F.subBadgeText('macd', bd, 49, true) === 'MACD(12,26,9) -120.5 · 시그널 아래' && F.subBadgeText('cmf', bd, 49, true) === 'CMF(20) -0.15 · 분산' && F.subBadgeText('wr', bd, 49, true) === 'W%R(14) -85.0 · 과매도', [F.subBadgeText('sqz', bd, 49, true), F.subBadgeText('rsi', bd, 49, true)]);
      check('서브차트 배지 — 최신 봉(64)과 다른 봉(49) 값이 서로 다르게 표시 (최신 기준값으로 고정되지 않음)', !!F && F.subBadgeText('sqz', bd, 64, true) === 'Squeeze -1,675.1 · 응축 ON' && F.subBadgeText('sqz', bd, 49, true) !== F.subBadgeText('sqz', bd, 64, true) && F.subBadgeText('rsi', bd, 64, true) === 'RSI(14) 62.2' && F.subBadgeText('rsi', bd, 49, true) !== F.subBadgeText('rsi', bd, 64, true) && F.subBadgeText('obv', bd, 64, true) === 'OBV 1550만 · 신호 아래' && F.subBadgeText('adx', bd, 64, true) === 'ADX(14) 15.0 · 횡보' && F.subBadgeText('cmf', bd, 64, true) === 'CMF(20) 0.12 · 매집' && F.subBadgeText('wr', bd, 64, true) === 'W%R(14) -15.0 · 과매수');
      check('Squeeze 배지 전환 태그 — 하늘색 전환 / 0선 돌파 / 응축 해제↑ · 데이터 없으면 —', !!F && (() => {
        const s1 = mkSqz(); s1.turnUp1[49] = true;
        const s2 = mkSqz(); s2.zeroCrossUp[49] = true;
        const s3 = mkSqz(); s3.fireUp[49] = true;
        const none = F.subBadgeText('sqz', { sqz: { val: [null], sqzOn: [false], fireUp: [false], zeroCrossUp: [false], turnUp1: [false] } }, 0, true);
        return F.subBadgeText('sqz', { sqz: s1 }, 49, true).endsWith(' · 해제 · 하늘색 전환') && F.subBadgeText('sqz', { sqz: s2 }, 49, true).endsWith(' · 해제 · 0선 돌파') && F.subBadgeText('sqz', { sqz: s3 }, 49, true).endsWith(' · 해제 · 응축 해제↑') && none === 'Squeeze —';
      })());
      check('서브차트 배지 — 데이터 없으면 — (RSI·CCI·MACD·CMF·W%R·OBV·ADX)', !!F && ['rsi', 'cci', 'macd', 'cmf', 'wr', 'obv', 'adx'].every(k => / —$/.test(F.subBadgeText(k, {}, 0, true))) && F.subBadgeText('macd', {}, 0, true) === 'MACD(12,26,9) —' && F.subBadgeText('adx', {}, 0, true) === 'ADX(14) —');

      check('배지 소스 — 십자선 활성(active) 시 · 접두 + 굵은 테두리, VOL 배지도 liveIdx 봉 거래량으로 연동 · 해제 시 최신 봉 복귀', termSrc.includes("var label = (active ? '· ' : '') + txt;") && termSrc.includes('ctx.lineWidth = active ? 1.8 : 1;') && termSrc.includes("sbTitle('VOL ' + fmtVol(disp[liveIdx].volume), isSel ? P.line : P.axis, volTop - 4, isSel);") && termSrc.includes('var liveSel = subBadgeLiveIdx(S[T.hover], S[T.pin], baseIdx, n);') && termSrc.includes('var liveIdx = liveSel.idx, isSel = liveSel.active;') && termSrc.includes('sbTitle(subBadgeText(sbKey, sbData, baseIdx + liveIdx, narrow), sbCols[sbKey] || P.axis, sbTop, isSel);') && !termSrc.includes("sbTitle('Squeeze ' + fmtSubVal(sbSqzLast"));

      check('툴팁 거래량 포맷 — fmtVolCompact(13,967,000)=1,397만 · fmtVol(13,967,000)=1,396.7만주 · 주/… 없이 컴팩트', !!F && F.fmtVolCompact(13967000) === '1,397만' && F.fmtVolCompact(17545000) === '1,755만' && F.fmtVolCompact(525000) === '52.5만' && F.fmtVolCompact(9999) === '9,999' && F.fmtVolCompact(125000000) === '1.25억' && F.fmtVol(13967000) === '1,396.7만주' && F.fmtVolCompact(13967000).indexOf('주') < 0 && F.fmtVolCompact(13967000).indexOf('…') < 0 && F.fmtVolCompact(99999999).indexOf('…') < 0 && F.fmtVolCompact(99999999).length <= 7);
      check('툴팁 거래량 잘림 방지 CSS — 2열 비율 조정 · white-space:nowrap · .ct-grid b 에 ellipsis/overflow hidden 제거', termCss.includes('.charttip .ct-grid{display:grid;grid-template-columns:minmax(0,0.95fr) minmax(0,1.05fr);') && termCss.includes('.charttip .ct-grid b{font-weight:600;color:var(--ink);font-size:11px;white-space:nowrap}') && !/\.charttip \.ct-grid b\{[^}]*text-overflow:ellipsis/.test(termCss) && !/\.charttip \.ct-grid b\{[^}]*overflow:hidden/.test(termCss));

      const arr = (v) => Array.from({ length: 65 }, (_, i) => i === 49 ? v : null);
      const md = { sub: { sma20: arr(197910), sma60: arr(233203), boll: { mid: arr(200000) }, cci: bd.cci, obv: bd.obv, rsi: bd.rsi, st: { dir: arr(-1) }, psar: { dir: arr(-1) }, adx: bd.adx, macd: bd.macd, cmf: bd.cmf, wr: bd.wr, vwap: arr(180000), sqz: bd.sqz, ut: { pos: arr(-1) } } };
      const allInd = { sma: true, bb: true, st: true, psar: true, vwap: true, ut: true, cci: true, obv: true, rsi: true, adx: true, macd: true, cmf: true, wr: true, sqz: true };
      const mainBits = F ? F.chartIndicatorBits(md, allInd, 49, 49, { mainOnly: true }) : [];
      const fullBits = F ? F.chartIndicatorBits(md, allInd, 49, 49) : [];
      check('툴팁 지표 분리 — mainOnly 는 메인 오버레이(SMA20/60·BB·ST·PSAR·VWAP·UT)만, 서브차트 지표(SQZ·RSI·CCI·OBV·ADX·MACD·CMF·W%R)는 제외 · 읽기줄(전체)은 유지', mainBits.join('|') === 'SMA20 197,910|SMA60 233,203|BB 200,000|ST 매도|PSAR 하락|VWAP 180,000|UT 숏' && !mainBits.some(t => /SQZ|RSI|CCI|OBV|ADX|MACD|CMF|W%R/.test(t)) && fullBits.length === mainBits.length + 8 && ['RSI(14) 28.4', 'SQZ -26,213.3', 'CCI(20) 123.4', 'OBV 1240만', 'ADX 32.5', 'MACD -120.5', 'CMF -0.15', 'W%R -85.0'].every(t => fullBits.includes(t)) && termSrc.includes("var bits = chartIndicatorBits(md, indR, gI, i);") && termSrc.includes("chartIndicatorBits(md, indR, gI, idx, { mainOnly: true })") && termCss.includes('.charttip .ct-ind{margin-top:5px;color:var(--ink2);font-size:10px;line-height:1.45}') && !termCss.includes('-webkit-line-clamp'));
    })();
  })();
  check('집중 차트 뷰 오버레이(헤더·툴바·대형 캔버스·닫기)', ['chartFocus', 'focusTitle', 'focusClose', 'focusModeTabs', 'focusRangeTabs', 'focusIndicatorChips', 'focusChartCanvas', 'focusChartReadout'].every(id => termSrc.includes('id="' + id + '"')) && termSrc.includes('role="dialog"') && termSrc.includes('aria-modal="true"') && termSrc.includes('focus-chartwrap'));
  check('집중 뷰 스크롤 잠금(overflow hidden)·복원·ESC 닫기', termSrc.includes("document.body.style.overflow = 'hidden'") && termSrc.includes('document.body.style.overflow = S.focusPrevOverflow') && termSrc.includes("e.key === 'Escape'") && termCss.includes('body.focus-open{overflow:hidden'));
  check('수치 정렬 tabular-nums', termCss.includes('tabular-nums') && termCss.includes('var(--mono)'));
  check('Apple HIG 다크 기본 색 (배경·카드·서브 표면·그린·레드·앰버·블루)', ['#000000', '#1C1C1E', '#2C2C2E', '#30D158', '#FF453A', '#FF9F0A', '#0A84FF'].every(c => termCss.includes(c)));
  check('모바일 반응형 미디어쿼리(1024px 이하 스택)', /@media\s*\(max-width:1024px\)/.test(termCss) && termCss.includes('grid-template-columns:minmax(0,1fr)'));
  check('가로 넘침 방지 처리', termCss.includes('overflow-x:hidden') && termCss.includes('.tablewrap{overflow-x:auto'));

  // Apple HIG 라이트 기본 테마 + Apple HIG 다크 모드 전환
  check('Apple HIG 라이트 기본 토큰 (배경 #F5F5F7·카드 #FFFFFF·헤어라인·그림자)', ['#F5F5F7', '#FFFFFF', 'rgba(0,0,0,0.06)', '0 1px 2px rgba(0,0,0,0.04), 0 4px 16px rgba(0,0,0,0.03)', '#1D1D1F', '#6E6E73', '#86868B'].every(c => termCss.includes(c)));
  check('Apple System Colors (액센트 #007AFF·상승 #248A3D/#34C759·하락 #D70015/#FF3B30·주의 #C93400/#FF9500)', ['#007AFF', '#248A3D', '#34C759', '#D70015', '#FF3B30', '#C93400', '#FF9500'].every(c => termCss.includes(c)));
  check('다크 모드 토큰 오버라이드 html[data-theme="dark"] (배경 #000000·카드 #1C1C1E·서브 #2C2C2E·보더 rgba(255,255,255,0.08))', /html\[data-theme="dark"\]\{/.test(termCss) && ['#000000', '#1C1C1E', '#2C2C2E', 'rgba(255,255,255,0.08)', '#F5F5F7', '#98989D'].every(c => termCss.includes(c)));
  check('다크 모드 텍스트·액센트 (#F5F5F7·#98989D·#0A84FF)', ['--ink:#F5F5F7', '--ink2:#98989D', '--cyan:#0A84FF'].every(c => termCss.includes(c)));
  check('상단 바·티커 스트립 Vibrancy (saturate(180%) blur(20px)·rgba(245,245,247,0.78)·rgba(28,28,30,0.78))', termCss.includes('saturate(180%) blur(20px)') && termCss.includes('-webkit-backdrop-filter') && termCss.includes('rgba(245,245,247,0.78)') && termCss.includes('rgba(28,28,30,0.78)'));
  check('카드 16px 라운드·iOS 세그먼트 트랙(#E9E9EC)과 활성 화이트', termCss.includes('border-radius:16px') && termCss.includes('#E9E9EC') && termCss.includes('--seg-on:#FFFFFF'));
  check('Apple 시스템 폰트 스택 전역 적용', termCss.includes('-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text","Apple SD Gothic Neo","Pretendard",sans-serif'));
  check('제목 자간 -0.025em·패널 헤더 13px 600 var(--muted)', termCss.includes('letter-spacing:-.025em') && /\.ph h2\{[^}]*font:600 13px[^}]*color:var\(--muted\)/.test(termCss));
  check('메시 그라데이션 제거 (배경 radial-gradient 없음)', !/radial-gradient/.test(termCss) && !['56,189,248', '167,139,250', '45,212,191', '253,186,116'].some(c => termCss.includes(c)));
  check('테마 저장 키 fp_theme · 전환 이벤트 fp-theme-change · 기본 light·glass→light 정규화', shellJs.includes('fp_theme') && shellJs.includes('fp-theme-change') && shellJs.includes('localStorage') && shellJs.includes("THEME_DEFAULT = 'light'") && shellJs.includes("t === 'glass'") && shellJs.includes("THEME_META = { light: '#F5F5F7', dark: '#000000' }"));
  check('테마 토글 버튼(달/해 아이콘 + 다크/라이트 필)이 상단 바에 포함', shellJs.includes('themeToggle') && shellJs.includes('theme-toggle') && shellJs.includes('tt-ico') && shellJs.includes('tt-lbl'));
  const loginSrc = fs.readFileSync(path.join(__dirname, 'public', 'login.html'), 'utf8');
  check('login.html 테마 토글·terminal-shell.js 연결', loginSrc.includes('id="themeToggle"') && loginSrc.includes('data-theme-toggle') && loginSrc.includes('<script src="/terminal-shell.js"></script>'));
  check('terminal.html 캔버스 테마 팔레트·전환 재렌더', termSrc.includes('function chartPalette()') && termSrc.includes("addEventListener('fp-theme-change'"));
  check('terminal.html 라인/캔들 세그먼트 토글(기본 라인)', termSrc.includes('id="chartModeTabs"') && termSrc.includes('data-mode="line"') && termSrc.includes('data-mode="candle"') && termSrc.includes("chartMode:'line'") && termSrc.includes("S.chartMode = mode"));
  check('terminal.html Apple 스타일 차트(스무스 라인+그라데이션·얇은 캔들·수평 점선 그리드·라운드 필 라벨·은은한 거래량) · 캔들·거래량·일목 구름 한국식(양봉·양운 빨강 / 음봉·음운 파랑)', termSrc.includes('createLinearGradient') && termSrc.includes('smoothPath') && termSrc.includes('roundRect(ctx, px, py, pw, ph, ph / 2)') && termSrc.includes('setLineDash([4, 4])') && termSrc.includes('#007AFF') && termSrc.includes('#0A84FF') && termSrc.includes('#FF3B30') && termSrc.includes('#FF453A') && termSrc.includes("candleUp:'#FF3B30', candleDown:'#007AFF'") && termSrc.includes("candleUp:'#FF453A', candleDown:'#0A84FF'") && termSrc.includes("volUp:'rgba(255,59,48,0.18)', volDown:'rgba(0,122,255,0.15)'") && termSrc.includes("cloudUpFill:'rgba(255,69,58,0.16)', cloudUpLine:'rgba(255,69,58,0.52)'") && termSrc.includes("cloudDownFill:'rgba(10,132,255,0.16)', cloudDownLine:'rgba(10,132,255,0.52)'") && termSrc.includes('background:var(--kr-up-fg)"></span>상승 캔들') && termSrc.includes('background:var(--kr-down-fg)"></span>하락 캔들'));
  const idxSrc = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const simSrc = fs.readFileSync(path.join(__dirname, 'public', 'simulator.html'), 'utf8');
  check('계산기·시뮬레이터 SVG 차트 테마 팔레트·전환 재렌더', idxSrc.includes('function chartPalette()') && idxSrc.includes("addEventListener('fp-theme-change'") && simSrc.includes('function chartPalette()') && simSrc.includes("addEventListener('fp-theme-change'"));
  check('계산기·시뮬레이터 SVG 차트 Apple 색·둥근 캡·에어리어 그라데이션 · 시뮬레이터 매수 마커 한국식(물타기 파랑 / 불타기 빨강)', idxSrc.includes('#248A3D') && idxSrc.includes('#D70015') && idxSrc.includes('#0A84FF') && idxSrc.includes('stroke-linecap="round"') && idxSrc.includes('rx="9"') && simSrc.includes('#007AFF') && simSrc.includes("down:'#0A84FF', up:'#FF453A'") && simSrc.includes("down:'#007AFF', up:'#FF3B30'") && simSrc.includes('simAreaGrad') && simSrc.includes('stroke-linecap="round"'));

  // 데이터 정책·가짜 숫자 금지
  check('가짜 숫자 생성 코드 없음(Math.random 미사용)', !/Math\.random/.test(termSrc) && !/Math\.random/.test(shellJs) && !/Math\.random/.test(termCss));
  check('"데이터 없음" 표기 존재', termSrc.includes('데이터 없음') && shellJs.includes('데이터 없음'));
  check('LIVE/CACHED/DELAYED 상태 배지 로직', (termSrc.includes("label:'LIVE'") || shellJs.includes("label: 'LIVE'")) && (termSrc.includes("label:'CACHED'") || shellJs.includes("label: 'CACHED'")) && (termSrc.includes("label:'DELAYED'") || shellJs.includes("label: 'DELAYED'")));
  check('공통 셸이 지수·스캔 스트립 API만 사용(api/market-strip·api/intraday/signals·api/search)', ['api/market-strip', 'api/intraday/signals', 'api/search'].every(u => shellJs.includes(u)));
  check('공통 셸 검색 → terminal.html?code= 연동', shellJs.includes('terminal.html?code='));
  check('fairvalue-core.js 공용 모듈 사용', termSrc.includes('<script src="fairvalue-core.js"></script>') && termSrc.includes('FairValueCore'));
  check('계산기와 같은 안전마진(mos) 매수구간 사용', termSrc.includes('buy1') && termSrc.includes('buy2') && termSrc.includes('mos/200') && termSrc.includes('mos/100'));
  check('3국면 적정가·괴리율·초과이익 마진 열', termSrc.includes('kAdj / w') && termSrc.includes('적정주가') && termSrc.includes('괴리율') && termSrc.includes('분할 매수 구간') && termSrc.includes('초과이익 마진'));
  check('시나리오 랩 입력(kBase·kAdj·w·신용등급)', termSrc.includes('id="labGrade"') && termSrc.includes('id="labKbase"') && termSrc.includes('id="labKadj"') && termSrc.includes('id="labW"') && termSrc.includes('민감도'));
  check('터미널 API 엔드포인트만 호출(api/watchlist·api/intraday/signals·api/stock·api/chart·api/market-strip·api/terminal/flow)', ['api/watchlist', 'api/intraday/signals', 'api/stock/', 'api/chart/', 'api/market-strip', 'api/terminal/flow/', 'api/search'].every(u => termSrc.includes(u)));

  for (const rel of ['public/index.html', 'index.html', 'public/watchlist.html']) {
    const s = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    check(rel + ' 상단 내비게이션에 터미널 → 링크', /<a href="terminal\.html"[^>]*>터미널 →<\/a>/.test(s));
  }

  /* ══════════════ 1b. 전체 8개 HTML 페이지 공통 셸·필수 DOM ID 스모크 ══════════════ */
  console.log('\n[1b] 전체 페이지 터미널 UI 통일 스모크 검사');
  const PAGES = [
    ['public/terminal.html', 'terminal', ['shellRoot', 'searchForm', 'searchInput', 'suggest', 'chartCanvas', 'matrixBody', 'labBody', 'fundBody', 'flowBody', 'diagBody']],
    ['public/index.html', 'calculator', ['shellRoot', 'q', 'btnFetch', 'picker', 'fstatus', 'api', 'name', 'price', 'equity', 'roe3', 'roe2', 'roe1', 'roew', 'shares', 'treasury', 'grade', 'kbase', 'btnAdd', 'btnClear', 'btnShare', 'shareMsg', 'idxNow', 'idxMa', 'idxHigh', 'judge', 'verdict', 'vsub', 'vtag', 'vbig', 'vline', 'track', 'mark', 'marklab', 'warn', 'cards', 'chart', 'tsub', 'wtable', 'psub', 'ptable', 'pnote', 'cmpSec', 'cmptable']],
    ['public/watchlist.html', 'watchlist', ['shellRoot', 'regimeLabel', 'metaRegime', 'metaKbase', 'metaScan', 'metaUniverse', 'wlUpdated', 'catTabs', 'wlBody', 'sigTabs', 'sigBody', 'sigNote', 'errbox']],
    ['public/simulator.html', 'simulator', ['shellRoot', 'q', 'btnSearch', 'picker', 'fstatus', 'presets', 'start', 'end', 'stockLabel', 'initial', 'downOn', 'downTrig', 'downAmt', 'downMult', 'downMax', 'upOn', 'upTrig', 'upAmt', 'upMult', 'upMax', 'btnRun', 'runStatus', 'resultSec', 'periodLabel', 'verdict', 'rInvested', 'rShares', 'rAvg', 'rValue', 'rProfit', 'rReturn', 'lumpNote', 'chart', 'tradeTable']],
    ['public/screener.html', 'screener', ['shellRoot', 'market', 'n', 'regime', 'kbase', 'weightGap', 'weightFlow', 'weightVolume', 'flowDays', 'minGap', 'minFlow', 'minVolRatio', 'btnScan', 'status', 'resultSec', 'topTitle', 'scanMeta', 'funnelStrip', 'cards', 'kosdaqSec', 'cardsKosdaq', 'emptyMsg', 'runnerSec', 'runnerTable', 'recoDate', 'asOfDate', 'recoPicks', 'btnPerf', 'perfStatus', 'perfResult', 'perfVerdict', 'perfTable', 'buildInfo']],
    ['public/momentum.html', 'momentum', ['shellRoot', 'condSec', 'condMeta', 'btnToggleCond', 'condPanel', 'condList', 'condNote', 'market', 'n', 'barsAgo', 'regime', 'kbase', 'minTurnover', 'weightCond', 'weightSector', 'weightVolume', 'weightKeyword', 'keywords', 'minPass', 'btnScan', 'status', 'marketSec', 'marketMeta', 'marketVerdict', 'sectorChips', 'sectorChipsDown', 'resultSec', 'cards', 'kosdaqSec', 'cardsKosdaq', 'emptyMsg', 'runnerSec', 'runnerTable', 'funnelSec', 'funnelTable', 'recoDate', 'asOfDate', 'recoPicks', 'btnPerf', 'perfStatus', 'perfResult', 'perfVerdict', 'perfTable', 'buildInfo']],
    ['public/us-momentum.html', 'us-momentum', ['shellRoot', 'condMeta', 'btnToggleCond', 'condPanel', 'condList', 'condNote', 'mode', 'n', 'barsAgo', 'minPass', 'minPrice', 'minMarketCap', 'minTurnover', 'minListedYears', 'weightCond', 'weightSector', 'weightVolume', 'weightKeyword', 'regime', 'kbase', 'keywords', 'btnScan', 'status', 'marketSec', 'marketMeta', 'marketVerdict', 'sectorChips', 'sectorChipsDown', 'resultSec', 'cards', 'emptyMsg', 'runnerSec', 'runnerTable', 'funnelSec', 'funnelTable', 'buildInfo']],
    ['public/backtest.html', 'backtest', ['shellRoot', 'market', 'n', 'krDays', 'range', 'pullback', 'pullbackWait', 'addOn', 'firstWeight', 'target', 'stop', 'hold', 'splitDate', 'useBase', 'baseLabel', 'filterList', 'btnRun', 'btnClear', 'status', 'resultSec', 'resultMeta', 'verdict', 'kpis', 'edgeNote', 'addOnBox', 'addOnTable', 'addOnNote', 'splitTable', 'yearTable', 'passTable', 'maxFilters', 'objective', 'minTrades', 'minYearAvg', 'btnSearch', 'searchStatus', 'searchSec', 'searchMeta', 'freqTable', 'baselineNote', 'comboTable', 'compareSec', 'compareTable', 'tradesSec', 'tradeTable', 'buildInfo']],
    ['public/jelly.html', 'jelly', ['shellRoot', 'heroFinal', 'kpiReturn', 'kpiMdd', 'kpiWin', 'kpiPf', 'kpiVsBench', 'equityChart', 'ordersNote', 'orderList', 'ordersEmpty', 'positionsBox', 'positionsList', 'watchBox', 'watchList', 'excludedBox', 'excludedList', 'allocBar', 'ruleList', 'breakerList', 'tradeBody', 'tradeEmpty', 'footNote', 'errbox']],
  ];
  for (const [rel, active, ids] of PAGES) {
    const s = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    check(rel + ' 공통 셸 CSS·JS 연결', s.includes('<link rel="stylesheet" href="terminal-shell.css">') && s.includes('<script src="terminal-shell.js"></script>') && s.includes('<div id="shellRoot"></div>'));
    check(rel + ' data-shell-active="' + active + '"', s.includes('data-shell-active="' + active + '"'));
    const missing = ids.filter(id => !s.includes('id="' + id + '"') && !shellJs.includes('id="' + id + '"'));
    check(rel + ' 필수 DOM ID ' + ids.length + '개 존재', missing.length === 0, missing);
    check(rel + ' Math.random 미사용·라이트 테마 잔재 없음', !/Math\.random/.test(s) && !/#EDF0F4|--paper:#EDF0F4|--ink:#16202C/.test(s));
    const refs = Array.from(s.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)).map(m => m[1]);
    const refMissing = Array.from(new Set(refs)).filter(id => !s.includes('id="' + id + '"') && !shellJs.includes('id="' + id + '"'));
    check(rel + ' $() 참조 ID 모두 정의됨(셸 포함)', refMissing.length === 0, refMissing);
  }

  check('전 페이지 data-theme="light" 기본값·조기 적용 스크립트(glass→light)', PAGES.every(([rel]) => { const s = fs.readFileSync(path.join(__dirname, rel), 'utf8'); return /<html[^>]*data-theme="light"/.test(s) && s.includes('fp_theme') && s.includes('"dark":"light"'); }));
  check('login.html data-theme="light" 기본값·조기 적용 스크립트', /<html[^>]*data-theme="light"/.test(loginSrc) && loginSrc.includes("'dark':'light'"));

  /* ══════════════ 1c. 차트 지표 계산(public/indicators.js) 단위 검사 ══════════════ */
  console.log('\n[1c] 차트 지표 계산 — SMA·볼린저밴드·일목균형표·매물대·피보나치 되돌림');
  {
    // SMA
    const sm = IND.sma([1, 2, 3, 4, 5], 3);
    check('SMA(3) — 앞 구간 null, 이후 평균', sm[0] === null && sm[1] === null && near(sm[2], 2) && near(sm[3], 3) && near(sm[4], 4), sm);
    check('SMA — 데이터 부족 시 전부 null', IND.sma([1, 2], 5).every(v => v === null));

    // 볼린저밴드 20일 ±2σ
    const flat = IND.bollinger(new Array(25).fill(100), 20, 2);
    check('볼린저 — 19봉 이전 null, 20번째부터 값', flat.mid[18] === null && flat.upper[18] === null && near(flat.mid[19], 100) && near(flat.upper[19], 100) && near(flat.lower[19], 100));
    const bb = IND.bollinger([10, 12, 14], 3, 2);
    const sd = Math.sqrt(((10 - 12) ** 2 + 0 + (14 - 12) ** 2) / 3);
    check('볼린저 — 중심선=SMA, 상단/하단=중심±2×모표준편차', near(bb.mid[2], 12) && near(bb.sd[2], sd) && near(bb.upper[2], 12 + 2 * sd) && near(bb.lower[2], 12 - 2 * sd), { mid: bb.mid[2], sd: bb.sd[2], up: bb.upper[2] });
    const bb20 = IND.bollinger(CHART_ROWS.map(r => r.close), 20, 2);
    const lastI = CHART_ROWS.length - 1;
    check('볼린저 — 실제 120봉에서 상단>중심>하단, ±2σ 관계 유지', bb20.upper[lastI] > bb20.mid[lastI] && bb20.mid[lastI] > bb20.lower[lastI] && near(bb20.upper[lastI] - bb20.mid[lastI], 2 * bb20.sd[lastI], 1e-6));

    // 일목균형표
    const bars100 = Array.from({ length: 100 }, (_, i) => ({
      date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
      open: 100 + i, high: 100 + i + ((i * 7) % 11), low: 100 + i - ((i * 5) % 9), close: 100 + i + ((i * 3) % 5), volume: 1000 + i,
    }));
    const ich = IND.ichimoku(bars100);
    const midOf = (a, b) => (Math.max(...bars100.slice(a, b + 1).map(x => x.high)) + Math.min(...bars100.slice(a, b + 1).map(x => x.low))) / 2;
    check('일목 전환선 — 9봉 고가·저가 중간값(8번째부터)', ich.tenkan[7] === null && near(ich.tenkan[8], midOf(0, 8)) && near(ich.tenkan[30], midOf(22, 30)));
    check('일목 기준선 — 26봉 고가·저가 중간값(25번째부터)', ich.kijun[24] === null && near(ich.kijun[25], midOf(0, 25)) && near(ich.kijun[60], midOf(35, 60)));
    check('일목 선행스팬1 = (전환선+기준선)/2, 선행스팬2 = 52봉 중간값', near(ich.senkouA[40], (ich.tenkan[40] + ich.kijun[40]) / 2) && ich.senkouB[50] === null && near(ich.senkouB[51], midOf(0, 51)));
    check('일목 구름 위치 — 선행스팬을 26봉 뒤로 밀어 그림(cloudA[i]=senkouA[i-26])', ich.cloudA[25] === null && near(ich.cloudA[60], ich.senkouA[34]) && near(ich.cloudB[80], ich.senkouB[54]));
    check('일목 후행스팬 — 종가를 26봉 앞으로(25봉 전까지, chikou[i]=close[i+26])', near(ich.chikou[10], bars100[36].close) && ich.chikou[74] === null && near(ich.chikou[73], bars100[99].close));
    const shortIch = IND.ichimoku(bars100.slice(0, 30));
    check('일목 — 52봉 미만이면 선행스팬2·구름 없음(null)', shortIch.senkouB.every(v => v === null) && shortIch.cloudB.every(v => v === null) && shortIch.senkouA[29] !== null);

    // 매물대(거래량 프로파일)
    const vp = IND.volumeProfile(bars100, 100, 200, 12);
    const sumVp = vp.reduce((a, b) => a + b.vol, 0);
    const sumBarV = bars100.reduce((a, b) => a + b.volume, 0);
    check('매물대 — 12구간 합계 = 전체 거래량(봉별 고·저 겹침 비례 배분)', vp.length === 12 && near(sumVp, sumBarV, 0.01), { sumVp, sumBarV });
    check('매물대 — 구간 경계 오름차순·연속', vp.every((b, i) => i === 0 || near(vp[i - 1].hi, b.lo, 1e-9)) && near(vp[0].lo, 100) && near(vp[11].hi, 200));
    const vp2 = IND.volumeProfile([{ high: 150, low: 150, close: 150, volume: 500 }, { high: 110, low: 110, close: 110, volume: 100 }], 100, 200, 10);
    check('매물대 — 특정 가격대에 거래가 몰리면 그 구간 거래량이 가장 큼', vp2[5].vol === 500 && vp2[1].vol === 100 && vp2[5].vol > vp2[1].vol);

    // 자동 피보나치 되돌림 (트레이딩뷰 스타일)
    check('피보나치 — 모듈 export', typeof IND.fibonacciRetracement === 'function');
    const fibRatios = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
    const fibLabelList = ['0%', '23.6%', '38.2%', '50%', '61.8%', '78.6%', '100%'];
    // 상승 추세: 저점(100)이 먼저(idx 0), 고점(160)이 나중(idx 2)
    const upBars = [
      { open: 105, high: 110, low: 100, close: 108 },
      { open: 108, high: 130, low: 105, close: 125 },
      { open: 125, high: 160, low: 120, close: 150 },
      { open: 150, high: 152, low: 130, close: 135 },
    ];
    const fibUp = IND.fibonacciRetracement(upBars, 0, upBars.length - 1);
    check('피보나치 — 상승 추세 판별(저점 먼저 → 고점 나중, trend:up) · 고점·저점·인덱스', fibUp && fibUp.trend === 'up' && fibUp.high === 160 && fibUp.low === 100 && fibUp.highIdx === 2 && fibUp.lowIdx === 0 && fibUp.range === 60, fibUp);
    check('피보나치 — 7개 표준 레벨(ratio·label) 0/23.6/38.2/50/61.8/78.6/100%', fibUp && fibUp.levels.length === 7 && fibUp.levels.every((l, i) => near(l.ratio, fibRatios[i], 1e-9) && l.label === fibLabelList[i]), fibUp && fibUp.levels.map(l => l.label));
    check('피보나치 — 상승 추세 되돌림 가격 = high − range×r (0%=고점, 100%=저점)', fibUp && near(fibUp.levels[0].price, 160) && near(fibUp.levels[1].price, 160 - 60 * 0.236) && near(fibUp.levels[2].price, 160 - 60 * 0.382) && near(fibUp.levels[3].price, 130) && near(fibUp.levels[4].price, 160 - 60 * 0.618) && near(fibUp.levels[5].price, 160 - 60 * 0.786) && near(fibUp.levels[6].price, 100), fibUp && fibUp.levels.map(l => l.price));
    // 하락 추세: 고점(210)이 먼저(idx 1), 저점(120)이 나중(idx 2)
    const downBars = [
      { open: 190, high: 200, low: 180, close: 185 },
      { open: 185, high: 210, low: 150, close: 155 },
      { open: 155, high: 170, low: 120, close: 125 },
      { open: 125, high: 160, low: 130, close: 150 },
    ];
    const fibDown = IND.fibonacciRetracement(downBars, 0, downBars.length - 1);
    check('피보나치 — 하락 추세 판별(고점 먼저 → 저점 나중, trend:down) · 고점·저점·인덱스', fibDown && fibDown.trend === 'down' && fibDown.high === 210 && fibDown.low === 120 && fibDown.highIdx === 1 && fibDown.lowIdx === 2 && fibDown.range === 90, fibDown);
    check('피보나치 — 하락 추세 되돌림 가격 = low + range×r (0%=저점, 100%=고점)', fibDown && near(fibDown.levels[0].price, 120) && near(fibDown.levels[1].price, 120 + 90 * 0.236) && near(fibDown.levels[2].price, 120 + 90 * 0.382) && near(fibDown.levels[3].price, 165) && near(fibDown.levels[4].price, 120 + 90 * 0.618) && near(fibDown.levels[5].price, 120 + 90 * 0.786) && near(fibDown.levels[6].price, 210), fibDown && fibDown.levels.map(l => l.price));
    const fibDown2 = IND.fibonacciRetracement(downBars, 0, downBars.length - 1);
    check('피보나치 — 상승·하락 7레벨 라벨 동일 세트', fibUp && fibDown2 && fibUp.levels.map(l => l.label).join(',') === fibDown2.levels.map(l => l.label).join(','));
    // 표시 구간(startIdx..endIdx) 밖의 극점은 무시
    const fibRange = IND.fibonacciRetracement([
      { open: 1, high: 999, low: 1, close: 1 },
      { open: 110, high: 120, low: 100, close: 115 },
      { open: 115, high: 140, low: 110, close: 130 },
      { open: 1, high: 2, low: -999, close: 1 },
    ], 1, 2);
    check('피보나치 — 표시 구간(startIdx..endIdx) 안의 고점·저점만 사용', fibRange && fibRange.high === 140 && fibRange.low === 100 && fibRange.highIdx === 2 && fibRange.lowIdx === 1 && fibRange.trend === 'up' && fibRange.startIdx === 1 && fibRange.endIdx === 2, fibRange);
    check('피보나치 — 빈 배열·역전 인덱스·범위 밖 인덱스·고가/저가 누락은 null', IND.fibonacciRetracement([], 0, 0) === null && IND.fibonacciRetracement(upBars, 3, 1) === null && IND.fibonacciRetracement(upBars, 10, 20) === null && IND.fibonacciRetracement([{ open: 1, close: 1 }], 0, 0) === null);
    check('피보나치 — 평탄 구간(고가=저가)은 null', IND.fibonacciRetracement([{ high: 100, low: 100, open: 100, close: 100 }, { high: 100, low: 100, open: 100, close: 100 }], 0, 1) === null && IND.fibonacciRetracement([{ high: 100, low: 100 }], 0, 0) === null);
    const fibOneUp = IND.fibonacciRetracement([{ open: 100, close: 110, high: 120, low: 90 }], 0, 0);
    const fibOneDown = IND.fibonacciRetracement([{ open: 110, close: 100, high: 120, low: 90 }], 0, 0);
    check('피보나치 — 한 봉에 고점·저점이 모두 있으면 종가≥시가면 up, 아니면 down', fibOneUp && fibOneUp.trend === 'up' && near(fibOneUp.levels[0].price, 120) && near(fibOneUp.levels[6].price, 90) && fibOneDown && fibOneDown.trend === 'down' && near(fibOneDown.levels[0].price, 90) && near(fibOneDown.levels[6].price, 120));
    const fibAll = IND.fibonacciRetracement(CHART_ROWS, 0, CHART_ROWS.length - 1);
    const allHi = Math.max(...CHART_ROWS.map(r => r.high)), allLo = Math.min(...CHART_ROWS.map(r => r.low));
    check('피보나치 — 실제 120봉 전체 구간에서 고점·저점 일치, 7레벨 가격이 고점~저점 안에 단조 배치', (() => {
      if (!fibAll) return false;
      const prices = fibAll.levels.map(l => l.price);
      const mono = fibAll.trend === 'down' ? prices.every((p, i) => i === 0 || p >= prices[i - 1] - 1e-9) : prices.every((p, i) => i === 0 || p <= prices[i - 1] + 1e-9);
      return fibAll.high === allHi && fibAll.low === allLo && prices.every(p => p >= allLo && p <= allHi) && mono;
    })(), fibAll && fibAll.levels.map(l => l.price));

    // 자동 피보나치 확장 (트레이딩뷰 추세 기반 A→B→C 파동)
    check('피보나치 확장 — 모듈 export', typeof IND.fibonacciExtension === 'function');
    const extRatios = [1.0, 1.272, 1.618, 2.0, 2.618];
    const extLabels = ['100%', '127.2%', '161.8%', '200%', '261.8%'];
    const extUpBars = [
      { open: 105, high: 110, low: 100, close: 108 },   // A: 저점 100 (idx 0)
      { open: 108, high: 160, low: 105, close: 150 },   // B: 고점 160 (idx 1)
      { open: 150, high: 148, low: 130, close: 132 },   // C: 되돌림 저점 130 (idx 2)
      { open: 140, high: 146, low: 136, close: 144 },
    ];
    const extUp = IND.fibonacciExtension(extUpBars, 0, extUpBars.length - 1);
    check('피보나치 확장 — 상승 파동(저점 A → 고점 B → 이후 최저 저점 C) · trend:up · a/b/c · wave', extUp && extUp.trend === 'up' && extUp.a.idx === 0 && extUp.a.price === 100 && extUp.b.idx === 1 && extUp.b.price === 160 && extUp.c.idx === 2 && extUp.c.price === 130 && extUp.wave === 60, extUp);
    check('피보나치 확장 — 5개 표준 레벨(1.0/1.272/1.618/2.0/2.618) ratio·label', extUp && extUp.levels.length === 5 && extUp.levels.every((l, i) => near(l.ratio, extRatios[i], 1e-9) && l.label === extLabels[i]), extUp && extUp.levels.map(l => l.label));
    check('피보나치 확장 — 상승 목표가 = C + wave×r', extUp && extUp.levels.every(l => near(l.price, 130 + 60 * l.ratio, 1e-9)) && near(extUp.levels[2].price, 227.08) && near(extUp.levels[4].price, 287.08), extUp && extUp.levels.map(l => l.price));
    const extDownBars = [
      { open: 190, high: 210, low: 180, close: 185 },   // A: 고점 210 (idx 0)
      { open: 130, high: 135, low: 120, close: 125 },   // B: 저점 120 (idx 1)
      { open: 125, high: 160, low: 125, close: 155 },   // C: 반등 고점 160 (idx 2)
      { open: 155, high: 150, low: 128, close: 130 },
    ];
    const extDown = IND.fibonacciExtension(extDownBars, 0, extDownBars.length - 1);
    check('피보나치 확장 — 하락 파동(고점 A → 저점 B → 이후 최고 고점 C) · trend:down · a/b/c · wave', extDown && extDown.trend === 'down' && extDown.a.idx === 0 && extDown.a.price === 210 && extDown.b.idx === 1 && extDown.b.price === 120 && extDown.c.idx === 2 && extDown.c.price === 160 && extDown.wave === 90, extDown);
    check('피보나치 확장 — 하락 목표가 = C − wave×r (5레벨)', extDown && extDown.levels.length === 5 && extDown.levels.every(l => near(l.price, 160 - 90 * l.ratio, 1e-9)) && near(extDown.levels[0].price, 70) && near(extDown.levels[2].price, 160 - 90 * 1.618), extDown && extDown.levels.map(l => l.price));
    // B가 구간 끝(마지막 봉)이라 이후 C가 없으면 → 끝 봉 이전의 최근 스윙을 B로 다시 잡고 C를 찾는다
    const extEndBars = [
      { open: 105, high: 112, low: 100, close: 108 },   // A: 저점 100 (idx 0)
      { open: 110, high: 140, low: 108, close: 138 },   // 최근 스윙 고점 140 (idx 1) → B
      { open: 138, high: 165, low: 130, close: 160 },   // 마지막 봉이 구간 최고 165 → 이후 봉 없음, 저가 130이 C
    ];
    const extEnd = IND.fibonacciExtension(extEndBars, 0, extEndBars.length - 1);
    check('피보나치 확장 — B가 구간 끝이면 B 이전 최근 스윙을 B로 재선정해 C 탐색', extEnd && extEnd.trend === 'up' && extEnd.a.idx === 0 && extEnd.a.price === 100 && extEnd.b.idx === 1 && extEnd.b.price === 140 && extEnd.c.idx === 2 && extEnd.c.price === 130 && extEnd.wave === 40, extEnd);
    check('피보나치 확장 — C가 될 이후 봉도 이전 스윙도 없으면 null (2봉 상승·한 봉)', IND.fibonacciExtension([{ high: 110, low: 100 }, { high: 120, low: 105 }], 0, 1) === null && IND.fibonacciExtension([{ open: 100, close: 110, high: 120, low: 90 }], 0, 0) === null);
    check('피보나치 확장 — 빈 배열·역전 인덱스·범위 밖 인덱스·고가/저가 누락은 null', IND.fibonacciExtension([], 0, 0) === null && IND.fibonacciExtension(extUpBars, 3, 1) === null && IND.fibonacciExtension(extUpBars, 10, 20) === null && IND.fibonacciExtension([{ open: 1, close: 1 }], 0, 0) === null);
    check('피보나치 확장 — 평탄 구간(고가=저가)은 null', IND.fibonacciExtension([{ high: 100, low: 100, open: 100, close: 100 }, { high: 100, low: 100, open: 100, close: 100 }], 0, 1) === null && IND.fibonacciExtension([{ high: 100, low: 100 }], 0, 0) === null);
    const extRange = IND.fibonacciExtension([
      { open: 1, high: 999, low: 1, close: 1 },
      { open: 110, high: 120, low: 100, close: 115 },
      { open: 115, high: 140, low: 110, close: 130 },
      { open: 130, high: 132, low: 125, close: 128 },
      { open: 1, high: 2, low: -999, close: 1 },
    ], 1, 3);
    check('피보나치 확장 — 표시 구간(startIdx..endIdx) 안의 봉만 사용', extRange && extRange.trend === 'up' && extRange.a.idx === 1 && extRange.a.price === 100 && extRange.b.idx === 2 && extRange.b.price === 140 && extRange.c.idx === 3 && extRange.c.price === 125 && extRange.wave === 40, extRange);
    const extAll = IND.fibonacciExtension(CHART_ROWS, 0, CHART_ROWS.length - 1);
    check('피보나치 확장 — 실제 120봉에서 A→B→C 순서·wave 일치·5레벨 단조 배치', (() => {
      if (!extAll) return false;
      const prices = extAll.levels.map(l => l.price);
      const mono = extAll.trend === 'down' ? prices.every((p, i) => i === 0 || p <= prices[i - 1] + 1e-9) : prices.every((p, i) => i === 0 || p >= prices[i - 1] - 1e-9);
      const order = extAll.a.idx < extAll.b.idx && extAll.b.idx < extAll.c.idx;
      return order && near(extAll.wave, Math.abs(extAll.b.price - extAll.a.price), 1e-9) && mono && extAll.levels.length === 5;
    })(), extAll && extAll.levels.map(l => l.price));

    // 초보자용 파동 위치 한 줄 가이드 (waveGuide) — 상승 5케이스 · 하락 3케이스 · null
    check('파동 가이드 — 모듈 export', typeof IND.waveGuide === 'function');
    // 상승: A 저점 100(idx0) → B 고점 160(idx1) → C 되돌림 저점 130(idx2), 확장 161.8% = 130 + 60×1.618 = 227.08
    const wgUp2 = IND.waveGuide(extUpBars, 0, extUpBars.length - 1, 130);
    check('파동 가이드(상승) — 되돌림 38.2~61.8% 구간 → wave2 · good · 눌림목(2파 후보) · 참고가(지지·손절·목표)', wgUp2 && wgUp2.trend === 'up' && wgUp2.phase === 'wave2' && wgUp2.tone === 'good' && wgUp2.badge === '눌림목(2파 후보)' && wgUp2.message === '1파 상승의 38.2~61.8% 되돌림 구간 · 지지 확인 후 분할 관심' && wgUp2.retracePct === 50 && /지지 123\(61\.8%\)/.test(wgUp2.refLabel) && /손절 100\(A 저점\)/.test(wgUp2.refLabel) && /목표 227\(161\.8% 확장\)/.test(wgUp2.refLabel), wgUp2);
    const wgUp2Near = IND.waveGuide(extUpBars, 0, extUpBars.length - 1, 122.8);
    check('파동 가이드(상승) — 61.8% 바로 근처(62%)도 wave2로 추정', wgUp2Near && wgUp2Near.retracePct === 62 && wgUp2Near.phase === 'wave2' && wgUp2Near.tone === 'good', wgUp2Near);
    const wgUp3 = IND.waveGuide(extUpBars, 0, extUpBars.length - 1, 170);
    check('파동 가이드(상승) — 고점(B) 돌파 ~ 확장 161.8% 미만 → wave3 · info · 본 상승(3파 후보)', wgUp3 && wgUp3.trend === 'up' && wgUp3.phase === 'wave3' && wgUp3.tone === 'info' && wgUp3.badge === '본 상승(3파 후보)' && wgUp3.message === '직전 고점 돌파 흐름 · 확장 161.8% 목표가 참고' && wgUp3.retracePct === -16.7 && /직전 고점 160 돌파/.test(wgUp3.refLabel) && /227/.test(wgUp3.refLabel), wgUp3);
    const wgUp5 = IND.waveGuide(extUpBars, 0, extUpBars.length - 1, 230);
    check('파동 가이드(상승) — 확장 161.8% 이상 도달 → wave5 · warn · 과열·익절 참고(5파 후보)', wgUp5 && wgUp5.trend === 'up' && wgUp5.phase === 'wave5' && wgUp5.tone === 'warn' && wgUp5.badge === '과열·익절 참고(5파 후보)' && wgUp5.message === '확장 161.8% 이상 도달 · 신규 추격보다 분할 익절 참고' && near(wgUp5.ext1618, 227.08, 1e-6) && wgUp5.retracePct === -116.7, wgUp5);
    const wgUpCaution = IND.waveGuide(extUpBars, 0, extUpBars.length - 1, 115);
    check('파동 가이드(상승) — 되돌림 61.8% 초과 하락(바닥 A 근처) → caution · warn · 지지 이탈 주의', wgUpCaution && wgUpCaution.trend === 'up' && wgUpCaution.phase === 'caution' && wgUpCaution.tone === 'warn' && wgUpCaution.badge === '지지 이탈 주의' && wgUpCaution.message === '되돌림 61.8% 하회 · 1파 저점 지지 여부 확인 필요' && wgUpCaution.retracePct === 75 && /저점 A 100 지지 확인/.test(wgUpCaution.refLabel), wgUpCaution);
    const wgUpShallow = IND.waveGuide(extUpBars, 0, extUpBars.length - 1, 150);
    check('파동 가이드(상승) — 고점(B)~되돌림 38.2% 미만(얕은 조정) → shallow · info · 얕은 조정(1~2파 초입)', wgUpShallow && wgUpShallow.trend === 'up' && wgUpShallow.phase === 'shallow' && wgUpShallow.tone === 'info' && wgUpShallow.badge === '얕은 조정(1~2파 초입)' && wgUpShallow.message === '38.2% 눌림목 전 구간 · 추격보다 눌림 대기 참고' && wgUpShallow.retracePct === 16.7, wgUpShallow);
    const wgUpDefault = IND.waveGuide(extUpBars, 0, extUpBars.length - 1);
    check('파동 가이드 — currentPrice 생략 시 bars[endIdx].close 사용(144 → shallow 26.7%)', wgUpDefault && wgUpDefault.price === 144 && wgUpDefault.phase === 'shallow' && wgUpDefault.retracePct === 26.7, wgUpDefault);
    // 하락: A 고점 210(idx0) → B 저점 120(idx1) → C 반등 고점 160(idx2), 38.2% = 154.38 · 61.8% = 175.62
    const wgDownRebound = IND.waveGuide(extDownBars, 0, extDownBars.length - 1, 165);
    check('파동 가이드(하락) — 반등이 되돌림 38.2~61.8% 구간 → rebound · neutral · 하락 중 반등(조정 B파 후보)', wgDownRebound && wgDownRebound.trend === 'down' && wgDownRebound.phase === 'rebound' && wgDownRebound.tone === 'neutral' && wgDownRebound.badge === '하락 중 반등(조정 B파 후보)' && wgDownRebound.message === '되돌림 38.2~61.8% 저항 구간 · 추격 매수 주의' && wgDownRebound.retracePct === 50 && /저항 154\(38\.2%\)/.test(wgDownRebound.refLabel) && /저점 120/.test(wgDownRebound.refLabel), wgDownRebound);
    const wgDownExt = IND.waveGuide(extDownBars, 0, extDownBars.length - 1, 115);
    check('파동 가이드(하락) — 저점(B) 하향 이탈 → down_ext · warn · 하락 연장(C파 주의)', wgDownExt && wgDownExt.trend === 'down' && wgDownExt.phase === 'down_ext' && wgDownExt.tone === 'warn' && wgDownExt.badge === '하락 연장(C파 주의)' && wgDownExt.message === '저점 이탈 흐름 · 바닥 다짐 확인 후 접근 참고' && wgDownExt.retracePct < 0, wgDownExt);
    const wgDownWait = IND.waveGuide(extDownBars, 0, extDownBars.length - 1, 130);
    const wgDownWaitHi = IND.waveGuide(extDownBars, 0, extDownBars.length - 1, 200);
    check('파동 가이드(하락) — 그 외(저점 근처·되돌림 저항 상단) → down_wait · neutral · 하락 조정 관찰', wgDownWait && wgDownWait.phase === 'down_wait' && wgDownWait.tone === 'neutral' && wgDownWait.badge === '하락 조정 관찰' && wgDownWait.message === '되돌림 저항·저점 지지 확인 전 관망 참고' && wgDownWait.retracePct === 11.1 && wgDownWaitHi && wgDownWaitHi.phase === 'down_wait' && wgDownWaitHi.retracePct === 88.9, { wgDownWait, wgDownWaitHi });
    const wgNoExt = IND.waveGuide([{ open: 100, high: 101, low: 99, close: 100 }, { open: 100, high: 120, low: 100, close: 120 }], 0, 1, 125);
    check('파동 가이드 — 확장(A→B→C)이 없는 구간은 되돌림만으로 판정(고점 돌파 → wave3 · ext1618 null)', wgNoExt && wgNoExt.phase === 'wave3' && wgNoExt.ext1618 === null && /확장 목표 없음/.test(wgNoExt.refLabel), wgNoExt);
    check('파동 가이드 — 빈 배열·역전 인덱스·범위 밖 인덱스·평탄 구간·현재가 없음/비숫자 → null', IND.waveGuide([], 0, 0, 100) === null && IND.waveGuide(extUpBars, 3, 1, 100) === null && IND.waveGuide(extUpBars, 10, 20, 100) === null && IND.waveGuide([{ high: 100, low: 100, open: 100, close: 100 }], 0, 0) === null && IND.waveGuide(extUpBars, 0, 3, 'abc') === null && IND.waveGuide([{ high: 120, low: 100, open: 110, close: null }], 0, 0) === null);
    const wgTones = [wgUp2, wgUp3, wgUp5, wgUpCaution, wgUpShallow, wgDownRebound, wgDownExt, wgDownWait];
    check('파동 가이드 — 반환 필드(trend·phase·tone·badge·message·refLabel·retracePct) · tone은 good/info/warn/neutral만 · 모든 문구에 참고/주의/관심 표현(투자 권유 아님)', wgTones.every(g => g && ['up', 'down'].includes(g.trend) && typeof g.phase === 'string' && ['good', 'info', 'warn', 'neutral'].includes(g.tone) && typeof g.badge === 'string' && typeof g.message === 'string' && typeof g.refLabel === 'string' && typeof g.retracePct === 'number' && /참고|주의|관심|확인/.test(g.message)), wgTones.map(g => g && g.phase));

    // 피보나치 파동 매수(빨간 ▲)·매도(파란 ▼) 참고 화살표 (waveSignals)
    check('파동 화살표 — 모듈 export', typeof IND.waveSignals === 'function');
    const ws2 = IND.waveSignals(extUpBars, 0, extUpBars.length - 1);
    check('파동 화살표(상승) — 2파 매수: 고점 B(160) 이후 저가 130이 38.2~61.8% 되돌림 구간 진입 · kind:buy · 빨간 ▲(봉 저가) · tag/label 2파 · 반환 필드 완비',
      ws2.length === 1 && ws2[0].idx === 2 && ws2[0].kind === 'buy' && ws2[0].tag === '2파' && ws2[0].label === '2파' && ws2[0].price === 130 && ws2[0].time === null && /38\.2~61\.8%/.test(ws2[0].reason) && /참고/.test(ws2[0].reason) && Object.keys(ws2[0]).sort().join(',') === 'idx,kind,label,price,reason,tag,time', ws2);

    const wsUpBars = [
      { date: '2026-12-01', open: 102, high: 104, low: 100, close: 103 },   // A 저점 100
      { date: '2026-12-02', open: 103, high: 162, low: 102, close: 160 },   // B 고점 162
      { date: '2026-12-03', open: 160, high: 161, low: 140, close: 142 },   // 2파 (되돌림 35.5%)
      { date: '2026-12-04', open: 142, high: 150, low: 138, close: 148 },
      { date: '2026-12-05', open: 148, high: 155, low: 145, close: 150 },
      { date: '2026-12-06', open: 150, high: 156, low: 148, close: 152 },
      { date: '2026-12-07', open: 152, high: 170, low: 147, close: 166 },   // 종가 166 > 162 → 3파 돌파
    ];
    const wsUp = IND.waveSignals(wsUpBars, 0, wsUpBars.length - 1);
    check('파동 화살표(상승) — 2파 매수(idx2) + 3파 매수(idx6, 종가 166 > 직전 고점 162) · 둘 다 kind:buy · 봉 저가 · 같은 kind 간격 4봉 이상',
      wsUp.length === 2 && wsUp[0].idx === 2 && wsUp[0].tag === '2파' && wsUp[0].kind === 'buy' && wsUp[0].price === 140 && wsUp[0].time === '2026-12-03' && wsUp[1].idx === 6 && wsUp[1].tag === '3파' && wsUp[1].kind === 'buy' && wsUp[1].price === 147 && wsUp[1].time === '2026-12-07' && /상향 돌파/.test(wsUp[1].reason) && wsUp[1].idx - wsUp[0].idx >= 4, wsUp);

    const ws5Bars = wsUpBars.map(b => Object.assign({}, b));
    ws5Bars[6] = { date: '2026-12-07', open: 152, high: 245, low: 150, close: 242 };   // 확장 161.8% = 138 + 62×1.618 = 238.316 도달
    const ws5 = IND.waveSignals(ws5Bars, 0, ws5Bars.length - 1);
    const ws5Sells = ws5.filter(s => s.kind === 'sell');
    check('파동 화살표(상승) — 5파 매도: 확장 161.8% 이상 도달 첫 봉(idx6) · kind:sell · 파란 ▼(봉 고가 245) · tag 5파 · label 매도 · 사유에 161.8%',
      ws5Sells.length === 1 && ws5Sells[0].idx === 6 && ws5Sells[0].tag === '5파' && ws5Sells[0].label === '매도' && ws5Sells[0].price === 245 && /161\.8%/.test(ws5Sells[0].reason) && /참고/.test(ws5Sells[0].reason), ws5);
    check('파동 화살표(상승) — 161.8% 도달 봉이 마지막 봉이면 매도 화살표 1개만(현재 wave5 중복 방지) · 돌파 봉이면 3파 매수도 같은 봉에',
      ws5.filter(s => s.idx === 6 && s.kind === 'sell').length === 1 && ws5.some(s => s.idx === 6 && s.tag === '3파' && s.kind === 'buy'), ws5);

    const wsDown = IND.waveSignals(extDownBars, 0, extDownBars.length - 1);
    check('파동 화살표(하락) — 반등 저항: 저점 B(120) 이후 고가 160이 38.2~61.8% 반등 밴드(150~180) 도달 · kind:resist(익절 sell 아님) · tag 반등 · label 반등 저항 · 봉 고가 · 추격 주의',
      wsDown.length === 1 && wsDown[0].idx === 2 && wsDown[0].kind === 'resist' && wsDown[0].tag === '반등' && wsDown[0].label === '반등 저항' && wsDown[0].price === 160 && /38\.2~61\.8%/.test(wsDown[0].reason) && /주의/.test(wsDown[0].reason) && wsDown.filter(s => s.kind === 'sell').length === 0, wsDown);
    check('파동 화살표(하락 반등 분리) — 하락 추세에서는 kind:sell(파란 ▼ 익절) 마커가 하나도 나오지 않고 반등 저항(resist)만 나온다',
      IND.waveSignals(extDownBars, 0, extDownBars.length - 1).every(s => s.kind !== 'sell') && IND.waveSignals(extDownBars, 0, extDownBars.length - 1).some(s => s.kind === 'resist'), wsDown);
    const wsBreakBars = extDownBars.concat([{ open: 130, high: 134, low: 110, close: 112 }]);   // 반등 뒤 저점 120 하향 이탈
    const wsBreak = IND.waveSignals(wsBreakBars, 0, wsBreakBars.length - 1);
    check('파동 화살표(하락) — 저점 이탈이 진행돼도 반등 저항은 대표 1개만(과밀 없음, 이탈 봉에 추가 마커 없음)',
      wsBreak.filter(s => s.kind === 'resist').length === 1 && wsBreak.filter(s => s.kind === 'resist')[0].idx === 2 && wsBreak.length <= 2, wsBreak);

    // 2파 무효화 — 2파 진입 뒤 종가가 78.6% 되돌림(B 160, wave 60 → 112.84)을 이탈하면 빨간 2파 매수 대신 kind:'invalid'
    const ws2InvalidBars = extUpBars.concat([{ date: '2026-12-04', open: 132, high: 133, low: 106, close: 108 }]);   // 종가 108 < 112.84
    const ws2Invalid = IND.waveSignals(ws2InvalidBars, 0, ws2InvalidBars.length - 1);
    check('파동 화살표(상승) — 2파 진입 뒤 종가가 78.6%(112.84) 이탈 → 빨간 2파 매수 없이 kind:invalid · tag 이탈 · label 지지 이탈 · 봉 저가(130) · 사유에 78.6%',
      ws2Invalid.length === 1 && ws2Invalid[0].idx === 2 && ws2Invalid[0].kind === 'invalid' && ws2Invalid[0].tag === '이탈' && ws2Invalid[0].label === '지지 이탈' && ws2Invalid[0].price === 130 && ws2Invalid.every(s => s.kind !== 'buy') && /78\.6%/.test(ws2Invalid[0].reason), ws2Invalid);
    const ws2AbreakBars = extUpBars.concat([{ date: '2026-12-04', open: 112, high: 113, low: 100, close: 101 }]);   // 저점 100 유지, 종가 101 < 112.84
    const ws2Abreak = IND.waveSignals(ws2AbreakBars, 0, ws2AbreakBars.length - 1);
    check('파동 화살표(상승) — 2파 뒤 A 저점(100) 근처까지 종가 이탈도 kind:invalid (매수 아님)',
      ws2Abreak.length === 1 && ws2Abreak[0].idx === 2 && ws2Abreak[0].kind === 'invalid' && ws2Abreak[0].tag === '이탈' && ws2Abreak.every(s => s.kind !== 'buy'), ws2Abreak);
    const ws2HoldBars = extUpBars.concat([
      { date: '2026-12-04', open: 132, high: 150, low: 118, close: 145 },   // 78.6%(112.84) 위에서 지지
      { date: '2026-12-05', open: 145, high: 158, low: 143, close: 154 },
      { date: '2026-12-06', open: 154, high: 157, low: 150, close: 152 },
      { date: '2026-12-07', open: 152, high: 168, low: 151, close: 165 }    // 종가 165 > B 160 → 3파 돌파(2파와 5봉 간격)
    ]);
    const ws2Hold = IND.waveSignals(ws2HoldBars, 0, ws2HoldBars.length - 1);
    check('파동 화살표(상승) — 2파가 지지를 지켜 3파 돌파가 나오면 기존 빨간 2파 매수(buy) 유지 + 3파 매수',
      ws2Hold.length === 2 && ws2Hold[0].idx === 2 && ws2Hold[0].kind === 'buy' && ws2Hold[0].tag === '2파' && ws2Hold[1].idx === 7 && ws2Hold[1].kind === 'buy' && ws2Hold[1].tag === '3파', ws2Hold);

    // 하락 확장 음수 목표가 — C 300,000 − wave 163,000×r → 200%(-26,000) · 261.8%(-126,734) 은 invalid 표시
    const extNegBars = [
      { open: 330000, high: 340000, low: 320000, close: 325000 },   // A: 고점 340,000
      { open: 200000, high: 205000, low: 177000, close: 180000 },   // B: 저점 177,000
      { open: 180000, high: 300000, low: 179000, close: 290000 },   // C: 반등 고점 300,000
      { open: 290000, high: 292000, low: 260000, close: 265000 },
    ];
    const extNeg = IND.fibonacciExtension(extNegBars, 0, extNegBars.length - 1);
    check('피보나치 확장(하락 음수 목표가) — 0 이하 레벨은 invalid:true(200% -26,000 · 261.8% -126,734), 양수 레벨(100% 137,000 · 161.8% 36,266)은 유효', (() => {
      if (!extNeg || extNeg.trend !== 'down') return false;
      const byRatio = r => extNeg.levels.find(l => Math.abs(l.ratio - r) < 1e-9);
      const l100 = byRatio(1), l1618 = byRatio(1.618), l200 = byRatio(2), l2618 = byRatio(2.618);
      return near(l100.price, 137000, 0.01) && !l100.invalid && near(l1618.price, 36266, 0.01) && !l1618.invalid && near(l200.price, -26000, 0.01) && l200.invalid === true && near(l2618.price, -126734, 0.01) && l2618.invalid === true && extNeg.levels.filter(l => !(l.price > 0)).every(l => l.invalid === true) && extNeg.levels.filter(l => l.price > 0).every(l => !l.invalid);
    })(), extNeg && extNeg.levels);

    check('파동 화살표 — 빈 배열·평탄(고가=저가)·역전/범위 밖 인덱스·한 봉 구간은 []', Array.isArray(IND.waveSignals([], 0, 0)) && IND.waveSignals([], 0, 0).length === 0 && IND.waveSignals([{ high: 100, low: 100, open: 100, close: 100 }, { high: 100, low: 100, open: 100, close: 100 }], 0, 1).length === 0 && IND.waveSignals(extUpBars, 3, 1).length === 0 && IND.waveSignals(extUpBars, 10, 20).length === 0 && IND.waveSignals([{ open: 100, close: 110, high: 120, low: 90 }], 0, 0).length === 0);

    const wsThrottle = IND.waveSignals([
      { date: 'd0', open: 102, high: 104, low: 100, close: 103 },
      { date: 'd1', open: 103, high: 162, low: 102, close: 160 },
      { date: 'd2', open: 160, high: 161, low: 140, close: 142 },   // 2파
      { date: 'd3', open: 142, high: 155, low: 145, close: 150 },
      { date: 'd4', open: 152, high: 170, low: 150, close: 166 },   // 3파 돌파 — 2파와 2봉 간격
    ], 0, 4);
    check('파동 화살표 — 같은 kind 최소 간격 4봉 스로틀: 2파와 2봉 뒤 3파 돌파가 겹치면 우선순위 높은 3파만 남김 · 과밀 방지 최대 5개',
      wsThrottle.length === 1 && wsThrottle[0].idx === 4 && wsThrottle[0].tag === '3파', wsThrottle);
    check('파동 화살표 — 실제 120봉(전체·구간)에서 인덱스 범위·최대 5개·같은 kind 간격 4봉 이상·시고저 범위 가격',
      [ [0, CHART_ROWS.length - 1], [0, 60], [40, 119] ].every(([a, b]) => {
        const sig = IND.waveSignals(CHART_ROWS, a, b);
        if (sig.length > 5) return false;
        for (let i = 0; i < sig.length; i++) {
          const s = sig[i], bar = CHART_ROWS[s.idx];
          if (s.idx < a || s.idx > b || !['buy', 'sell', 'resist', 'invalid'].includes(s.kind) || !bar || s.time !== bar.date) return false;
          if ((s.kind === 'buy' || s.kind === 'invalid') && s.price !== bar.low) return false;
          if ((s.kind === 'sell' || s.kind === 'resist') && s.price !== bar.high) return false;
          for (let j = i + 1; j < sig.length; j++) {
            if (sig[j].kind === s.kind && Math.abs(sig[j].idx - s.idx) < 4) return false;
          }
        }
        return true;
      }), [[0, 119], [0, 60], [40, 119]].map(([a, b]) => IND.waveSignals(CHART_ROWS, a, b).length));

    /* ── CCI(20) ── */
    const cci3 = IND.cci([{ high: 10, low: 8, close: 9 }, { high: 11, low: 9, close: 10 }, { high: 12, low: 10, close: 11 }], 3);
    check('CCI — Typical Price·SMA·Mean Deviation 공식 (3봉 예시 = 100)', cci3.length === 3 && cci3[0] === null && cci3[1] === null && near(cci3[2], 100, 1e-9), cci3);
    const cciFlat = IND.cci(Array.from({ length: 25 }, () => ({ high: 100, low: 100, close: 100 })), 20);
    check('CCI — 평탄 구간(Mean Deviation 0)은 0 · 19봉 이전 null', cciFlat.slice(0, 19).every(v => v === null) && cciFlat[19] === 0 && cciFlat[24] === 0, cciFlat.slice(18, 21));
    const cciAll = IND.cci(CHART_ROWS);
    check('CCI — 120봉 기본 period 20: 0~18 null, 이후 유한값 · 기본값=20', cciAll.length === 120 && cciAll.slice(0, 19).every(v => v === null) && cciAll.slice(19).every(v => typeof v === 'number' && isFinite(v)) && JSON.stringify(IND.cci(CHART_ROWS, 20)) === JSON.stringify(cciAll), cciAll.slice(18, 22));
    check('CCI — 빈 배열·짧은 배열·고가 결측 방어', IND.cci([]).length === 0 && IND.cci(CHART_ROWS.slice(0, 10)).every(v => v === null) && IND.cci([{ high: null, low: 1, close: 1 }], 1).every(v => v === null));

    /* ── OBV + 신호 SMA(20) ── */
    const obvSrc = [{ close: 10, volume: 100 }, { close: 11, volume: 200 }, { close: 10, volume: 300 }, { close: 10, volume: 400 }, { close: 12, volume: 500 }];
    const obv5 = IND.obv(obvSrc, 3);
    check('OBV — 상승 +거래량 · 하락 −거래량 · 동일 유지 (0에서 누적)', JSON.stringify(obv5.obv) === JSON.stringify([0, 200, -100, -100, 400]) && obv5.obv.length === 5, obv5.obv);
    check('OBV 신호선 — SMA(3) 평균(초기 null)', obv5.signal[0] === null && obv5.signal[1] === null && near(obv5.signal[2], 100 / 3) && near(obv5.signal[3], 0) && near(obv5.signal[4], 200 / 3), obv5.signal);
    const obvDef = IND.obv(CHART_ROWS);
    check('OBV — 기본 신호선 SMA(20): 0~18 null, 19부터 계산 · obv는 0부터 누적', obvDef.obv.length === 120 && obvDef.signal.length === 120 && obvDef.signal.slice(0, 19).every(v => v === null) && near(obvDef.signal[19], obvDef.obv.slice(0, 20).reduce((a, b) => a + b, 0) / 20, 1e-6) && obvDef.obv[0] === 0);
    check('OBV — 빈 배열·결측 방어', JSON.stringify(IND.obv([])) === JSON.stringify({ obv: [], signal: [] }) && IND.obv([{ close: 10 }]).obv[0] === null && IND.obv([{ close: 10, volume: 100 }, { close: null, volume: 100 }, { close: 12, volume: 50 }]).obv[2] === 0);

    /* ── RSI(14) Wilder ── */
    const rsiUp = IND.rsi(Array.from({ length: 20 }, (_, i) => 1 + i), 14);
    const rsiDown = IND.rsi(Array.from({ length: 20 }, (_, i) => 20 - i), 14);
    check('RSI — 연속 상승 100 · 연속 하락 0 · 첫 값은 index period(14), 그 전 null', rsiUp[13] === null && near(rsiUp[14], 100) && near(rsiUp[19], 100) && near(rsiDown[14], 0) && rsiDown.slice(0, 14).every(v => v === null), { up: rsiUp[14], down: rsiDown[14] });
    const rsiMix = IND.rsi([10, 11, 10], 2);
    check('RSI — Wilder 평균: +1/−1 뒤 50, 이후 +1이면 75 (avgGain 0.75 / avgLoss 0.25)', near(rsiMix[2], 50, 1e-9) && near(IND.rsi([10, 11, 10, 11], 2)[3], 75, 1e-9), rsiMix);
    check('RSI — 봉 객체 배열·종가 숫자 배열 모두 허용 · 평탄 구간 50', near(IND.rsi([{ close: 10 }, { close: 11 }, { close: 10 }], 2)[2], 50) && near(IND.rsi(new Array(20).fill(100), 14)[14], 50) && near(IND.rsi(CHART_ROWS.map(r => r.close))[14], IND.rsi(CHART_ROWS)[14]));
    const rsiAll = IND.rsi(CHART_ROWS);
    check('RSI — 120봉 기본 period 14: 0~13 null, 이후 0~100 범위 · 짧은 배열·빈 배열 방어', rsiAll.length === 120 && rsiAll.slice(0, 14).every(v => v === null) && rsiAll.slice(14).every(v => typeof v === 'number' && v >= 0 && v <= 100) && IND.rsi([]).length === 0 && IND.rsi([1, 2, 3]).every(v => v === null), rsiAll.slice(12, 17));

    /* ── Supertrend(10, 3) ── */
    const stCloses = [];
    let stP = 100;
    for (let i = 0; i < 20; i++) { stCloses.push(stP); stP += 2; }
    for (let i = 0; i < 20; i++) { stP -= 3; stCloses.push(stP); }
    for (let i = 0; i < 25; i++) { stP += 2; stCloses.push(stP); }
    const stBars = stCloses.map((c, i) => ({ date: `2026-02-${String((i % 28) + 1).padStart(2, '0')}`, open: c - 0.5, high: c + 1, low: c - 1, close: c, volume: 1000 + i }));
    const st = IND.supertrend(stBars);
    check('슈퍼트렌드 — 모듈 export · ATR 워밍업(period 10 → index 9부터) · dir 1/-1', typeof IND.supertrend === 'function' && st.line.length === stBars.length && st.dir.length === stBars.length && st.line.slice(0, 9).every(v => v === null) && st.dir.slice(0, 9).every(v => v === null) && st.dir[9] === 1 && typeof st.line[9] === 'number' && JSON.stringify(st) === JSON.stringify(IND.supertrend(stBars, 10, 3)), st.dir.slice(7, 12));
    check('슈퍼트렌드 — 상승 추세 선 ≤ 종가(지지) · 하락 추세 선 ≥ 종가(저항)', (() => { for (let i = 10; i < 20; i++) if (!(st.dir[i] === 1 && st.line[i] <= stBars[i].close + 1e-9)) return false; for (let i = 24; i <= 44; i++) if (!(st.dir[i] === -1 && st.line[i] >= stBars[i].close - 1e-9)) return false; for (let i = 46; i < stBars.length; i++) if (!(st.dir[i] === 1 && st.line[i] <= stBars[i].close + 1e-9)) return false; return true; })(), { s19: st.dir[19], s24: st.dir[24], s46: st.dir[46] });
    check('슈퍼트렌드 — 추세 전환 신호 검출: 상승→하락 sell, 하락→상승 buy · 전환 봉에서만', st.signals.length === 2 && st.signals[0].side === 'sell' && st.signals[0].idx === 23 && st.signals[1].side === 'buy' && st.signals[1].idx === 45 && st.signals.every(g => st.dir[g.idx] !== st.dir[g.idx - 1] && g.time === stBars[g.idx].date && g.price === stBars[g.idx].close), st.signals);
    check('슈퍼트렌드 — 빈 배열·짧은 배열·period/multiplier 옵션 방어', JSON.stringify(IND.supertrend([])) === JSON.stringify({ line: [], dir: [], signals: [] }) && IND.supertrend(stBars.slice(0, 5)).signals.length === 0 && IND.supertrend(stBars.slice(0, 5)).line.every(v => v === null) && IND.supertrend(stBars, 3, 1).dir.findIndex(d => d !== null) === 2 && IND.supertrend(stBars, 10, 3).signals.length === IND.supertrend(stBars).signals.length);
    const stReal = IND.supertrend(CHART_ROWS);
    check('슈퍼트렌드 — 실제 120봉: 유한한 선·dir, 전환 신호는 dir 변화 지점과 일치', stReal.signals.every(g => g.idx > 9 && g.idx < 120 && stReal.dir[g.idx] !== stReal.dir[g.idx - 1] && (g.side === 'buy' ? stReal.dir[g.idx] === 1 : stReal.dir[g.idx] === -1)) && stReal.line.slice(9).every(v => typeof v === 'number' && isFinite(v)), stReal.signals.length);

    /* ── 신규 5종 지표 단위 테스트 — Parabolic SAR · ADX/DMI · MACD · CMF · Williams %R ── */
    const psUpBars = Array.from({ length: 20 }, (_, i) => ({ date: `2026-03-${String(i + 1).padStart(2, '0')}`, high: 101 + i, low: 99 + i, close: 100 + i, volume: 1000 + i }));
    const ps = IND.parabolicSar(psUpBars);
    check('PSAR — 모듈 export · 반환 { sar, dir } 길이 · 상승 추세 dir=1 · 점이 봉 아래(≤ 직전 봉 저가)', typeof IND.parabolicSar === 'function' && ps.sar.length === 20 && ps.dir.length === 20 && ps.dir.every(d => d === 1) && ps.sar[0] === 99 && ps.sar.slice(1).every((v, i) => typeof v === 'number' && isFinite(v) && v <= psUpBars[i].low + 1e-9), ps.sar.slice(0, 5));
    const psDrop = psUpBars.concat([{ high: 90, low: 70, close: 75, volume: 1 }, { high: 72, low: 60, close: 62, volume: 1 }, { high: 65, low: 55, close: 56, volume: 1 }]);
    const psd = IND.parabolicSar(psDrop);
    check('PSAR — 반전: 급락 봉에서 dir=-1 전환 · 전환 SAR = 직전 EP(고점) · 이후 하락 추세 점이 봉 위(≥ 직전 봉 고가)', psd.dir[20] === -1 && near(psd.sar[20], psUpBars[19].high, 1e-9) && psd.sar[21] >= psDrop[20].high - 1e-9 && psd.dir[21] === -1, { d20: psd.dir[20], s20: psd.sar[20], s21: psd.sar[21] });
    check('PSAR — 기본값(0.02, 0.2) = 명시 인자 · step/maxStep 변경 시 다른 궤적 · maxStep 상한', JSON.stringify(IND.parabolicSar(psDrop, 0.02, 0.2)) === JSON.stringify(psd) && JSON.stringify(IND.parabolicSar(psDrop, 0.1, 0.2)) !== JSON.stringify(psd) && (() => { const fast = IND.parabolicSar(psDrop, 0.2, 0.2); return fast.sar.slice(0, 20).every(v => typeof v === 'number' && isFinite(v)); })());
    check('PSAR — 빈 배열·1봉·결측 고가/저가(그 지점 null · 리셋) · 잘못된 step 방어', JSON.stringify(IND.parabolicSar([])) === JSON.stringify({ sar: [], dir: [] }) && JSON.stringify(IND.parabolicSar([psUpBars[0]])) === JSON.stringify({ sar: [null], dir: [null] }) && (() => { const g = psUpBars.slice(0, 8).concat([{ high: null, low: 50, close: 50 }, { high: 60, low: null, close: 60 }], psUpBars.slice(8)); const r = IND.parabolicSar(g); return r.sar[8] === null && r.dir[8] === null && r.sar[9] === null && r.dir[9] === null && r.dir[10] === 1 && typeof r.sar[10] === 'number' && r.dir[11] === 1; })() && JSON.stringify(IND.parabolicSar(psUpBars, -1, 0)) === JSON.stringify(ps), {});
    check('PSAR — 실제 120봉: 유효값 비율·유한값·dir 1/-1만', (() => { const r = IND.parabolicSar(CHART_ROWS); const valid = r.sar.filter(v => v !== null); return valid.length >= 115 && valid.every(v => isFinite(v)) && r.dir.every(d => d === null || d === 1 || d === -1) && r.sar.length === 120; })());

    const adxUpBars = Array.from({ length: 60 }, (_, i) => ({ high: 101 + 2 * i, low: 99 + 2 * i, close: 100 + 2 * i, volume: 1000 }));
    const adxUp = IND.adx(adxUpBars, 14);
    check('ADX — 모듈 export · 워밍업: ADX 첫 값 index 2·period-1(27), DI 첫 값 index period(14) · 길이 60', typeof IND.adx === 'function' && adxUp.adx.length === 60 && adxUp.plusDI.length === 60 && adxUp.minusDI.length === 60 && adxUp.adx.slice(0, 27).every(v => v === null) && typeof adxUp.adx[27] === 'number' && adxUp.plusDI.slice(0, 14).every(v => v === null) && typeof adxUp.plusDI[14] === 'number' && adxUp.adx.slice(27).every(v => typeof v === 'number' && isFinite(v)), adxUp.adx.slice(25, 30));
    check('ADX — 단조 상승 추세: +DI > -DI · ADX 100에 가까움 · 0~100 범위', adxUp.plusDI[30] > adxUp.minusDI[30] && adxUp.plusDI[30] > 60 && adxUp.minusDI[30] <= 1e-9 && adxUp.adx[30] > 90 && [adxUp.adx, adxUp.plusDI, adxUp.minusDI].every(a => a.filter(v => v !== null).every(v => v >= 0 && v <= 100)), { adx: adxUp.adx[30], p: adxUp.plusDI[30], m: adxUp.minusDI[30] });
    const adxDownBars = Array.from({ length: 60 }, (_, i) => ({ high: 301 - 2 * i, low: 299 - 2 * i, close: 300 - 2 * i, volume: 1000 }));
    const adxDown = IND.adx(adxDownBars, 14);
    check('ADX — 단조 하락 추세: -DI > +DI · 평탄 구간은 DI 0 · ADX 0', adxDown.minusDI[30] > adxDown.plusDI[30] && adxDown.plusDI[30] <= 1e-9 && (() => { const flat = IND.adx(Array.from({ length: 60 }, () => ({ high: 100, low: 100, close: 100 })), 14); return flat.plusDI[30] === 0 && flat.minusDI[30] === 0 && flat.adx[30] === 0; })());
    check('ADX — 기본 period=14 · period 인자(2p-1 워밍업) · 짧은 배열·빈 배열·결측 방어', JSON.stringify(IND.adx(adxUpBars, 14)) === JSON.stringify(adxUp) && (() => { const p5 = IND.adx(adxUpBars, 5); return p5.adx.slice(0, 9).every(v => v === null) && typeof p5.adx[9] === 'number'; })() && JSON.stringify(IND.adx([])) === JSON.stringify({ adx: [], plusDI: [], minusDI: [] }) && IND.adx(CHART_ROWS.slice(0, 20)).adx.every(v => v === null) && IND.adx([{ high: null, low: 1, close: 1 }].concat(CHART_ROWS.slice(0, 40)), 10).plusDI[0] === null, {});
    const adxReal = IND.adx(CHART_ROWS);
    check('ADX — 실제 120봉: 0~100 범위 · 워밍업 이후 유한값', adxReal.adx.length === 120 && adxReal.adx.slice(27).every(v => typeof v === 'number' && isFinite(v) && v >= 0 && v <= 100) && adxReal.plusDI.slice(14).every(v => typeof v === 'number' && v >= 0 && v <= 100), adxReal.adx.slice(26, 29));

    const emaManual = (vals, n) => { const out = new Array(vals.length).fill(null); let s = 0, c = 0, p = null; for (let i = 0; i < vals.length; i++) { if (vals[i] === null || vals[i] === undefined) { s = 0; c = 0; p = null; continue; } if (p === null) { s += vals[i]; c++; if (c === n) { p = s / n; out[i] = p; } } else { p = p + (vals[i] - p) * (2 / (n + 1)); out[i] = p; } } return out; };
    const constBars = Array.from({ length: 60 }, (_, i) => ({ close: 100, high: 101, low: 99, volume: 1000 }));
    const macdConst = IND.macd(constBars);
    check('MACD — 모듈 export · 워밍업: MACD index 25부터(26-1), Signal index 33부터(26+9-2) · 상수 구간 전부 0 · hist = macd − signal', typeof IND.macd === 'function' && macdConst.macd.slice(0, 25).every(v => v === null) && macdConst.macd[25] === 0 && macdConst.macd.slice(25).every(v => v === 0) && macdConst.signal.slice(0, 33).every(v => v === null) && macdConst.signal[33] === 0 && macdConst.hist.slice(33).every(v => v === 0) && macdConst.hist.slice(0, 33).every(v => v === null), macdConst.macd.slice(24, 27));
    const macdRise = IND.macd(Array.from({ length: 50 }, (_, i) => ({ close: 100 + i })));
    check('MACD — 단조 상승: MACD > 0 · hist = macd − signal(모든 유효 구간)', macdRise.macd[30] > 0 && macdRise.macd.slice(25).every(v => v > 0) && macdRise.hist.slice(33).every((h, i) => near(h, macdRise.macd[33 + i] - macdRise.signal[33 + i], 1e-9)), { m: macdRise.macd[30], h: macdRise.hist[40] });
    const macdBars = Array.from({ length: 12 }, (_, i) => ({ close: 100 + i * i - 20 }));
    const macdCust = IND.macd(macdBars, 3, 5, 2);
    check('MACD — 커스텀 인자(3, 5, 2) 수동 EMA 계산과 일치 · 종가 숫자 배열·봉 객체 동일 결과', (() => { const cl = macdBars.map(b => b.close); const ef = emaManual(cl, 3), es = emaManual(cl, 5); const expM = cl.map((_, i) => (ef[i] != null && es[i] != null) ? ef[i] - es[i] : null); const expS = emaManual(expM, 2); return expM.every((v, i) => v === null ? macdCust.macd[i] === null : near(v, macdCust.macd[i], 1e-9)) && expS.every((v, i) => v === null ? macdCust.signal[i] === null : near(v, macdCust.signal[i], 1e-9)) && JSON.stringify(IND.macd(macdBars.map(b => b.close), 3, 5, 2)) === JSON.stringify(macdCust); })());
    check('MACD — 빈 배열·짧은 배열(33봉 이하 Signal null) · 결측 종가 방어', JSON.stringify(IND.macd([])) === JSON.stringify({ macd: [], signal: [], hist: [] }) && IND.macd(constBars.slice(0, 20)).macd.every(v => v === null) && IND.macd(constBars.slice(0, 33)).signal.every(v => v === null) && IND.macd(constBars.slice(0, 34)).signal[33] === 0 && (() => { const withGap = constBars.slice(); withGap[10] = { close: null }; return IND.macd(withGap).macd[25] === null; })());
    const macdReal = IND.macd(CHART_ROWS);
    check('MACD — 실제 120봉: 25 이후 MACD · 33 이후 Signal·Hist 유한값', macdReal.macd.length === 120 && macdReal.macd.slice(25).every(v => typeof v === 'number' && isFinite(v)) && macdReal.signal.slice(33).every(v => typeof v === 'number' && isFinite(v)) && macdReal.hist.slice(33).every(v => typeof v === 'number' && isFinite(v)), macdReal.macd.slice(24, 27));

    const cmfBuy = IND.cmf([1, 2, 3].map(i => ({ high: 100 + i * 10, low: 90 + i * 10, close: 100 + i * 10, volume: 100 })), 3);
    const cmfSell = IND.cmf([1, 2, 3].map(i => ({ high: 100 + i * 10, low: 90 + i * 10, close: 90 + i * 10, volume: 100 })), 3);
    check('CMF — 모듈 export · 고가 종가(매수 압력) +1 · 저가 종가(매도 압력) -1 · 워밍업 null(period-1까지)', typeof IND.cmf === 'function' && cmfBuy.slice(0, 2).every(v => v === null) && near(cmfBuy[2], 1, 1e-9) && near(cmfSell[2], -1, 1e-9), { buy: cmfBuy, sell: cmfSell });
    const cmfMix = IND.cmf([
      { high: 110, low: 100, close: 110, volume: 100 },   // MFM +1 · MFV 100
      { high: 110, low: 100, close: 100, volume: 300 },   // MFM -1 · MFV -300
      { high: 110, low: 100, close: 105, volume: 100 }    // MFM 0 · MFV 0
    ], 3);
    check('CMF — MFM·MFV 가중 합 / 거래량 합 = (100−300)/(100+300+100) = −0.4 · 고가=저가 0 · 거래량 합 0이면 0', near(cmfMix[2], -0.4, 1e-9) && (() => { const flat = IND.cmf(Array.from({ length: 5 }, () => ({ high: 100, low: 100, close: 100, volume: 500 })), 3); return flat[2] === 0; })() && (() => { const zv = IND.cmf(Array.from({ length: 5 }, () => ({ high: 110, low: 100, close: 110, volume: 0 })), 3); return zv[2] === 0; })());
    check('CMF — 빈 배열·짧은 배열·결측 고/저/종/거래량 방어 · 기본 period=20', JSON.stringify(IND.cmf([])) === JSON.stringify([]) && IND.cmf(CHART_ROWS.slice(0, 10)).every(v => v === null) && IND.cmf([{ high: 110, low: 100, close: 110, volume: null }], 1)[0] === null && IND.cmf([{ high: null, low: 100, close: 110, volume: 10 }], 1)[0] === null && JSON.stringify(IND.cmf(CHART_ROWS)) === JSON.stringify(IND.cmf(CHART_ROWS, 20)));
    const cmfReal = IND.cmf(CHART_ROWS);
    check('CMF — 실제 120봉: 19까지 null · 이후 −1~+1 범위 유한값', cmfReal.length === 120 && cmfReal.slice(0, 19).every(v => v === null) && cmfReal.slice(19).every(v => typeof v === 'number' && isFinite(v) && v >= -1 && v <= 1), cmfReal.slice(18, 22));

    const wrKnown = IND.williamsR([{ high: 120, low: 100, close: 105 }, { high: 115, low: 95, close: 110 }, { high: 110, low: 90, close: 105 }], 3);
    check('Williams %R — 모듈 export · (HH−C)/(HH−LL)×−100 = (120−105)/(120−90)×−100 = −50 · 워밍업 null(period-1까지)', typeof IND.williamsR === 'function' && wrKnown.slice(0, 2).every(v => v === null) && near(wrKnown[2], -50, 1e-9), wrKnown);
    const wrTop = IND.williamsR([{ high: 120, low: 100, close: 120 }], 1);
    const wrBot = IND.williamsR([{ high: 120, low: 100, close: 100 }], 1);
    check('Williams %R — 고가 종가 0(과매수 경계) · 저가 종가 −100(과매도 경계) · 평탄 구간(고가=저가) −50', wrTop[0] === 0 && wrBot[0] === -100 && IND.williamsR([{ high: 100, low: 100, close: 100 }, { high: 100, low: 100, close: 100 }], 2)[1] === -50);
    check('Williams %R — 기본 period=14 · 빈 배열·짧은 배열·결측 방어 · 실제 120봉 −100~0 범위', JSON.stringify(IND.williamsR(CHART_ROWS)) === JSON.stringify(IND.williamsR(CHART_ROWS, 14)) && JSON.stringify(IND.williamsR([])) === JSON.stringify([]) && IND.williamsR(CHART_ROWS.slice(0, 10)).every(v => v === null) && IND.williamsR([{ high: 110, low: 100, close: null }], 1)[0] === null && (() => { const r = IND.williamsR(CHART_ROWS); return r.slice(0, 13).every(v => v === null) && r.slice(13).every(v => typeof v === 'number' && isFinite(v) && v >= -100 && v <= 0); })());
  }

  /* ══════════════ 1d. 트레이딩뷰 TOP 지표 3종(Squeeze Momentum·VWAP·UT Bot) 단위 검사 ══════════════ */
  console.log('\n[1d] 차트 지표 계산 — Squeeze Momentum·VWAP·UT Bot Alerts');
  {
    // ── Squeeze Momentum ──
    check('Squeeze Momentum — 모듈 export · 시그니처', typeof IND.squeezeMomentum === 'function' && indSrc.includes('function squeezeMomentum(bars, bbLen, bbMult, kcLen, kcMult)') && indSrc.includes('squeezeMomentum: squeezeMomentum'));
    const flatBars = Array.from({ length: 60 }, (_, i) => ({ date: `2026-12-18 09:${String(i).padStart(2, '0')}`, open: 100, high: 101, low: 99, close: 100, volume: 10 }));
    const sqFlat = IND.squeezeMomentum(flatBars);
    check('Squeeze — 초기 구간 null/false, 첫 val은 index 38(2×20−2)', sqFlat.val.slice(0, 38).every(v => v === null) && sqFlat.val[38] !== null && sqFlat.color.slice(0, 38).every(c => c === null) && sqFlat.sqzOn.slice(0, 19).every(v => v === false), sqFlat.val.findIndex(v => v !== null));
    check('Squeeze — 평탄 시세(σ=0, TR=2): BB가 KC 안쪽 → sqzOn true · val≈0 · color green', near(sqFlat.val[59], 0, 1e-9) && sqFlat.sqzOn[59] === true && sqFlat.sqzOff[59] === false && sqFlat.noSqz[59] === false && sqFlat.color[59] === 'green', { v: sqFlat.val[59], on: sqFlat.sqzOn[59], c: sqFlat.color[59] });
    const linBars = Array.from({ length: 60 }, (_, i) => ({ open: 100 + i, high: 100 + i, low: 100 + i, close: 100 + i, volume: 10 }));
    const sqLin = IND.squeezeMomentum(linBars);
    check('Squeeze — 선형 상승(TR=0, KC=SMA): BB가 KC 바깥 → sqzOff true · val = close−avg(avg(HH,LL),SMA20) 회귀값 9.5', near(sqLin.val[59], 9.5, 1e-6) && sqLin.sqzOff[59] === true && sqLin.sqzOn[59] === false && sqLin.noSqz[59] === false, sqLin.val[59]);
    const sineBars = Array.from({ length: 120 }, (_, i) => { const c = 100 + 50 * Math.sin(2 * Math.PI * i / 40); return { open: c, high: c + 1, low: c - 1, close: c, volume: 100 }; });
    const sqSine = IND.squeezeMomentum(sineBars);
    const sqColors = new Set(sqSine.color.filter(Boolean));
    let sqOneFlag = true;
    for (let i = 38; i < 120; i++) { if ((sqSine.sqzOn[i] ? 1 : 0) + (sqSine.sqzOff[i] ? 1 : 0) + (sqSine.noSqz[i] ? 1 : 0) !== 1) sqOneFlag = false; }
    check('Squeeze — 4색 모두 생성(lime/green/red/maroon) · sqzOn/sqzOff/noSqz 중 정확히 하나만 true', ['lime', 'green', 'red', 'maroon'].every(c => sqColors.has(c)) && sqOneFlag, [...sqColors]);
    check('Squeeze — color 규칙(양수 상승=lime · 양수 둔화=green · 음수 하락 가속=red · 음수 둔화=maroon)', (() => {
      let ok = true;
      for (let i = 39; i < 120; i++) {
        const v = sqSine.val[i], pv = sqSine.val[i - 1], c = sqSine.color[i];
        if (v === null || pv === null) continue;
        const want = v >= 0 ? (v > pv ? 'lime' : 'green') : (v < pv ? 'red' : 'maroon');
        if (c !== want) ok = false;
      }
      return ok;
    })());
    check('Squeeze — 빈 배열·짧은 배열·결측 방어 (throw 없이 null/false)', (() => { const e = IND.squeezeMomentum([]); const s = IND.squeezeMomentum(CHART_ROWS.slice(0, 10)); const n = IND.squeezeMomentum([{ close: null, high: null, low: null }]); return Array.isArray(e.val) && e.val.length === 0 && s.val.every(v => v === null) && n.val[0] === null; })());
    const sqReal = IND.squeezeMomentum(CHART_ROWS);
    check('Squeeze — 실제 120봉: 마지막 val 유한값·color 4종 중 하나·플래그 1개', typeof sqReal.val[119] === 'number' && isFinite(sqReal.val[119]) && ['lime', 'green', 'red', 'maroon'].includes(sqReal.color[119]) && (sqReal.sqzOn[119] || sqReal.sqzOff[119] || sqReal.noSqz[119]));
    /* ── 전환 타점 플래그(turnUp1 · zeroCrossUp · fireUp) ── */
    const sqFlagCount = (sq, k) => sq[k].filter(Boolean).length;
    check('Squeeze 전환 플래그 배열 — turnUp1 · zeroCrossUp · fireUp 봉별 boolean(length 120, 워밍업 false)', ['turnUp1', 'zeroCrossUp', 'fireUp'].every(k => Array.isArray(sqSine[k]) && sqSine[k].length === 120 && sqSine[k].every(v => typeof v === 'boolean') && sqSine[k].slice(0, 39).every(v => v === false)) && ['turnUp1', 'zeroCrossUp', 'fireUp'].every(k => Array.isArray(sqLin[k]) && sqLin[k].length === 60));
    check('Squeeze turnUp1 — 직전 봉 red(하락 가속) → 현재 봉 maroon(하락 둔화) 첫 봉만 true · 연속 maroon 재발생 없음', (() => { const sq = sqSine; let ok = true; for (let i = 0; i < 120; i++) { const want = i > 0 && sq.color[i - 1] === 'red' && sq.color[i] === 'maroon'; if (sq.turnUp1[i] !== want) ok = false; if (sq.turnUp1[i] && !(sq.val[i] < 0 && sq.val[i - 1] < 0)) ok = false; if (sq.color[i] === 'maroon' && sq.color[i - 1] === 'maroon' && sq.turnUp1[i]) ok = false; } return ok && sqFlagCount(sq, 'turnUp1') === 2 && sq.turnUp1[71] === true && sq.turnUp1[111] === true && sq.color[70] === 'red' && sq.color[71] === 'maroon' && sq.color[72] === 'maroon' && sq.turnUp1[72] === false; })());
    check('Squeeze zeroCrossUp — 직전 봉 val ≤ 0 → 현재 봉 val > 0 (0선 상향 돌파) · 120봉 사인파에서 2회', (() => { const sq = sqSine; let ok = true; for (let i = 0; i < 120; i++) { const want = i > 0 && sq.val[i - 1] !== null && sq.val[i] !== null && sq.val[i - 1] <= 0 && sq.val[i] > 0; if (sq.zeroCrossUp[i] !== want) ok = false; if (sq.zeroCrossUp[i] && !(sq.val[i - 1] <= 0 && sq.val[i] > 0 && sq.color[i] === 'lime')) ok = false; } return ok && sqFlagCount(sq, 'zeroCrossUp') === 2 && sq.zeroCrossUp[40] === true && sq.zeroCrossUp[80] === true; })());
    const fireBars = Array.from({ length: 180 }, (_, i) => { const c = 100 + 5 * Math.sin(2 * Math.PI * i / 50 + 2) + 0.5 * i; return { date: 'd' + i, open: c, high: c + 0.8, low: c - 0.8, close: c, volume: 100 }; });
    const sqFire = IND.squeezeMomentum(fireBars);
    check('Squeeze fireUp — 직전 봉 sqzOn → 현재 봉 sqzOff 이면서 val > 0 또는 lime (응축 해제 상방 발산)', (() => { let ok = true; for (let i = 0; i < 180; i++) { const want = i > 0 && sqFire.sqzOn[i - 1] && sqFire.sqzOff[i] && (sqFire.val[i] > 0 || sqFire.color[i] === 'lime'); if (sqFire.fireUp[i] !== want) ok = false; if (sqFire.fireUp[i] && !(sqFire.sqzOn[i - 1] && sqFire.sqzOff[i] && sqFire.val[i] > 0)) ok = false; } return ok && sqFlagCount(sqFire, 'fireUp') === 3 && sqFire.fireUp[176] === true && sqFire.sqzOn[175] === true && sqFire.sqzOff[176] === true && sqFlagCount(sqSine, 'fireUp') === 0; })());
    check('Squeeze 전환 플래그 — 빈 배열·짧은 배열·결측 방어 (throw 없이 boolean 배열)', (() => { const e = IND.squeezeMomentum([]); const s = IND.squeezeMomentum(CHART_ROWS.slice(0, 10)); const n = IND.squeezeMomentum([{ close: null, high: null, low: null }]); return ['turnUp1', 'zeroCrossUp', 'fireUp'].every(k => Array.isArray(e[k]) && e[k].length === 0 && s[k].length === 10 && s[k].every(v => v === false) && n[k].length === 1 && n[k][0] === false); })());
    check('Squeeze 전환 플래그 — 실제 120봉: turnUp1·zeroCrossUp 중 최소 1개 이상 감지 · fireUp boolean 유지', (sqFlagCount(sqReal, 'turnUp1') + sqFlagCount(sqReal, 'zeroCrossUp')) >= 1 && typeof sqReal.fireUp[119] === 'boolean');

    // ── VWAP ──
    check('VWAP — 모듈 export · 시그니처', typeof IND.vwap === 'function' && indSrc.includes('function vwap(bars, resetByDay)'));
    const vwBars = [
      { date: '2026-12-18 09:00', high: 110, low: 100, close: 105, volume: 100 },   // TP=105
      { date: '2026-12-18 09:01', high: 120, low: 110, close: 115, volume: 200 },   // TP=115
      { date: '2026-12-18 09:02', high: 130, low: 120, close: 125, volume: 100 },   // TP=125
    ];
    const vw = IND.vwap(vwBars);
    check('VWAP — TP=(H+L+C)/3 · cum(TP×V)/cum(V) (기본 resetByDay=false)', near(vw[0], 105) && near(vw[1], (105 * 100 + 115 * 200) / 300) && near(vw[2], (105 * 100 + 115 * 200 + 125 * 100) / 400), vw);
    const vwDays = [
      { date: '2026-12-17 15:00', high: 210, low: 200, close: 205, volume: 500 },
      { date: '2026-12-18 09:00', high: 110, low: 100, close: 105, volume: 100 },
      { date: '2026-12-18 09:01', high: 120, low: 110, close: 115, volume: 300 },
    ];
    const vw2 = IND.vwap(vwDays, true);
    check('VWAP — resetByDay=true: 날짜(YYYY-MM-DD) 바뀜마다 누적 초기화(세션 VWAP)', near(vw2[0], 205) && near(vw2[1], 105) && near(vw2[2], (105 * 100 + 115 * 300) / 400), vw2);
    const vw3 = IND.vwap(vwDays, false);
    check('VWAP — resetByDay=false: 전 기간 누적(앵커드)', near(vw3[2], (205 * 500 + 105 * 100 + 115 * 300) / 900), vw3);
    check('VWAP — 거래량 0·결측·빈 배열 방어 (null, NaN 없음)', IND.vwap([]).length === 0 && IND.vwap([{ date: '2026-12-18 09:00', high: 110, low: 100, close: 105, volume: 0 }])[0] === null && IND.vwap([{ date: '2026-12-18 09:00', high: 110, low: null, close: 105, volume: 10 }])[0] === null && IND.vwap([{ date: '2026-12-18 09:00', high: 110, low: 100, close: 105, volume: 10 }]).every(v => v === null || isFinite(v)));
    const vwReal = IND.vwap(CHART_ROWS, false);
    check('VWAP — 실제 120봉: 전 구간 유한값, 고가~저가 범위 안', vwReal.every(v => typeof v === 'number' && isFinite(v) && v >= Math.min(...CHART_ROWS.map(r => r.low)) - 1 && v <= Math.max(...CHART_ROWS.map(r => r.high)) + 1));

    // ── UT Bot Alerts ──
    check('UT Bot — 모듈 export · 시그니처', typeof IND.utBot === 'function' && indSrc.includes('function utBot(bars, keyValue, atrPeriod)'));
    const utShort = IND.utBot(CHART_ROWS.slice(0, 10));
    check('UT Bot — 봉이 atrPeriod(10) 이하면 null/빈 signals', utShort.stop.every(v => v === null) && utShort.pos.every(v => v === null) && utShort.signals.length === 0);
    const utWave = []; let upP = 100;
    for (let i = 0; i < 120; i++) { upP += (i % 40 < 20 ? 1.2 : -1.5); utWave.push({ date: 'd' + i, open: upP - 0.3, high: upP + 1.0, low: upP - 1.0, close: upP, volume: 100 }); }
    const utw = IND.utBot(utWave, 1, 10);
    const utTrs = utWave.slice(0, 10).map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - utWave[i - 1].close), Math.abs(b.low - utWave[i - 1].close)));
    const utAtr9 = utTrs.reduce((a, b) => a + b, 0) / 10;
    check('UT Bot — 첫 유효 봉(index 9) 스톱 = close − keyValue×ATR(TR 단순평균 시드)', utw.stop[8] === null && utw.stop[9] !== null && near(utw.stop[9], utWave[9].close - utAtr9, 1e-6), { got: utw.stop[9], want: utWave[9].close - utAtr9 });
    check('UT Bot — 상승/하락 파동에서 buy·sell 전환 신호가 번갈아 생성 · pos 1/−1', utw.signals.length >= 4 && utw.signals.every((s, i) => i === 0 || s.side !== utw.signals[i - 1].side) && utw.signals.every(s => s.side === 'buy' || s.side === 'sell') && utw.signals.every(s => utw.pos[s.idx] === (s.side === 'buy' ? 1 : -1)) && utw.signals.every(s => s.time === 'd' + s.idx && typeof s.price === 'number'), utw.signals);
    check('UT Bot — 신호 조건: buy는 종가가 스톱을 상향 돌파(c > stop, 직전 종가 ≤ 직전 스톱), sell은 반대', utw.signals.every(s => { const i = s.idx; const prevS = utw.stop[i - 1], s2 = utw.stop[i]; return s.side === 'buy' ? (utWave[i].close > s2 && utWave[i - 1].close <= prevS) : (utWave[i].close < s2 && utWave[i - 1].close >= prevS); }));
    const utFlat = IND.utBot(Array.from({ length: 30 }, () => ({ date: 'f', high: 100, low: 100, close: 100, volume: 1 })));
    check('UT Bot — 평탄 시세(TR=0) NaN 없음 · 신호 없음', utFlat.stop.every(v => v === null || isFinite(v)) && utFlat.signals.length === 0);
    const utReal = IND.utBot(CHART_ROWS, 1, 10);
    check('UT Bot — 실제 120봉: stop/pos 유한값·스톱은 가격 스케일 안·신호 인덱스 정렬', utReal.stop.slice(9).every(v => typeof v === 'number' && isFinite(v)) && utReal.pos.slice(9).every(v => v === 0 || v === 1 || v === -1) && utReal.signals.every(s => s.idx >= 9 && s.idx < 120));
    check('VWAP·Squeeze·UT Bot — indicators.js UMD export 목록에 포함', /squeezeMomentum: squeezeMomentum, vwap: vwap, utBot: utBot \};/.test(indSrc));
  }

  /* ══════════════ 2. 서버 기동 + 업스트림 mock ══════════════ */

  console.log('\n[2] 서버 라우트·인증 규칙');
  const realFetch = globalThis.fetch;
  const server = require('./server.js');
  const base = 'http://127.0.0.1:' + process.env.PORT;

  const calls = { chartApi: 0, fchart: 0, htmlFallback: 0, index: 0, trend: 0, minute: 0 };
  const lastChartUrl = { json: '', fchart: '', minute: '' };
  const mode = { chart: 'json', fchart: 'fail', htmlFail: false, indexFail: {}, trend: 'ok', minute: 'ok' };

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('api.finance.naver.com/siseJson.naver')) {
      calls.chartApi++;
      lastChartUrl.json = u;
      if (mode.chart === 'json') return textRes(200, chartApiText());
      if (mode.chart === 'garbage') return textRes(200, "[['날짜', '시가']]\n[\"20260901\", 1]");
      return textRes(500, 'upstream error');
    }
    if (u.includes('fchart.stock.naver.com')) {
      calls.fchart++;
      lastChartUrl.fchart = u;
      if (mode.fchart === 'ok') {
        const lines = ['<?xml version="1.0" encoding="utf-8"?><protocol>'];
        CHART_ROWS.forEach(r => lines.push(`<item data="${r.date}|${r.open}|${r.high}|${r.low}|${r.close}|${r.volume}" />`));
        lines.push('</protocol>');
        return textRes(200, lines.join('\n'));
      }
      return textRes(500, 'fchart error');
    }
    if (u.includes('/chart/domestic/item/') && u.includes('/minute')) {
      calls.minute++;
      lastChartUrl.minute = u;
      if (mode.minute === 'fail') return textRes(500, 'minute error');
      if (mode.minute === 'empty') return jsonRes(200, []);
      return jsonRes(200, MINUTE_ROWS);
    }
    if (u.includes('finance.naver.com/item/sise_day.naver')) {
      calls.htmlFallback++;
      if (mode.htmlFail) return textRes(404, 'not found');
      return textRes(200, htmlFallbackPage());
    }
    if (u.includes('m.stock.naver.com/api/index/')) {
      calls.index++;
      const code = u.split('/api/index/')[1].split('/')[0];
      if (mode.indexFail[code]) return textRes(500, 'index error');
      return jsonRes(200, INDEX_PAYLOAD[code] || INDEX_PAYLOAD.KOSPI);
    }
    if (u.includes('m.stock.naver.com/api/stock/') && u.includes('/trend')) {
      calls.trend++;
      if (mode.trend === 'empty') return jsonRes(200, []);
      return jsonRes(200, TREND_ROWS);
    }
    throw new Error('unexpected upstream fetch: ' + u);
  };

  async function http(method, p, headers, opts) {
    const h = Object.assign({}, headers || {});
    if (!(opts && opts.noAuth) && !h.Authorization) h.Authorization = 'Basic ' + Buffer.from(process.env.STATS_USER + ':' + process.env.STATS_PASS).toString('base64');
    const r = await realFetch(base + p, { method, headers: h, redirect: (opts && opts.manualRedirect) ? 'manual' : 'follow' });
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
    const r = await http('GET', '/terminal.html');
    check('GET /terminal.html (소유자 인증 후) 200 · HTML 반환', r.status === 200 && /text\/html/.test(r.headers.get('content-type') || '') && r.text.includes('FairPrice Terminal'), r.status);
    check('GET /terminal.html Cache-Control no-store', /no-store/.test(r.headers.get('cache-control') || ''), r.headers.get('cache-control'));

    /* 시작 화면(/) → 터미널 직접 서빙(302 리다이렉트 아님 · 쿼리 유지) · 계산기는 /index.html 로 보존 */
    const root = await http('GET', '/');
    check('GET / → 시작 화면이 터미널(terminal.html)로 바로 열림 (인증 후 200 · 302 아님)', root.status === 200 && /text\/html/.test(root.headers.get('content-type') || '') && root.text.includes('FairPrice Terminal') && root.text.includes('id="chartIndicatorChips"') && root.text.includes('id="chartCanvas"'), root.status);
    check('GET / Cache-Control no-store', /no-store/.test(root.headers.get('cache-control') || ''), root.headers.get('cache-control'));
    const rootQ = await http('GET', '/?code=005930');
    check('GET /?code=005930 → 쿼리스트링 유지한 200 터미널 HTML', rootQ.status === 200 && rootQ.text.includes('FairPrice Terminal') && rootQ.text.includes('id="chartCanvas"'), rootQ.status);
    const idxPage = await http('GET', '/index.html');
    check('GET /index.html → 기존 적정주가 계산기 화면 그대로 200 (터미널 아님)', idxPage.status === 200 && idxPage.text.includes('id="btnFetch"') && idxPage.text.includes('id="q"') && !idxPage.text.includes('id="chartIndicatorChips"'), idxPage.status);
    /* 방문자 카운터 — / 와 /index.html 모두 집계, 터미널 직접 경로(/terminal.html)는 미집계 */
    async function todayPv(){ const s = await server.getStats(1); return s.daily[s.daily.length - 1].pv; }
    const pv0 = await todayPv();
    const uaHdr = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) FairPriceTerminalTest' };
    await http('GET', '/', uaHdr);
    const pv1 = await todayPv();
    await http('GET', '/index.html', uaHdr);
    const pv2 = await todayPv();
    await http('GET', '/terminal.html', uaHdr);
    const pv3 = await todayPv();
    check('방문자 카운터 — / 와 /index.html 모두 집계(각 +1) · /terminal.html은 미집계', pv1 === pv0 + 1 && pv2 === pv1 + 1 && pv3 === pv2, { pv0, pv1, pv2, pv3 });

    for (const p of ['/screener.html', '/momentum.html', '/backtest.html', '/us-momentum.html', '/terminal.html', '/optimal.html', '/jelly.html', '/dual-momentum.html', '/watchlist.html', '/index.html', '/', '/api/screen', '/api/flow/005930', '/api/ohlcv/005930', '/api/watchlist', '/api/intraday/signals', '/api/realtime?codes=005930', '/api/chart/005930', '/api/dual-momentum', '/api/jelly-plan']) {
      const pr = await http('GET', p, undefined, { noAuth: true });
      check('전체 사이트 잠금 — 인증 없이 ' + p + ' → 401', pr.status === 401, pr.status);
    }
    const htmlAccept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
    for (const p of ['/', '/terminal.html', '/optimal.html', '/jelly.html', '/dual-momentum.html', '/watchlist.html', '/index.html']) {
      const pr = await http('GET', p, { Accept: htmlAccept }, { noAuth: true, manualRedirect: true });
      check('브라우저 HTML 이동 — 인증 없이 ' + p + ' → 302 /login?next=...', pr.status === 302 && (pr.headers.get('location') || '') === '/login?next=' + encodeURIComponent(p), { s: pr.status, loc: pr.headers.get('location') });
    }
    for (const a of ['/terminal-shell.css', '/terminal-shell.js']) {
      const pub = await http('GET', a, undefined, { noAuth: true });
      check('로그인 화면 자산 ' + a + ' → 인증 없이 200', pub.status === 200, pub.status);
    }
    const h = await http('GET', '/api/health', undefined, { noAuth: true });
    check('health features에 terminal·chartApi(최대 1500봉)·chartMinute·minuteArchive·marketStrip·terminalFlow·optimalSignals', h.status === 200 && h.json.features.terminal === true && h.json.features.chartApi === true && h.json.features.chartDaysMax === 1500 && h.json.features.chartMinute === true && Array.isArray(h.json.features.chartMinuteTimeframes) && h.json.features.chartMinuteTimeframes.length === 8 && h.json.features.minuteArchive === true && h.json.features.marketStrip === true && h.json.features.terminalFlow === true && h.json.features.optimalTab === true && h.json.features.optimalSignals === true && /2026-12-20/.test(h.json.build), h.json && h.json.features);
    check('잠금 후 소유자 인증으로 관심종목·장중 신호 API 200', (await http('GET', '/api/watchlist')).status === 200 && (await http('GET', '/api/intraday/signals')).status === 200);

    /* 로그인 후 기본 이동 경로 = /terminal.html (safeNext fallback) + GET / 회귀 */
    const srvSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    check('safeNext 기본 fallback = /terminal.html (구 /screener.html 제거)', srvSrc.includes("const fallback = '/terminal.html';") && !srvSrc.includes("const fallback = '/screener.html';"));
    const loginPage = await http('GET', '/login');
    check('GET /login hidden next 기본값 = /terminal.html', loginPage.status === 200 && /name="next" value="\/terminal\.html"/.test(loginPage.text), loginPage.status);
    const loginPost = await realFetch(base + '/login', {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'username=owner&password=testpass',
    });
    check('POST /login(next 없음) → 302 /terminal.html', loginPost.status === 302 && loginPost.headers.get('location') === '/terminal.html', { s: loginPost.status, loc: loginPost.headers.get('location') });
    const explicitNext = await realFetch(base + '/login', {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'username=owner&password=testpass&next=' + encodeURIComponent('/screener.html'),
    });
    check('POST /login(next=/screener.html) → 그대로 302 /screener.html', explicitNext.status === 302 && explicitNext.headers.get('location') === '/screener.html', explicitNext.headers.get('location'));
  }

  /* ══════════════ 3. GET /api/chart/:code ══════════════ */

  console.log('\n[3] GET /api/chart/:code');
  server.__clearCaches();
  {
    const bad = await http('GET', '/api/chart/abc');
    check('잘못된 코드 → 400', bad.status === 400 && /6자리/.test(bad.json.error), bad.json);

    calls.chartApi = 0;
    const r = await http('GET', '/api/chart/005930?days=66');
    check('일봉 200 · chart-api 출처', r.status === 200 && r.json.source === 'chart-api' && r.json.code === '005930' && r.json.days === 66, { status: r.status, source: r.json && r.json.source, days: r.json && r.json.days });
    check('요청 기간만큼 최근 66봉 반환', Array.isArray(r.json.bars) && r.json.bars.length === 66, r.json.bars && r.json.bars.length);
    check('봉 정렬 오름차순 · 마지막 봉 = 최신 평일 2026-12-18', r.json.bars[65].date === '2026-12-18' && r.json.bars[0].date < r.json.bars[65].date, { first: r.json.bars[0], last: r.json.bars[65] });
    const b = r.json.bars[65];
    check('봉 필드 date/open/high/low/close/volume 숫자', /^\d{4}-\d{2}-\d{2}$/.test(b.date) && [b.open, b.high, b.low, b.close, b.volume].every(v => typeof v === 'number' && isFinite(v)) && b.high >= b.low, b);
    check('원본 봉 값 그대로(마지막 봉 close)', b.close === CHART_ROWS[119].close && b.open === CHART_ROWS[119].open, { got: b, want: CHART_ROWS[119] });
    check('업스트림 차트 API 1회 호출', calls.chartApi === 1, calls.chartApi);

    const r2 = await http('GET', '/api/chart/005930?days=66');
    check('같은 요청은 캐시(업스트림 재호출 없음) · cached:true', r2.status === 200 && r2.json.cached === true && calls.chartApi === 1, { calls: calls.chartApi, cached: r2.json && r2.json.cached });

    server.__clearCaches();
    calls.chartApi = 0;
    const long = await http('GET', '/api/chart/005930?days=1500');
    check('days=1500 허용 (기존 260 상한 확대)', long.status === 200 && long.json.days === 1500 && long.json.bars.length === 120, { days: long.json && long.json.days, n: long.json && long.json.bars.length });
    const st = Number((lastChartUrl.json.match(/startTime=(\d{8})/) || [])[1] || 0);
    check('days=1500 요청은 약 6년 전(startTime ≤ 20200801)부터 조회', calls.chartApi === 1 && st > 0 && st <= 20200801, { startTime: st, url: lastChartUrl.json });
    server.__clearCaches();
    const big = await http('GET', '/api/chart/005930?days=9999');
    check('days 상한 1500 클램프', big.status === 200 && big.json.days === 1500 && big.json.bars.length === 120, { days: big.json && big.json.days, n: big.json && big.json.bars.length });
    const small = await http('GET', '/api/chart/005930?days=1');
    check('days 하한 20 클램프', small.status === 200 && small.json.days === 20 && small.json.bars.length === 20, { days: small.json && small.json.days, n: small.json && small.json.bars.length });
    const def = await http('GET', '/api/chart/000660');
    check('days 생략 시 기본 120', def.status === 200 && def.json.days === 120 && def.json.bars.length === 120, { days: def.json && def.json.days });
  }
  {
    // 차트 API 실패 → 일별시세 HTML 대체 경로
    server.__clearCaches();
    mode.chart = 'garbage'; mode.htmlFail = false;
    calls.chartApi = 0; calls.htmlFallback = 0;
    const r = await http('GET', '/api/chart/005930?days=30');
    check('차트 API 부족 → HTML 대체 경로(html-fallback)', r.status === 200 && r.json.source === 'html-fallback' && r.json.bars.length === 10, { status: r.status, source: r.json && r.json.source, n: r.json && r.json.bars && r.json.bars.length });
    check('HTML 대체 경로 봉 파싱(종가·시가·고가·저가·거래량)', r.json.bars && r.json.bars.length > 0 && r.json.bars[r.json.bars.length - 1].date === '2026-12-18' && r.json.bars[r.json.bars.length - 1].close === CHART_ROWS[119].close, r.json.bars && r.json.bars[r.json.bars.length - 1]);
    check('HTML 대체 경로가 실제로 호출됨', calls.chartApi === 1 && calls.htmlFallback >= 1, calls);

    // 차트 API 실패 → fchart XML 대체 경로 (장기 1500봉)
    server.__clearCaches();
    mode.chart = 'fail'; mode.fchart = 'ok'; mode.htmlFail = true;
    calls.chartApi = 0; calls.fchart = 0; calls.htmlFallback = 0;
    const fc = await http('GET', '/api/chart/005930?days=1500');
    const fcount = Number((lastChartUrl.fchart.match(/count=(\d+)/) || [])[1] || 0);
    check('차트 API 실패 → fchart XML 대체 경로(source=fchart) · 봉 파싱', fc.status === 200 && fc.json.source === 'fchart' && fc.json.days === 1500 && fc.json.bars.length === 120 && fc.json.bars[fc.json.bars.length - 1].date === '2026-12-18' && fc.json.bars[fc.json.bars.length - 1].close === CHART_ROWS[119].close, { status: fc.status, source: fc.json && fc.json.source, n: fc.json && fc.json.bars && fc.json.bars.length });
    check('fchart 대체 경로 count ≥ 1400 · HTML 경로 미호출', calls.fchart === 1 && fcount >= 1400 && calls.htmlFallback === 0, { calls, fcount });
    mode.chart = 'json'; mode.fchart = 'fail'; mode.htmlFail = false;

    // 둘 다 실패 → 502 (가짜 봉 만들지 않음)
    server.__clearCaches();
    mode.chart = 'fail'; mode.fchart = 'fail'; mode.htmlFail = true;
    const f = await http('GET', '/api/chart/005930?days=30');
    check('차트·fchart·HTML 모두 실패 → 502 오류', f.status === 502 && f.json.error, { status: f.status, json: f.json });
    mode.chart = 'json'; mode.fchart = 'fail'; mode.htmlFail = false;
  }

  /* ══════════════ 3b. 분봉 — resampleMinuteBars 단위 검사 + GET /api/chart/:code?tf= ══════════════ */

  console.log('\n[3b] 분봉 — resampleMinuteBars · GET /api/chart/:code?tf=30m|1m');
  server.__clearCaches();
  {
    // ── resampleMinuteBars 단위 검사 (server.js 내보낸 함수) ──
    check('resampleMinuteBars·parseNaverMinuteBars·getTerminalMinuteChart 모듈 export', typeof server.resampleMinuteBars === 'function' && typeof server.parseNaverMinuteBars === 'function' && typeof server.getTerminalMinuteChart === 'function' && server.MINUTE_TF && server.MINUTE_TF['30m'] === 30 && Object.keys(server.MINUTE_TF).length === 8);
    const m1 = [
      { date: '2026-12-18 09:00', open: 100, high: 105, low: 99, close: 104, volume: 10 },
      { date: '2026-12-18 09:01', open: 104, high: 110, low: 103, close: 108, volume: 20 },
      { date: '2026-12-18 09:29', open: 108, high: 112, low: 101, close: 102, volume: 30 },
      { date: '2026-12-18 09:30', open: 102, high: 106, low: 100, close: 105, volume: 40 },
      { date: '2026-12-18 09:59', open: 105, high: 107, low: 98, close: 99, volume: 50 },
      { date: '2026-12-18 10:00', open: 99, high: 103, low: 97, close: 101, volume: 60 },
    ];
    const r30 = server.resampleMinuteBars(m1, 30);
    check('resample 30분 — 버킷 시작시각 09:00·09:30·10:00 (자정 기준 내림)', r30.map(b => b.date).join(',') === '2026-12-18 09:00,2026-12-18 09:30,2026-12-18 10:00', r30.map(b => b.date));
    check('resample 30분 — open=첫봉 시가·high=최고·low=최저·close=마지막 종가·volume=합', r30[0].open === 100 && r30[0].high === 112 && r30[0].low === 99 && r30[0].close === 102 && r30[0].volume === 60 && r30[1].open === 102 && r30[1].high === 107 && r30[1].low === 98 && r30[1].close === 99 && r30[1].volume === 90 && r30[2].close === 101 && r30[2].volume === 60, r30);
    const r60 = server.resampleMinuteBars(m1, 60);
    check('resample 60분 — 09:00 봉에 09:00~09:59 집계 · 10:00 봉 분리', r60.length === 2 && r60[0].date === '2026-12-18 09:00' && r60[0].open === 100 && r60[0].high === 112 && r60[0].low === 98 && r60[0].close === 99 && r60[0].volume === 150 && r60[1].date === '2026-12-18 10:00' && r60[1].open === 99 && r60[1].volume === 60, r60);
    check('resample — 1분(원본과 동일)·5분·15분·45분 버킷 시작시각(09:00 정렬)', server.resampleMinuteBars(m1, 1).length === 6 && server.resampleMinuteBars(m1, 5)[0].date === '2026-12-18 09:00' && server.resampleMinuteBars(m1, 5)[0].volume === 30 && server.resampleMinuteBars(m1, 15).map(b => b.date).join(',') === '2026-12-18 09:00,2026-12-18 09:15,2026-12-18 09:30,2026-12-18 09:45,2026-12-18 10:00' && server.resampleMinuteBars(m1, 45).map(b => b.date).join(',') === '2026-12-18 09:00,2026-12-18 09:45' && server.resampleMinuteBars(m1, 45)[0].volume === 100 && server.resampleMinuteBars(m1, 45)[1].volume === 110, server.resampleMinuteBars(m1, 45));
    check('resample — 정렬되지 않은 입력도 시간순 정렬 · 결측/빈 배열 방어', sameBars(server.resampleMinuteBars([m1[2], m1[0], m1[1]], 30), [server.resampleMinuteBars(m1, 30)[0]]) && server.resampleMinuteBars([], 30).length === 0 && server.resampleMinuteBars(m1, 0).length === 0 && server.resampleMinuteBars(null, 5).length === 0 && server.resampleMinuteBars([{ date: '2026-12-18 09:00', open: null, high: 1, low: 1, close: 1, volume: 1 }], 5).length === 0);
    const parsed = server.parseNaverMinuteBars([{ localDateTime: '20261218090100', currentPrice: 1208000, openPrice: 1210000, highPrice: 1214000, lowPrice: 1206000, accumulatedTradingVolume: 34350 }]);
    check('parseNaverMinuteBars — localDateTime → YYYY-MM-DD HH:mm · currentPrice=종가 · 거래량', parsed.length === 1 && parsed[0].date === '2026-12-18 09:01' && parsed[0].open === 1210000 && parsed[0].high === 1214000 && parsed[0].low === 1206000 && parsed[0].close === 1208000 && parsed[0].volume === 34350, parsed);

    // ── 라우팅·집계 통합 검사 ──
    const badTf = await http('GET', '/api/chart/005930?tf=7m');
    check('지원하지 않는 tf → 400 (1d·1m·3m·5m·10m·15m·30m·45m·60m만 허용)', badTf.status === 400 && /tf/.test(badTf.json.error), badTf.json);

    calls.minute = 0;
    const r30api = await http('GET', '/api/chart/005930?tf=30m');
    check('GET /api/chart/005930?tf=30m — 200 · timeframe 30m · isIntraday true · source naver-minute · code 005930', r30api.status === 200 && r30api.json.timeframe === '30m' && r30api.json.isIntraday === true && r30api.json.source === 'naver-minute' && r30api.json.code === '005930' && r30api.json.minutes === 30, { status: r30api.status, tf: r30api.json && r30api.json.timeframe });
    const exp30 = expectedResample(MINUTE_ROWS, 30);
    check('30분봉 봉 수 6개(2거래일 × 2h) · 버킷 시작시각 YYYY-MM-DD HH:mm', r30api.json.bars.length === 6 && r30api.json.bars.map(b => b.date).join(',') === exp30.map(b => b.date).join(','), r30api.json.bars.map(b => b.date));
    check('30분봉 OHLCV 집계 정확(시=첫봉 시가·고=최고·저=최저·종=마지막 종가·거래량 합)', sameBars(r30api.json.bars, exp30), { got: r30api.json.bars[0], want: exp30[0] });
    check('거래량은 누적이 아닌 1분봉 거래량의 합(첫 30분 = 1000+1001+…+1029)', r30api.json.bars[0].volume === Array.from({ length: 30 }, (_, i) => 1000 + i).reduce((a, b) => a + b, 0), r30api.json.bars[0].volume);
    check('업스트림 네이버 분봉 1회 호출 · m.stock.naver.com …/minute?startDateTime=…&endDateTime=…', calls.minute === 1 && /^https:\/\/m\.stock\.naver\.com\/api\/chart\/domestic\/item\/005930\/minute\?startDateTime=\d{12}&endDateTime=\d{12}$/.test(lastChartUrl.minute), lastChartUrl.minute);

    const r30c = await http('GET', '/api/chart/005930?tf=30m');
    check('같은 분봉 요청은 45초 캐시(cached:true · 업스트림 재호출 없음)', r30c.status === 200 && r30c.json.cached === true && calls.minute === 1, { cached: r30c.json && r30c.json.cached, calls: calls.minute });
    const r5 = await http('GET', '/api/chart/005930?tf=5m');
    const exp5 = expectedResample(MINUTE_ROWS, 5);
    check('tf=5m — 36봉 · 1분 원본 캐시 공유로 업스트림 재호출 없음 · 집계 일치', r5.status === 200 && r5.json.timeframe === '5m' && r5.json.bars.length === exp5.length && sameBars(r5.json.bars, exp5) && calls.minute === 1, { n: r5.json.bars && r5.json.bars.length, calls: calls.minute });
    const r1 = await http('GET', '/api/chart/005930?tf=1m');
    check('tf=1m — 네이버 1분봉 180개 그대로 · date YYYY-MM-DD HH:mm · 마지막 봉 = 마지막 1분봉', r1.status === 200 && r1.json.timeframe === '1m' && r1.json.isIntraday === true && r1.json.bars.length === 180 && r1.json.bars[0].date === '2026-12-17 09:00' && r1.json.bars[179].date === '2026-12-18 10:59' && r1.json.bars[179].close === MINUTE_ROWS[179].currentPrice && calls.minute === 1, { n: r1.json.bars && r1.json.bars.length });
    const tfStatus = {};
    for (const tf of ['3m', '10m', '15m', '45m', '60m']) {
      const rr = await http('GET', '/api/chart/005930?tf=' + tf);
      const exp = expectedResample(MINUTE_ROWS, server.MINUTE_TF[tf]);
      tfStatus[tf] = rr.status === 200 && rr.json.timeframe === tf && rr.json.isIntraday === true && sameBars(rr.json.bars, exp);
    }
    check('tf=3m·10m·15m·45m·60m 모두 200 · 기대 버킷과 일치', Object.values(tfStatus).every(Boolean), tfStatus);
    check('분봉 조회는 tf별 캐시와 1분 원본 캐시 모두 재호출 없음', calls.minute === 1, calls.minute);

    // 일봉(tf=1d 생략/명시)은 기존 로직 그대로
    server.__clearCaches();
    calls.chartApi = 0;
    const dDefault = await http('GET', '/api/chart/005930?days=66');
    check('tf 생략 시 기존 일봉 로직 그대로(chart-api · isIntraday 없음)', dDefault.status === 200 && dDefault.json.source === 'chart-api' && dDefault.json.days === 66 && dDefault.json.bars.length === 66 && dDefault.json.isIntraday === undefined && dDefault.json.timeframe === undefined, { source: dDefault.json && dDefault.json.source });
    server.__clearCaches();
    calls.chartApi = 0;
    const dExplicit = await http('GET', '/api/chart/005930?days=66&tf=1d');
    check('tf=1d 명시 시에도 기존 일봉 로직(chart-api · 66봉)', dExplicit.status === 200 && dExplicit.json.source === 'chart-api' && dExplicit.json.bars.length === 66 && calls.chartApi === 1, { source: dExplicit.json && dExplicit.json.source });

    // 실패·빈 응답 → 502 (가짜 봉 만들지 않음)
    server.__clearCaches();
    mode.minute = 'fail';
    const mFail = await http('GET', '/api/chart/005930?tf=30m');
    check('분봉 업스트림 실패(m·api 모두) → 502 오류', mFail.status === 502 && !!mFail.json.error, { status: mFail.status, err: mFail.json && mFail.json.error });
    server.__clearCaches();
    mode.minute = 'empty';
    const mEmpty = await http('GET', '/api/chart/005930?tf=30m');
    check('분봉 업스트림 빈 배열 → 502 오류', mEmpty.status === 502 && !!mEmpty.json.error, { status: mEmpty.status });
    mode.minute = 'ok';
    server.__clearCaches();
  }

  /* ══════════════ 3c. 분봉 누적 아카이브 minute-archive.js + /api/chart 아카이브 병합 ══════════════ */

  console.log('\n[3c] minute-archive.js — 병합/중복제거 단위 검사 · /api/chart?tf= 아카이브 메타데이터');
  {
    const MA = require('./minute-archive.js');
    const mA = [
      { date: '2026-12-18 09:01', open: 10, high: 12, low: 9, close: 11, volume: 100 },
      { date: '2026-12-18 09:00', open: 10, high: 11, low: 9, close: 10, volume: 50 },
    ];
    const mB = [
      { date: '2026-12-18 09:01', open: 10, high: 13, low: 9, close: 12, volume: 120 }, // 같은 시각 갱신 → 뒤 목록 우선
      { date: '2026-12-18 09:02', open: 12, high: 14, low: 11, close: 13, volume: 70 },
      { date: 'bad-date', open: 1, high: 1, low: 1, close: 1, volume: 1 },                // 잘못된 봉 무시
      { date: '2026-12-18 09:03', open: null, high: 1, low: 1, close: 1, volume: 1 },     // 결측 OHLC 무시
    ];
    const merged = MA.mergeMinuteBars(mA, mB);
    check('mergeMinuteBars — timestamp 오름차순 정렬 · 중복 제거(뒤 목록 우선) · 거래량 갱신', merged.length === 3 && merged.map(b => b.date).join(',') === '2026-12-18 09:00,2026-12-18 09:01,2026-12-18 09:02' && merged[1].close === 12 && merged[1].volume === 120 && merged[2].close === 13, merged);
    check('mergeMinuteBars — 잘못된 봉·빈/null 입력 방어', MA.mergeMinuteBars(null, undefined).length === 0 && MA.mergeMinuteBars([], []).length === 0 && MA.mergeMinuteBars([{ date: 'x' }], null).length === 0);
    const parsedNaver = MA.parseNaverMinuteJson([{ localDateTime: '20261218090100', currentPrice: 1208000, openPrice: 1210000, highPrice: 1214000, lowPrice: 1206000, accumulatedTradingVolume: 34350 }]);
    check('parseNaverMinuteJson — Naver 분봉을 {date, OHLCV}로 정규화', parsedNaver.length === 1 && parsedNaver[0].date === '2026-12-18 09:01' && parsedNaver[0].close === 1208000 && parsedNaver[0].volume === 34350, parsedNaver);
    const defCodes = MA.defaultCodes();
    check('defaultCodes — watchlist 전 종목 + 시총 상위 핵심 종목, 최대 30개 이내', defCodes.length <= 30 && defCodes.includes('005930') && defCodes.includes('000660') && defCodes.includes('373220') && defCodes.includes('207940') && new Set(defCodes).size === defCodes.length, { n: defCodes.length, sample: defCodes.slice(0, 5) });
    const args = MA.parseArgs(['--codes', '005930,000660', '--quiet', '--max', '12']);
    check('parseArgs — --codes 005930,000660 · --quiet · --max', Array.isArray(args.codes) && args.codes.join(',') === '005930,000660' && args.quiet === true && args.max === 12, args);

    // CLI 실행(runArchive)을 mock fetch로 2회 — 1회차 저장 → 2회차 겹치는 시각 갱신·병합
    const unitDir = path.join(tmpDir, 'archive-unit');
    const rowsOf = (list) => list.map(x => ({ localDateTime: x[0], currentPrice: x[1], openPrice: x[1] - 1, highPrice: x[1] + 1, lowPrice: x[1] - 2, accumulatedTradingVolume: x[2] }));
    const run1Rows = rowsOf([['20261218090000', 100, 10], ['20261218090100', 101, 20]]);
    const run2Rows = rowsOf([['20261218090100', 102, 25], ['20261218090200', 103, 30]]);
    let mockRows = run1Rows;
    const mockFetch = async () => textRes(200, JSON.stringify(mockRows));
    const r1 = await MA.runArchive({ codes: ['005930'], dir: unitDir, fetchImpl: mockFetch, remote: false, now: new Date('2026-12-18T07:00:00Z'), log: () => {} });
    const a1 = MA.readArchive('005930', unitDir);
    check('runArchive 1회차 — data/minute-archive/{code}.json 생성 · 2봉 누적', r1.failed === 0 && r1.results[0].archived === 2 && a1.bars.length === 2 && a1.bars[0].date === '2026-12-18 09:00' && a1.bars[1].date === '2026-12-18 09:01', r1);
    mockRows = run2Rows;
    const r2 = await MA.runArchive({ codes: ['005930'], dir: unitDir, fetchImpl: mockFetch, remote: false, now: new Date('2026-12-18T07:05:00Z'), log: () => {} });
    const a2 = MA.readArchive('005930', unitDir);
    check('runArchive 2회차 — 겹치는 09:01 봉 갱신·새 09:02 봉 추가 → 3봉 누적', r2.failed === 0 && r2.results[0].added === 1 && r2.results[0].archived === 3 && a2.bars.length === 3 && a2.bars[1].close === 102 && a2.bars[1].volume === 25 && a2.bars[2].date === '2026-12-18 09:02', a2);
    const savedRaw = JSON.parse(fs.readFileSync(MA.archiveFile('005930', unitDir), 'utf8'));
    check('아카이브 파일 형식 — code·updatedAt·count·archiveFrom·archiveTo·bars', savedRaw.code === '005930' && savedRaw.count === 3 && savedRaw.archiveFrom === '2026-12-18 09:00' && savedRaw.archiveTo === '2026-12-18 09:02' && Array.isArray(savedRaw.bars) && savedRaw.bars.length === 3, savedRaw);

    // 서버 /api/chart/:code?tf= 아카이브 병합 — 누적 파일 + 네이버 최신 분봉
    const archBars = [
      { date: '2026-12-16 09:00', open: 200, high: 202, low: 199, close: 201, volume: 10 },
      { date: '2026-12-16 09:01', open: 201, high: 203, low: 200, close: 202, volume: 20 },
      { date: '2026-12-18 09:00', open: 1, high: 1, low: 1, close: 1, volume: 1 }, // 최신 응답과 겹치는 낡은 값 → 최신 응답이 이겨야 함
    ];
    MA.writeArchive('005930', archBars);
    server.__clearCaches();
    calls.minute = 0;
    const arch1m = await http('GET', '/api/chart/005930?tf=1m');
    const dates1m = arch1m.json && Array.isArray(arch1m.json.bars) ? arch1m.json.bars.map(b => b.date) : [];
    check('GET /api/chart/005930?tf=1m — 아카이브 3봉 + 최신 180봉 병합(182봉) · archivedBars 3 · archiveFrom', arch1m.status === 200 && arch1m.json.archivedBars === 3 && arch1m.json.archiveFrom === '2026-12-16 09:00' && arch1m.json.bars.length === 182 && dates1m[0] === '2026-12-16 09:00' && dates1m[1] === '2026-12-16 09:01' && dates1m[2] === '2026-12-17 09:00' && calls.minute === 1, { status: arch1m.status, archivedBars: arch1m.json && arch1m.json.archivedBars, n: dates1m.length, calls: calls.minute });
    const overlapBar = arch1m.json && arch1m.json.bars ? arch1m.json.bars.find(b => b.date === '2026-12-18 09:00') : null;
    check('겹치는 timestamp 중복 제거 — 최신 네이버 봉이 아카이브 낡은 봉을 덮어씀', overlapBar && overlapBar.close === MINUTE_ROWS[60].currentPrice && dates1m.filter(d => d === '2026-12-18 09:00').length === 1, overlapBar);
    const arch30m = await http('GET', '/api/chart/005930?tf=30m');
    check('tf=30m — 병합 원본을 리샘플링(아카이브 09:00 버킷 + 최신 6버킷 = 7봉) · 원본 캐시 공유로 재호출 없음', arch30m.status === 200 && arch30m.json.archivedBars === 3 && arch30m.json.bars.length === 7 && arch30m.json.bars[0].date === '2026-12-16 09:00' && arch30m.json.bars[0].volume === 30 && calls.minute === 1, { n: arch30m.json && arch30m.json.bars && arch30m.json.bars.length, calls: calls.minute });
    const archCached = await http('GET', '/api/chart/005930?tf=1m');
    check('아카이브 병합 결과도 45초 캐시(cached:true · 재호출 없음)', archCached.status === 200 && archCached.json.cached === true && calls.minute === 1, calls.minute);

    // 최신 분봉 실패·빈 응답이어도 아카이브가 있으면 그걸로 응답
    MA.writeArchive('000660', [
      { date: '2026-12-16 09:00', open: 100, high: 101, low: 99, close: 100.5, volume: 5 },
      { date: '2026-12-16 09:01', open: 100.5, high: 102, low: 100, close: 101.5, volume: 6 },
    ]);
    server.__clearCaches();
    calls.minute = 0;
    mode.minute = 'empty';
    const archOnly = await http('GET', '/api/chart/000660?tf=1m');
    check('최신 분봉 빈 응답이어도 누적 아카이브만으로 200 반환(archivedBars 2)', archOnly.status === 200 && archOnly.json.archivedBars === 2 && archOnly.json.archiveFrom === '2026-12-16 09:00' && archOnly.json.bars.length === 2 && archOnly.json.bars[1].close === 101.5, { status: archOnly.status, archivedBars: archOnly.json && archOnly.json.archivedBars, n: archOnly.json && archOnly.json.bars && archOnly.json.bars.length });
    mode.minute = 'ok';

    // 아카이브가 없는 종목은 기존 그대로(archivedBars 0 · archiveFrom null)
    try { fs.rmSync(MA.archiveDir(), { recursive: true, force: true }); } catch {}
    server.__clearCaches();
    calls.minute = 0;
    const noArch = await http('GET', '/api/chart/005930?tf=30m');
    check('아카이브 없으면 기존대로 네이버 최신 분봉만 · archivedBars 0 · archiveFrom null', noArch.status === 200 && noArch.json.archivedBars === 0 && noArch.json.archiveFrom === null && noArch.json.bars.length === 6 && calls.minute === 1, { archivedBars: noArch.json && noArch.json.archivedBars, archiveFrom: noArch.json && noArch.json.archiveFrom });
    server.__clearCaches();
  }

  /* ══════════════ 4. GET /api/market-strip ══════════════ */

  console.log('\n[4] GET /api/market-strip');
  server.__clearCaches();
  {
    calls.index = 0;
    const r = await http('GET', '/api/market-strip');
    check('지수 스트립 200 · KOSPI/KOSDAQ 2개', r.status === 200 && Array.isArray(r.json.indices) && r.json.indices.length === 2, r.json);
    const k = r.json.indices.find(x => x.code === 'KOSPI');
    const q = r.json.indices.find(x => x.code === 'KOSDAQ');
    check('KOSPI 값 파싱(5150.48 · -3.18 · -0.06%)', k && k.ok === true && k.name === '코스피' && near(k.value, 5150.48, 0.001) && near(k.change, -3.18, 0.001) && near(k.changePct, -0.06, 0.001), k);
    check('KOSDAQ 값 파싱(746.92 · +3.46 · +0.47%)', q && q.ok === true && q.name === '코스닥' && near(q.value, 746.92, 0.001) && near(q.change, 3.46, 0.001) && near(q.changePct, 0.47, 0.001), q);
    check('지수 상태·시각 포함(CLOSE · localTradedAt)', k && k.marketStatus === 'CLOSE' && k.tradedAt === '2026-12-18T20:15:00+09:00' && k.direction === 'FALLING', k);
    check('업스트림 2회 호출', calls.index === 2, calls.index);

    const r2 = await http('GET', '/api/market-strip');
    check('5분 캐시(재호출 없음 · cached:true)', r2.status === 200 && r2.json.cached === true && calls.index === 2, { calls: calls.index, cached: r2.json && r2.json.cached });

    // 한쪽 실패 → 그 항목만 ok:false, 캐시하지 않음(다음 요청에서 재시도)
    server.__clearCaches();
    calls.index = 0;
    mode.indexFail = { KOSDAQ: true };
    const part = await http('GET', '/api/market-strip');
    const k2 = part.json.indices.find(x => x.code === 'KOSPI');
    const q2 = part.json.indices.find(x => x.code === 'KOSDAQ');
    check('KOSDAQ 실패 시 KOSPI는 실값·KOSDAQ은 ok:false + error', part.status === 200 && k2.ok === true && q2.ok === false && /500/.test(q2.error), part.json.indices);
    check('부분 실패는 캐시하지 않음(cached 없음)', part.json.cached === undefined);
    const retry = await http('GET', '/api/market-strip');
    check('다음 요청에서 다시 시도(업스트림 재호출)', retry.status === 200 && calls.index === 4, calls.index);
    mode.indexFail = {};

    server.__clearCaches();
    mode.indexFail = { KOSPI: true, KOSDAQ: true };
    const allFail = await http('GET', '/api/market-strip');
    check('둘 다 실패해도 가짜 값 없이 ok:false만 반환', allFail.status === 200 && allFail.json.indices.every(x => x.ok === false && x.value === undefined && typeof x.error === 'string'), allFail.json);
    mode.indexFail = {};
  }

  /* ══════════════ 5. GET /api/terminal/flow/:code ══════════════ */

  console.log('\n[5] GET /api/terminal/flow/:code');
  server.__clearCaches();
  {
    const bad = await http('GET', '/api/terminal/flow/xyz');
    check('잘못된 코드 → 400', bad.status === 400, bad.json);

    calls.trend = 0;
    const r = await http('GET', '/api/terminal/flow/005930?days=5');
    check('수급 200 · hasData true · 최근 5거래일', r.status === 200 && r.json.hasData === true && r.json.days === 5 && r.json.rows.length === 5, { status: r.status, has: r.json && r.json.hasData, n: r.json && r.json.rows && r.json.rows.length });
    const last = r.json.rows[r.json.rows.length - 1];
    check('최신일 2026-12-18 · 기관 -315,112 · 외국인 -388,332 · 거래량', last.date === '2026-12-18' && last.instNet === -315112 && last.foreignNet === -388332 && last.volume === 17000000, last);
    check('수급강도(%)·거래량비율·평균거래량 계산', typeof r.json.flowStrengthPct === 'number' && isFinite(r.json.flowStrengthPct) && typeof r.json.volumeRatio === 'number' && r.json.volAvg20 > 0 && r.json.lastVol > 0, { fs: r.json.flowStrengthPct, vr: r.json.volumeRatio });
    check('flowStrengthPct = 수급강도×100', near(r.json.flowStrengthPct, Math.round(r.json.flowStrength * 10000) / 100, 0.01), { pct: r.json.flowStrengthPct, fs: r.json.flowStrength });
    check('sourceUrl 포함(네이버 모바일 trend)', /m\.stock\.naver\.com\/api\/stock\/005930\/trend/.test(r.json.sourceUrl || ''), r.json.sourceUrl);
    check('업스트림 1회 호출', calls.trend === 1, calls.trend);

    const r2 = await http('GET', '/api/terminal/flow/005930?days=5');
    check('같은 기간 캐시(업스트림 재호출 없음)', r2.status === 200 && calls.trend === 1, calls.trend);

    const r20 = await http('GET', '/api/terminal/flow/005930?days=99');
    check('days 상한 20 클램프 · 20행', r20.status === 200 && r20.json.days === 20 && r20.json.rows.length === 20, { days: r20.json && r20.json.days, n: r20.json && r20.json.rows && r20.json.rows.length });
    const rmin = await http('GET', '/api/terminal/flow/005930?days=1');
    check('days 하한 5 클램프', rmin.status === 200 && rmin.json.days === 5, rmin.json && rmin.json.days);

    // 데이터 없음 → hasData:false · 가짜 숫자 없음
    server.__clearCaches();
    mode.trend = 'empty';
    const empty = await http('GET', '/api/terminal/flow/005930?days=10');
    check('업스트림 빈 응답 → hasData:false · rows 빈 배열', empty.status === 200 && empty.json.hasData === false && Array.isArray(empty.json.rows) && empty.json.rows.length === 0 && empty.json.flowStrengthPct === null && empty.json.volumeRatio === null, empty.json);
    mode.trend = 'ok';
  }

  /* ══════════════ 6. 내보내기 · 정리 ══════════════ */

  console.log('\n[6] 모듈 내보내기·정리');
  check('getTerminalChart·fetchIndexBasic 내보냄', typeof server.getTerminalChart === 'function' && typeof server.fetchIndexBasic === 'function');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  console.log('\n' + (fail ? fail + '건 실패' : '전부 통과') + ` (${pass}개 확인)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('테스트 실행 중 오류:', e);
  process.exit(1);
});
