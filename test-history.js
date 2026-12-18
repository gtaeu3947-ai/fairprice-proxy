/**
 * 과거 시세(일별 종가) 수집 검증.
 * 실제 사이트에 나가지 않고, 각 업스트림(차트 API JSON / fchart XML / 일별시세 HTML)의
 * 응답을 흉내 낸 픽스처로 파싱·대체 경로·캐시를 확인한다.
 *
 *  1) 1순위: api.finance.naver.com/siseJson.naver (날짜 범위 일봉)
 *  2) 2순위: fchart.stock.naver.com/sise.nhn (최근 count봉)
 *  3) 3순위: finance.naver.com/item/sise_day.naver HTML 표 (2026-12 현재 410, 되살아날 때를 대비)
 */
process.env.PORT = '39997';

// ── 픽스처: siseJson.naver 실제 응답과 같은 모양(헤더 + 날짜별 배열, 최신순) ──
const SISE_JSON = `\n [['날짜', '시가', '고가', '저가', '종가', '거래량', '외국인소진율'],\n\n\t\n` +
  `["20260904", 79000, 79500, 78500, 78900, 12000000, 50.1],\n` +
  `["20260903", 78300, 78600, 78000, 78200, 11000000, 50.0],\n` +
  `["20260902", 77600, 77900, 77300, 77500, 10000000, 50.0],\n` +
  `["20260901", 77100, 77200, 76800, 77000, 9000000, 50.0],\n` +
  `["20260829", 76600, 76700, 76200, 76500, 8000000, 50.0],\n` +
  `["20260828", 76100, 76200, 75700, 76000, 7000000, 50.0],\n` +
  `["20260827", 75600, 75700, 75200, 75500, 6000000, 50.0],\n` +
  `["20260826", 0, 0, 0, 0, 0, 0.0],\n` +
  `["20260820", 73100, 73200, 72700, 73000, 4000000, 50.0],\n` +
  `["20260819", 72600, 72700, 72200, 72500, 3000000, 50.0]\n ]`;

// ── 픽스처: fchart XML (data="날짜|시가|고가|저가|종가|거래량") ──
const FCHART_XML = `<?xml version="1.0" encoding="EUC-KR" ?>

<protocol>

\t\t\t<chartdata symbol="005930" name="삼성전자" count="10" timeframe="day" precision="0" origintime="19900103">

\t\t\t\t<item data="20260904|79000|79500|78500|78900|12000000" />

\t\t\t\t<item data="20260903|78300|78600|78000|78200|11000000" />

\t\t\t\t<item data="20260902|77600|77900|77300|77500|10000000" />

\t\t\t\t<item data="20260901|77100|77200|76800|77000|9000000" />

\t\t\t\t<item data="20260829|76600|76700|76200|76500|8000000" />

\t\t\t\t<item data="20260828|76100|76200|75700|76000|7000000" />

\t\t\t\t<item data="20260827|75600|75700|75200|75500|6000000" />

\t\t\t\t<item data="20260820|73100|73200|72700|73000|4000000" />

\t\t\t\t<item data="20260819|72600|72700|72200|72500|3000000" />

\t</chartdata>

</protocol>
`;

// ── 픽스처: 일별시세 HTML (한 페이지 5행, 4페이지부터 빈 페이지) ──
function htmlPage(rows) {
  const trs = rows.map(([d, c]) =>
    `<tr><td class="date">${d}</td><td class="num">${c}</td><td class="num">0</td>` +
    `<td class="num">${c}</td><td class="num">${c}</td><td class="num">${c}</td><td class="num">1000</td></tr>`
  ).join('');
  return `<html><head><meta charset="utf-8"></head><body>
    <table class="type2"><tr><th>날짜</th><th>종가</th><th>전일비</th><th>시가</th><th>고가</th><th>저가</th><th>거래량</th></tr>
    ${trs}
    </table></body></html>`;
}
const PAGES = {
  1: htmlPage([['2026.09.04', 78900], ['2026.09.03', 78200], ['2026.09.02', 77500], ['2026.09.01', 77000], ['2026.08.29', 76500]]),
  2: htmlPage([['2026.08.28', 76000], ['2026.08.27', 75500], ['2026.08.26', 75000], ['2026.08.25', 74500], ['2026.08.24', 74000]]),
  3: htmlPage([['2026.08.21', 73500], ['2026.08.20', 73000], ['2026.08.19', 72500], ['2026.08.18', 72000], ['2026.08.17', 71500]]),
  4: htmlPage([]),
  5: htmlPage([]),
  6: htmlPage([]),
};

const behavior = { siseJson: 'ok', fchart: 'ok' };
let calls = [];

global.fetch = async (url) => {
  const u = String(url);
  calls.push(u);
  const textRes = (status, text) => ({
    ok: status >= 200 && status < 300, status,
    text: async () => text, arrayBuffer: async () => Buffer.from(text, 'utf8'),
  });
  if (u.includes('api.finance.naver.com/siseJson.naver')) {
    if (behavior.siseJson === '500') return textRes(500, 'upstream error');
    if (behavior.siseJson === 'empty') return textRes(200, "\n [['날짜', '시가', '고가', '저가', '종가', '거래량']]\n");
    return textRes(200, SISE_JSON);
  }
  if (u.includes('fchart.stock.naver.com/sise.nhn')) {
    if (behavior.fchart === '500') return textRes(500, 'upstream error');
    if (behavior.fchart === 'empty') return textRes(200, '\n<protocol />\n');
    return textRes(200, FCHART_XML);
  }
  if (u.includes('finance.naver.com/item/sise_day.naver')) {
    const m = u.match(/page=(\d+)/);
    const p = m ? Number(m[1]) : 1;
    return textRes(200, PAGES[p] || htmlPage([]));
  }
  throw new Error('예상치 못한 URL: ' + u);
};

const {
  fetchNaverHistoryPage, fetchNaverHistory,
  parseSiseJsonDaily, parseFchartDaily,
  __clearCaches,
} = require('./server.js');

let fail = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : '')); }
  else console.log('  OK    ' + name);
}

(async () => {
  console.log('1) siseJson 응답 파싱');
  {
    const rows = parseSiseJsonDaily(SISE_JSON);
    check('종가 0인 행 제외하고 9행 파싱', rows.length === 9, rows.length);
    check('날짜 오름차순 정렬', rows.every((r, i) => i === 0 || r.date > rows[i - 1].date), rows.map(r => r.date));
    check('날짜 형식 변환 (20260904 → 2026-09-04)', rows[rows.length - 1].date === '2026-09-04', rows[rows.length - 1]);
    const last = rows[rows.length - 1];
    check('OHLCV 숫자 변환', last.open === 79000 && last.high === 79500 && last.low === 78500 && last.close === 78900 && last.volume === 12000000, last);
    check('헤더 행은 무시', !rows.some(r => !/^\d{4}-\d{2}-\d{2}$/.test(r.date)));
  }

  console.log('\n2) fchart XML 파싱');
  {
    const rows = parseFchartDaily(FCHART_XML);
    check('9행 파싱', rows.length === 9, rows.length);
    check('날짜·종가 값', rows[0].date === '2026-08-19' && rows[0].close === 72500 && rows[8].date === '2026-09-04' && rows[8].close === 78900, rows);
    check('시가·고가·저가·거래량도 읽음', rows[8].open === 79000 && rows[8].high === 79500 && rows[8].low === 78500 && rows[8].volume === 12000000, rows[8]);
    check('빈 응답(<protocol />)은 0행', parseFchartDaily('<protocol />').length === 0);

    const old = '<protocol><chartdata><item data="20260819|72600|72700|72200|72500|3000000" /><item data="20260820|73100|73200|72700|73000|4000000" /></chartdata></protocol>';
    const two = parseFchartDaily(old);
    check('두 점은 날짜 오름차순으로 정렬', two.length === 2 && two[0].date === '2026-08-19' && two[1].date === '2026-08-20', two);
  }

  console.log('\n3) 주 경로(차트 API) — since 필터·중복 제거·캐시');
  {
    __clearCaches(); calls = []; behavior.siseJson = 'ok'; behavior.fchart = 'ok';
    const series = await fetchNaverHistory('005930', '2026-08-20');
    check('since 이전(08-19) 제외, 08-20 ~ 09-04', series[0].date === '2026-08-20' && series[series.length - 1].date === '2026-09-04', series.map(r => r.date));
    check('중복 없이 날짜 오름차순', series.every((r, i) => i === 0 || r.date > series[i - 1].date));
    check('응답 원소는 { date, close }', series.every(r => Object.keys(r).join(',') === 'date,close'));
    check('08-26 종가 0 행은 빠짐', !series.some(r => r.date === '2026-08-26'), series.map(r => r.date));
    check('총 8거래일 (08-20, 08-27~09-04)', series.length === 8, series.map(r => r.date));
    check('차트 API만 1회 호출 (fchart·HTML 안 부름)', calls.length === 1 && calls[0].includes('siseJson.naver') && calls[0].includes('startTime=20260820'), calls);
    const before = calls.length;
    const again = await fetchNaverHistory('005930', '2026-08-20');
    check('두 번째 호출은 캐시 사용 (업스트림 재요청 없음)', calls.length === before && again.length === 8, calls.length);

    const early = await fetchNaverHistory('005930', '2000-01-01');
    check('아주 이른 날짜 요청 — 있는 데이터만 반환', early.length === 9 && early[0].date === '2026-08-19', early.length);
  }

  console.log('\n4) 차트 API 실패 → fchart 대체');
  {
    __clearCaches(); calls = []; behavior.siseJson = '500'; behavior.fchart = 'ok';
    const series = await fetchNaverHistory('005930', '2026-08-20');
    check('fchart에서 8거래일 수집 (08-20, 08-27~09-04)', series.length === 8 && series[0].date === '2026-08-20' && series[series.length - 1].date === '2026-09-04', series.map(r => r.date));
    const fcall = calls.find(u => u.includes('fchart.stock.naver.com'));
    check('차트 API 실패 뒤 fchart 호출', !!fcall, calls);
    check('fchart count가 기간에 맞게 요청됨 (10~3000)', !!fcall && Number(fcall.match(/count=(\d+)/)[1]) >= 10 && Number(fcall.match(/count=(\d+)/)[1]) <= 3000, fcall);
    check('fchart에 없는 08-25는 시계열에 없음', !series.some(r => r.date === '2026-08-25'), series.map(r => r.date));
  }

  console.log('\n5) 차트 API·fchart 모두 빈 응답 → HTML 표 대체 (예전 경로)');
  {
    __clearCaches(); calls = []; behavior.siseJson = 'empty'; behavior.fchart = 'empty';
    const series = await fetchNaverHistory('005930', '2026-08-20');
    check('요청한 시작일 이전 데이터 제외 (08-19, 08-17 없음)', !series.some(r => r.date < '2026-08-20'), series.map(r => r.date));
    check('가장 이른 날짜 08-20 / 가장 최근 09-04', series[0].date === '2026-08-20' && series[series.length - 1].date === '2026-09-04', series[0]);
    check('총 12개 거래일 (08-20 ~ 09-04)', series.length === 12, series.length);
    check('HTML 페이지 요청도 로그에 남음', calls.some(u => u.includes('sise_day.naver') && u.includes('page=1')), calls.length);

    const early = await fetchNaverHistory('005930', '2000-01-01');
    check('상장 초기(데이터 고갈) 처리 — 있는 데이터만 반환 (15개)', early.length === 15, early.length);
  }

  console.log('\n6) 단일 HTML 페이지 파서 (예전 경로 유지 확인)');
  {
    const p1 = await fetchNaverHistoryPage('005930', 1);
    check('5행 파싱됨', p1.length === 5, p1.length);
    check('날짜 형식 변환 (2026.09.04 → 2026-09-04)', p1[0].date === '2026-09-04', p1[0]);
    check('종가 숫자 변환', p1[0].close === 78900, p1[0]);
  }

  console.log('\n' + (fail ? fail + '건 실패' : '전부 통과'));
  process.exit(fail ? 1 : 0);
})();
