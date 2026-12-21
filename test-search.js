/**
 * 통합 종목 검색 검증 (2026-12-21 재작성).
 *
 * 제보: 모바일 터미널 상단 검색창에 "Tiger", "Krx", "금현물", "금 현물"을 넣으면
 *       네 번 다 "검색 오류: 종목 검색에 실패했습니다"가 떴다.
 * 원인: ① 네이버 자동완성이 준 ETF(isEtf:true)를 일부러 걸러내 결과가 0건이 됐고,
 *       ② 자동완성은 이름 가운데 단어("Krx", "금현물", "S&P500")를 부분 일치로 못 찾는다.
 * 이 테스트는 주식·ETF·ETN 통합 검색과 다중 폴백(자동완성 → 전체 목록 정규화 매칭 → 코드 직접),
 * 그리고 외부 API가 다 죽어도 502 대신 200을 돌려주는지 확인한다.
 *
 * 실제 네이버에는 접속하지 않는다 — 모든 업스트림 응답은 이 파일 안의 mock이다.
 * 전체 목록 인덱스는 저장소 스냅숏(data/search-catalogue.json)을 서버가 그대로 읽어 쓴다.
 */
'use strict';

process.env.PORT = '39993';
process.env.STATS_USER = 'owner';
process.env.STATS_PASS = 'testpass';

const realFetch = globalThis.fetch;

const AUTO = {
  Tiger: {
    isSuccess: true,
    result: {
      query: 'Tiger',
      items: [
        { code: '360750', name: 'TIGER 미국S&P500', typeCode: 'KOSPI', nationCode: 'KOR', isEtf: true, stockEndType: 'etf' },
        { code: '133690', name: 'TIGER 미국나스닥100', typeCode: 'KOSPI', nationCode: 'KOR', isEtf: true, stockEndType: 'etf' },
        { code: '102110', name: 'TIGER 200', typeCode: 'KOSPI', nationCode: 'KOR', isEtf: true, stockEndType: 'etf' },
      ],
    },
  },
  '삼성전자': {
    isSuccess: true,
    result: {
      query: '삼성전자',
      items: [
        { code: '005930', name: '삼성전자', typeCode: 'KOSPI', nationCode: 'KOR', isEtf: false, stockEndType: 'stock' },
        { code: '0162Z0', name: 'RISE 삼성전자SK하이닉스채권혼합50', typeCode: 'KOSPI', nationCode: 'KOR', isEtf: true, stockEndType: 'etf' },
        { code: '448330', name: 'KODEX 삼성전자채권혼합', typeCode: 'KOSPI', nationCode: 'KOR', isEtf: true, stockEndType: 'etf' },
      ],
    },
  },
  '나스닥': {
    isSuccess: true,
    result: {
      query: '나스닥',
      items: [
        // 해외 종목 — 국내가 아니므로 걸러져야 한다.
        { code: 'NDAQ', name: '나스닥', typeCode: 'NASDAQ', typeName: '나스닥 증권거래소', nationCode: 'USA', isEtf: false, stockEndType: 'stock' },
      ],
    },
  },
};

let fail = 0, pass = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + JSON.stringify(detail === undefined ? null : detail).slice(0, 400)); }
  else { pass++; console.log('  OK    ' + name); }
}

let upstreamDown = false;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (upstreamDown) throw new Error('upstream down (mock)');
  if (u.includes('m.stock.naver.com/front-api/search/autoComplete')) {
    const m = u.match(/query=([^&]+)/);
    const q = m ? decodeURIComponent(m[1]) : '';
    return { ok: true, status: 200, text: async () => JSON.stringify(AUTO[q] || { result: { items: [] } }) };
  }
  if (u.includes('ac.stock.naver.com/ac')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ result: { items: [] } }) };
  }
  if (u.includes('m.stock.naver.com/api/stocks/marketValue/')) {
    // 목록 갱신(백그라운드)용 — 테스트에서는 실패 응답으로 둔다(스냅숏을 그대로 쓰게).
    return { ok: false, status: 503, text: async () => 'unavailable' };
  }
  if (u.includes('finance.naver.com/api/sise/etfItemList.nhn')) {
    return { ok: false, status: 503, text: async () => 'unavailable', arrayBuffer: async () => new ArrayBuffer(0) };
  }
  if (u.includes('m.stock.naver.com/api/stock/411060/basic')) {
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ itemCode: '411060', stockName: 'ACE KRX금현물', stockEndType: 'etf', stockExchangeType: { name: 'KOSPI' } }),
    };
  }
  throw new Error('unexpected upstream fetch: ' + u);
};

const S = require('./server.js');
const { searchByNaverPage, mapNaverAutoItem, normSearchText, normalizeStockCode, isStockCodeQuery } = S;
const base = 'http://127.0.0.1:' + process.env.PORT;

async function httpGet(p) {
  const r = await realFetch(base + p, { headers: { Authorization: 'Basic ' + Buffer.from(process.env.STATS_USER + ':' + process.env.STATS_PASS).toString('base64') } });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, text: t };
}
async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try { const r = await realFetch(base + '/api/health'); if (r.ok) return true; } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  return false;
}

(async () => {
  /* ── 1. 파서 단위 검사 ── */
  console.log('\n[1] 파서·정규화 단위 검사');
  {
    const r1 = await searchByNaverPage('삼성전자');
    check('자동완성 결과에 주식과 ETF가 함께 남는다 (ETF 제외하지 않음)', r1.length === 3 && r1.some(x => x.code === '005930') && r1.some(x => x.code === '0162Z0') && r1.some(x => x.code === '448330'), r1);
    check('005930 삼성전자 → typeLabel KOSPI · assetType stock', r1[0].code === '005930' && r1[0].typeLabel === 'KOSPI' && r1[0].assetType === 'stock', r1[0]);
    check('ETF 0162Z0 → typeLabel ETF · assetType etf', r1.some(x => x.code === '0162Z0' && x.typeLabel === 'ETF' && x.assetType === 'etf'), r1);

    const r2 = await searchByNaverPage('Tiger');
    check('Tiger → ETF 3건 모두 반환', r2.length === 3 && r2.every(x => x.typeLabel === 'ETF'), r2);

    const r3 = await searchByNaverPage('나스닥');
    check('나스닥 → 해외 종목(NDAQ, nationCode USA)은 제외', r3.length === 0, r3);

    check('해외·비6자리 코드 필터', mapNaverAutoItem({ code: 'SPX', name: 'S&P 500', nationCode: 'USA' }) === null && mapNaverAutoItem({ code: 'NDAQ', name: '나스닥', nationCode: 'USA' }) === null && mapNaverAutoItem({ code: '005930', name: '삼성전자', nationCode: 'KOR', isEtf: false }) !== null);

    check('공백 무시 정규화 — "금 현물" == "금현물", "TIGER" == "tiger"', normSearchText('금 현물') === '금현물' && normSearchText('금현물') === '금현물' && normSearchText('Tiger') === 'tiger' && normSearchText(' TIGER  미국 S&P500 ') === 'tiger미국s&p500');
    check('코드 정규화 — 5930 → 005930 · 0162z0 → 0162Z0 · abc → null', normalizeStockCode('5930') === '005930' && normalizeStockCode('0162z0') === '0162Z0' && normalizeStockCode('abc') === null);
    check('코드 직접 입력 판별 — 411060·0162Z0 yes, Tiger·abc·kodex no', isStockCodeQuery('411060') && isStockCodeQuery('0162Z0') && !isStockCodeQuery('Tiger') && !isStockCodeQuery('abc') && !isStockCodeQuery('kodex'));
  }

  /* ── 2. /api/search 통합 검색 ── */
  console.log('\n[2] GET /api/search 통합 검색');
  const ready = await waitReady();
  check('테스트 서버 기동', ready === true);
  if (!ready) { console.log('\n서버 기동 실패'); process.exit(1); }

  {
    const q = async (s) => httpGet('/api/search?q=' + encodeURIComponent(s));

    const tiger = await q('Tiger');
    check('Tiger → 200 · TIGER ETF 포함(133690)', tiger.status === 200 && Array.isArray(tiger.json) && tiger.json.some(x => x.code === '133690' && /TIGER/i.test(x.name) && x.typeLabel === 'ETF'), tiger.json && tiger.json.slice(0, 3));
    check('결과 항목 필드 — code(6자리 숫자·영숫자)·name·market·assetType·typeLabel', tiger.json.length > 0 && tiger.json.every(x => /^[0-9A-Z]{6}$/.test(x.code) && x.name && x.market && x.assetType && x.typeLabel), tiger.json && tiger.json[0]);

    const krx = await q('Krx');
    check('Krx (소문자·부분 일치) → 200 · ACE KRX금현물(411060) 포함', krx.status === 200 && krx.json.some(x => x.code === '411060' && x.name === 'ACE KRX금현물' && x.typeLabel === 'ETF'), krx.json && krx.json.slice(0, 3));

    const geum1 = await q('금현물');
    const geum2 = await q('금 현물');
    check('금현물 → 411060 ACE KRX금현물 ETF 포함', geum1.status === 200 && geum1.json.some(x => x.code === '411060' && x.typeLabel === 'ETF'), geum1.json);
    check('금 현물(공백 포함) → 금현물과 같은 결과', JSON.stringify(geum2.json) === JSON.stringify(geum1.json) && geum2.json.some(x => x.code === '411060'), geum2.json);

    const sam = await q('삼성');
    check('삼성 → 005930 삼성전자 KOSPI 포함', sam.status === 200 && sam.json.some(x => x.code === '005930' && x.name === '삼성전자' && x.typeLabel === 'KOSPI'), sam.json && sam.json.slice(0, 3));

    const hynix = await q('하이닉스');
    check('하이닉스 → 000660 SK하이닉스가 1순위', hynix.status === 200 && hynix.json[0] && hynix.json[0].code === '000660' && hynix.json[0].name === 'SK하이닉스', hynix.json && hynix.json.slice(0, 3));

    const c1 = await q('133690');
    check('133690 코드 직접 입력 → TIGER 미국나스닥100 (이름·구분까지)', c1.status === 200 && c1.json.length === 1 && c1.json[0].code === '133690' && c1.json[0].name === 'TIGER 미국나스닥100' && c1.json[0].typeLabel === 'ETF', c1.json);

    const c2 = await q('411060');
    check('411060 코드 직접 입력 → ACE KRX금현물', c2.status === 200 && c2.json.length === 1 && c2.json[0].code === '411060' && c2.json[0].name === 'ACE KRX금현물' && c2.json[0].assetType === 'etf', c2.json);

    const c3 = await q('0162Z0');
    check('0162Z0 (영숫자 ETF 코드) 직접 입력 → 이름·ETF 구분 반환', c3.status === 200 && c3.json.length === 1 && c3.json[0].code === '0162Z0' && /삼성전자SK하이닉스/.test(c3.json[0].name) && c3.json[0].typeLabel === 'ETF', c3.json);

    const nas = await q('나스닥');
    check('나스닥 → 국내 ETF TIGER 미국나스닥100(133690) 포함', nas.status === 200 && nas.json.some(x => x.code === '133690' && x.typeLabel === 'ETF') && !nas.json.some(x => x.code === 'NDAQ'), nas.json && nas.json.slice(0, 3));

    const sp = await q('S&P500');
    check('S&P500 → TIGER 미국S&P500(360750) 포함', sp.status === 200 && sp.json.some(x => x.code === '360750' && x.typeLabel === 'ETF'), sp.json && sp.json.slice(0, 3));

    const none = await q('없는종목zzz');
    check('없는 검색어 → 502가 아니라 200 + 빈 배열', none.status === 200 && Array.isArray(none.json) && none.json.length === 0, none);

    // 외부 API가 전부 죽어도 스냅숏 인덱스로 검색된다 — "검색 실패" 502 없음.
    S.__clearCaches();
    upstreamDown = true;
    const down1 = await q('금 현물');
    const down2 = await q('Tiger');
    upstreamDown = false;
    check('외부 API 전부 장애여도 금 현물 → 200 · 411060 (스냅숏 폴백)', down1.status === 200 && Array.isArray(down1.json) && down1.json.some(x => x.code === '411060'), down1.json);
    check('외부 API 전부 장애여도 Tiger → 200 · TIGER ETF (스냅숏 폴백)', down2.status === 200 && down2.json.some(x => x.code === '133690'), down2.json && down2.json.slice(0, 2));
  }

  console.log('\n' + pass + '건 통과' + (fail ? ', ' + fail + '건 실패' : ''));
  process.exit(fail ? 1 : 0);
})();
