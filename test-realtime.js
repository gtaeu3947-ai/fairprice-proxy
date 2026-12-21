/**
 * 실시간 시세(/api/realtime) · 증권플러스 스타일 관심그룹(/watchlist.html) · 터미널 실시간/★ 테스트
 *
 * 1) normalizeRealtimeCodes — 6자리 코드 패딩·영숫자 ETF·지수·중복·최대 50개·잘못된 코드
 * 2) parseNaverRealtimeItems / naverPollingTimeToIso / pickMarketStatus — 네이버 폴링 응답 파싱
 * 3) getRealtimeQuotes — 주식·지수 분리 호출, 1.5초 마이크로 캐시, 부분 실패, 전체 실패
 * 4) GET /api/realtime — 400/200/부분 200/502 응답 모양, Health 기능 플래그
 * 5) 화면 정적 검사 — /watchlist.html(관심그룹·모달·플래시·3초 폴링), /terminal.html(★·실시간), CSS
 *
 * 실제 네이버에는 접속하지 않는다. 업스트림 응답은 이 파일 안의 mock이다.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-realtime-'));
process.env.WATCHLIST_FILE = path.join(tmpDir, 'watchlist.json');
process.env.INTRADAY_STATE_FILE = path.join(tmpDir, 'intraday-state.json');
process.env.FAIRPRICE_DATA_DIR = tmpDir;
process.env.STATS_USER = 'owner';
process.env.STATS_PASS = 'testpass';
process.env.PORT = '39998';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.UPSTASH_URL;
delete process.env.UPSTASH_TOKEN;

let fail = 0;
let pass = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + JSON.stringify(detail)); }
  else { pass++; console.log('  OK    ' + name); }
}
function near(a, b, eps) { return a != null && b != null && Math.abs(a - b) <= (eps == null ? 0.01 : eps); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function jsonRes(status, obj) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

const realFetch = globalThis.fetch;

/* ── 업스트림 mock 데이터 ── */
const STOCK_SPEC = {
  '005930': { name: '삼성전자', price: 182100, change: 4000, pct: 2.25, vol: 10601659, status: 'OPEN' },
  '000660': { name: 'SK하이닉스', price: 1240000, change: 18000, pct: 1.47, vol: 2313834, status: 'OPEN' },
  '133690': { name: 'TIGER 미국나스닥100', price: 165220, change: 4470, pct: 2.78, vol: 1392577, status: 'OPEN' },
  '411060': { name: 'ACE KRX금현물', price: 21870, change: -280, pct: -1.26, vol: 574821, status: 'OPEN' },
  '0162Z0': { name: 'RISE 삼성전자SK하이닉스채권혼합50', price: 11565, change: 120, pct: 1.05, vol: 3022870, status: 'OPEN' },
};
const INDEX_SPEC = {
  KOSPI: { name: '코스피', price: 5247.27, change: 96.79, pct: 1.88, vol: 135272000 },
  KOSDAQ: { name: '코스닥', price: 757.74, change: 10.82, pct: 1.45, vol: 457869000 },
};

let upstreamCalls = [];
let upstreamMode = 'ok';   // ok | indexFail | stockFail | allFail

function fmtComma(n) { return Number(n).toLocaleString('en-US'); }
function makeStockDatum(code) {
  const s = STOCK_SPEC[code];
  if (!s) return null;
  return {
    itemCode: code, stockName: s.name, symbolCode: code,
    closePrice: fmtComma(s.price), closePriceRaw: String(s.price),
    compareToPreviousClosePrice: (s.change > 0 ? fmtComma(s.change) : fmtComma(s.change)),
    compareToPreviousClosePriceRaw: String(s.change),
    fluctuationsRatio: String(s.pct), fluctuationsRatioRaw: String(s.pct),
    compareToPreviousPrice: { code: s.change > 0 ? '2' : (s.change < 0 ? '5' : '3'), name: s.change > 0 ? 'RISING' : (s.change < 0 ? 'FALLING' : 'UNCHANGED') },
    accumulatedTradingVolume: fmtComma(s.vol), accumulatedTradingVolumeRaw: String(s.vol),
    marketStatus: s.status, localTradedAt: '2026-12-21T13:27:45.406+09:00',
  };
}
function makeIndexDatum(code) {
  const s = INDEX_SPEC[code];
  if (!s) return null;
  return {
    itemCode: code, stockName: s.name, symbolCode: code,
    closePrice: fmtComma(s.price), closePriceRaw: String(s.price),
    compareToPreviousClosePrice: fmtComma(s.change), compareToPreviousClosePriceRaw: String(s.change),
    fluctuationsRatio: String(s.pct), fluctuationsRatioRaw: String(s.pct),
    accumulatedTradingVolume: Math.round(s.vol / 1000).toLocaleString('en-US') + '천주', accumulatedTradingVolumeRaw: String(s.vol),
    marketStatus: 'OPEN', localTradedAt: '2026-12-21T13:27:44+09:00',
  };
}

globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith('https://polling.finance.naver.com/api/realtime/domestic/stock/')) {
    upstreamCalls.push(u);
    if (upstreamMode === 'allFail' || upstreamMode === 'stockFail') throw new Error('stock upstream down');
    const codes = u.split('/stock/')[1].split(',').map(decodeURIComponent);
    const datas = codes.map(makeStockDatum).filter(Boolean);
    return jsonRes(200, { pollingInterval: 7000, datas, time: '20261221132713' });
  }
  if (u.startsWith('https://polling.finance.naver.com/api/realtime/domestic/index/')) {
    upstreamCalls.push(u);
    if (upstreamMode === 'allFail' || upstreamMode === 'indexFail') return jsonRes(503, {});
    const codes = u.split('/index/')[1].split(',').map(decodeURIComponent);
    const datas = codes.map(makeIndexDatum).filter(Boolean);
    return jsonRes(200, { pollingInterval: 7000, datas, time: '20261221132841' });
  }
  throw new Error('unexpected upstream fetch: ' + u);
};

const server = require('./server.js');
const baseUrl = 'http://127.0.0.1:' + process.env.PORT;
async function http(method, p, headers) {
  const h = Object.assign({ Authorization: 'Basic ' + Buffer.from(process.env.STATS_USER + ':' + process.env.STATS_PASS).toString('base64') }, headers || {});
  const r = await realFetch(baseUrl + p, { method, headers: h });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}

(async () => {

  console.log('\n[1] normalizeRealtimeCodes — 코드 검증·정규화');

  {
    const r1 = server.normalizeRealtimeCodes('005930, 5930, kospi, KOSDAQ, 0162z0, 12345');
    check('숫자 패딩(5930→005930, 12345→012345) · 소문자 대문자 · 지수 · 영숫자 ETF',
      r1.codes.join(',') === '005930,KOSPI,KOSDAQ,0162Z0,012345' && r1.invalid.length === 0 && r1.truncated === false, r1);

    const r2 = server.normalizeRealtimeCodes('005930,005930,005930');
    check('중복 코드 제거(순서 유지)', r2.codes.join(',') === '005930', r2);

    const r3 = server.normalizeRealtimeCodes('abcd!,XYZ,12345A,00000A');
    check('잘못된 코드는 invalid로 분리(ABCDEF는 숫자 없음 → 제외) · 영숫자 6자리는 통과',
      r3.codes.join(',') === '12345A,00000A' && r3.invalid.includes('ABCD!') && r3.invalid.includes('XYZ'), r3);

    const many = Array.from({ length: 60 }, (_, i) => String(100000 + i)).join(',');
    const r4 = server.normalizeRealtimeCodes(many);
    check('최대 50개 제한 · 초과 시 truncated true', r4.codes.length === 50 && r4.truncated === true, { n: r4.codes.length, truncated: r4.truncated });

    const r5 = server.normalizeRealtimeCodes(['005930', 'kospi', '  000660 ']);
    check('배열 입력 지원', r5.codes.join(',') === '005930,KOSPI,000660', r5);

    const r6 = server.normalizeRealtimeCodes('');
    check('빈 입력 → 빈 목록', r6.codes.length === 0 && r6.truncated === false, r6);
  }

  console.log('\n[2] 파서 — 네이버 폴링 응답(주식·ETF·ETN·지수)');

  {
    check('naverPollingTimeToIso — \"20261221132713\" → KST ISO 8601 · 잘못된 값 null',
      server.naverPollingTimeToIso('20261221132713') === '2026-12-21T13:27:13+09:00' && server.naverPollingTimeToIso('bad') === null && server.naverPollingTimeToIso('') === null);

    const stockJson = {
      datas: [makeStockDatum('005930'), makeStockDatum('133690'), makeStockDatum('411060'), makeStockDatum('0162Z0')],
      time: '20261221132713',
    };
    const parsed = server.parseNaverRealtimeItems(stockJson, 'stock');
    const sam = parsed.items['005930'];
    check('주식 005930 — 이름·현재가·전일대비·등락률·거래량·상승 방향·assetType stock',
      sam && sam.code === '005930' && sam.name === '삼성전자' && sam.price === 182100 && sam.change === 4000 &&
      near(sam.changePct, 2.25) && sam.volume === 10601659 && sam.direction === 'up' && sam.assetType === 'stock' && sam.marketStatus === 'OPEN', sam);
    const etf1 = parsed.items['133690'];
    check('ETF 133690 — assetType etf (주요 ETF 목록)', etf1 && etf1.assetType === 'etf' && etf1.name === 'TIGER 미국나스닥100', etf1);
    const etf2 = parsed.items['0162Z0'];
    check('영숫자 신형 ETF 0162Z0 — assetType etf', etf2 && etf2.assetType === 'etf' && etf2.price === 11565, etf2);
    const down = parsed.items['411060'];
    check('하락 종목 411060 — change −280 · direction down · changePct −1.26',
      down && down.change === -280 && down.direction === 'down' && near(down.changePct, -1.26) && down.assetType === 'etf', down);
    check('asOf·time 파싱 — 응답 time → ISO', parsed.time === '2026-12-21T13:27:13+09:00', parsed.time);

    const indexJson = {
      datas: [makeIndexDatum('KOSPI'), makeIndexDatum('KOSDAQ')],
      time: '20261221132841',
    };
    const ip = server.parseNaverRealtimeItems(indexJson, 'index');
    const kospi = ip.items.KOSPI;
    check('지수 KOSPI — 소수 가격 5247.27 · change 96.79 · changePct 1.88 · volume 원 단위 · assetType index',
      kospi && kospi.price === 5247.27 && kospi.change === 96.79 && near(kospi.changePct, 1.88) &&
      kospi.volume === 135272000 && kospi.direction === 'up' && kospi.assetType === 'index' && kospi.name === '코스피', kospi);
    const kosdaq = ip.items.KOSDAQ;
    check('지수 KOSDAQ — 이름 코스닥 · assetType index', kosdaq && kosdaq.name === '코스닥' && kosdaq.assetType === 'index' && kosdaq.price === 757.74, kosdaq);

    // 표시용 문자열만 있는 응답(원시 필드 없음) 폴백 + 보합
    const fallback = server.parseNaverRealtimeItems({
      datas: [{
        itemCode: '000001', stockName: '보합종목',
        closePrice: '1,234', compareToPreviousClosePrice: '0', fluctuationsRatio: '0.00',
        accumulatedTradingVolume: '1,000', marketStatus: 'CLOSE', localTradedAt: '2026-12-21T15:30:00+09:00',
      }],
      time: '20261221153000',
    }, 'stock').items['000001'];
    check('원시 필드 없이 표시 문자열만 있어도 파싱 · change 0 → direction flat · 시장 CLOSE',
      fallback && fallback.price === 1234 && fallback.change === 0 && fallback.changePct === 0 && fallback.direction === 'flat' &&
      fallback.volume === 1000 && fallback.marketStatus === 'CLOSE', fallback);

    // 알 수 없는 코드는 응답에 없음 → 결과에서 빠진다
    check('응답 datas에 없는 코드는 items에 넣지 않는다', !server.parseNaverRealtimeItems({ datas: [makeStockDatum('005930')] }, 'stock').items['999999']);

    check('pickMarketStatus — OPEN이 하나라도 있으면 OPEN · 없으면 첫 상태',
      server.pickMarketStatus({ a: { marketStatus: 'CLOSE' }, b: { marketStatus: 'OPEN' } }) === 'OPEN' &&
      server.pickMarketStatus({ a: { marketStatus: 'CLOSE' }, b: { marketStatus: 'CLOSE' } }) === 'CLOSE' &&
      server.pickMarketStatus({}) === null);
  }

  console.log('\n[3] getRealtimeQuotes — 주식·지수 분리 호출 · 1.5초 마이크로 캐시 · 부분 실패');

  {
    server.__clearRealtimeCache();
    upstreamCalls = [];
    upstreamMode = 'ok';
    const p1 = await server.getRealtimeQuotes(['005930', '000660', 'KOSPI', 'KOSDAQ']);
    check('콜드 조회 — 업스트림 2회(주식 1 + 지수 1) · 4종목 · cached false',
      upstreamCalls.length === 2 && upstreamCalls.some(u => u.includes('/stock/005930,000660')) &&
      upstreamCalls.some(u => u.includes('/index/KOSPI,KOSDAQ')) &&
      Object.keys(p1.items).length === 4 && p1.cached === false && p1.pollMs === 3000, { calls: upstreamCalls, n: Object.keys(p1.items).length });
    check('응답 메타 — asOf=가장 늦은 upstream time(13:28:41) · marketStatus OPEN · missing []',
      p1.asOf === '2026-12-21T13:28:41+09:00' && p1.marketStatus === 'OPEN' && Array.isArray(p1.missing) && p1.missing.length === 0, { asOf: p1.asOf, ms: p1.marketStatus });

    const before = upstreamCalls.length;
    const p2 = await server.getRealtimeQuotes(['KOSDAQ', 'KOSPI', '000660', '005930']);
    check('같은 코드 조합(순서 달라도) → 1.5초 캐시 히트 · 업스트림 추가 호출 없음 · cached true',
      upstreamCalls.length === before && p2.cached === true && Object.keys(p2.items).length === 4, { calls: upstreamCalls.length, cached: p2.cached });

    server.__clearRealtimeCache();
    upstreamCalls = [];
    upstreamMode = 'indexFail';
    const p3 = await server.getRealtimeQuotes(['005930', 'KOSPI']);
    check('지수 API 실패해도 주식은 200 부분 결과 · errors에 index 기록 · missing에는 안 넣음',
      p3.items['005930'] && !p3.items.KOSPI && p3.errors.length === 1 && p3.errors[0].kind === 'index' &&
      Array.isArray(p3.missing) && p3.missing.length === 0 && p3.marketStatus === 'OPEN', { errors: p3.errors, missing: p3.missing });

    server.__clearRealtimeCache();
    upstreamMode = 'ok';
    const p4 = await server.getRealtimeQuotes(['005930', '999999']);
    check('응답에 없는 코드는 missing으로 보고(가짜 값 채우지 않음)',
      p4.items['005930'] && !p4.items['999999'] && p4.missing.includes('999999'), p4.missing);

    server.__clearRealtimeCache();
    upstreamMode = 'allFail';
    let threw = null;
    try { await server.getRealtimeQuotes(['005930', 'KOSPI']); } catch (e) { threw = e; }
    check('업스트림 모두 실패 → 예외(전체 실패는 캐시하지 않음)', !!threw && /실시간 시세를 가져오지 못했습니다/.test(threw.message), threw && threw.message);
    upstreamMode = 'ok';
  }

  console.log('\n[4] HTTP /api/realtime — 상태코드·응답 모양 · /api/health 기능 플래그');

  {
    for (let i = 0; i < 100; i++) {
      try { const r = await realFetch(baseUrl + '/api/health'); if (r.ok) break; } catch {}
      await sleep(50);
    }

    const h0 = await http('GET', '/api/health');
    check('/api/health — features.realtime · watchlistGroups · liveQuotePolling true · BUILD에 실시간/관심그룹',
      h0.status === 200 && h0.json && h0.json.features.realtime === true && h0.json.features.watchlistGroups === true &&
      h0.json.features.liveQuotePolling === true && /실시간 시세/.test(h0.json.build || '') && /관심그룹/.test(h0.json.build || ''), h0.json && h0.json.features);

    const miss = await http('GET', '/api/realtime');
    check('codes 없음 → 400 · 안내 메시지', miss.status === 400 && miss.json && /codes/.test(miss.json.error || ''), miss.json);

    const bad = await http('GET', '/api/realtime?codes=bad!!,XYZ');
    check('유효 코드가 하나도 없으면 200 · 빈 items · invalid 목록',
      bad.status === 200 && bad.json && bad.json.items && Object.keys(bad.json.items).length === 0 &&
      Array.isArray(bad.json.invalid) && bad.json.invalid.includes('BAD!!') && bad.json.pollMs === 3000, bad.json);

    server.__clearRealtimeCache();
    upstreamCalls = [];
    upstreamMode = 'ok';
    const r1 = await http('GET', '/api/realtime?codes=005930,000660,KOSPI,KOSDAQ');
    const j1 = r1.json;
    check('정상 조회 — 200 · asOf·marketStatus OPEN·pollMs 3000·items 4종 · 캐시 없음(no-store)',
      r1.status === 200 && j1 && j1.asOf === '2026-12-21T13:28:41+09:00' && j1.marketStatus === 'OPEN' && j1.pollMs === 3000 &&
      Object.keys(j1.items).length === 4 && /no-store/.test(r1.headers.get('cache-control') || '') && !j1.cached, { status: r1.status, keys: j1 && Object.keys(j1) });
    check('item 필드 — code·name·price·change·changePct·volume·direction·assetType',
      ['code', 'name', 'price', 'change', 'changePct', 'volume', 'direction', 'assetType'].every(k => Object.prototype.hasOwnProperty.call(j1.items['005930'], k)) &&
      j1.items['005930'].price === 182100 && j1.items['KOSPI'].assetType === 'index' && j1.items['KOSDAQ'].price === 757.74, j1.items['005930']);

    const callsBefore = upstreamCalls.length;
    const r2 = await http('GET', '/api/realtime?codes=KOSDAQ,KOSPI,000660,005930');
    check('곧바로 다시 호출 → 마이크로 캐시 히트(cached true) · 업스트림 추가 호출 0',
      r2.status === 200 && r2.json && r2.json.cached === true && upstreamCalls.length === callsBefore && Object.keys(r2.json.items).length === 4, { cached: r2.json && r2.json.cached, calls: upstreamCalls.length });

    server.__clearRealtimeCache();
    upstreamMode = 'indexFail';
    const r3 = await http('GET', '/api/realtime?codes=005930,KOSPI');
    check('지수 실패 부분 결과 — 200 · items.005930 있음 · errors[0].kind index',
      r3.status === 200 && r3.json && r3.json.items && r3.json.items['005930'] && !r3.json.items.KOSPI &&
      Array.isArray(r3.json.errors) && r3.json.errors[0] && r3.json.errors[0].kind === 'index', r3.json);

    server.__clearRealtimeCache();
    upstreamMode = 'allFail';
    const r4 = await http('GET', '/api/realtime?codes=005930,KOSPI');
    check('업스트림 모두 실패 — 502 · error 메시지', r4.status === 502 && r4.json && /실시간 시세를 가져오지 못했습니다/.test(r4.json.error || ''), r4.json);

    server.__clearRealtimeCache();
    upstreamMode = 'ok';
    const r5 = await http('GET', '/api/realtime?codes=005930,999999');
    check('없는 코드 999999 — 200 · items.005930 · missing [\"999999\"]',
      r5.status === 200 && r5.json && r5.json.items['005930'] && r5.json.missing && r5.json.missing.indexOf('999999') >= 0, r5.json && r5.json.missing);
  }

  console.log('\n[5] 화면 정적 검사 — watchlist.html · terminal.html · terminal-shell.css');

  {
    const wl = fs.readFileSync(path.join(__dirname, 'public', 'watchlist.html'), 'utf8');
    const term = fs.readFileSync(path.join(__dirname, 'public', 'terminal.html'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, 'public', 'terminal-shell.css'), 'utf8');
    const shell = fs.readFileSync(path.join(__dirname, 'public', 'terminal-shell.js'), 'utf8');

    check('watchlist.html — api/realtime 3초 폴링 · fp_fav_groups_v1 로컬 저장',
      wl.includes('api/realtime?codes=') && wl.includes("STORE_KEY = 'fp_fav_groups_v1'") && wl.includes('POLL_DEFAULT_MS = 3000') &&
      wl.includes('FLASH_MS = 1250') && wl.includes('rt-flash-'));
    check('watchlist.html — 기본 시드 관심그룹 1: KOSPI·KOSDAQ·삼성전자·SK하이닉스·TIGER 미국나스닥100·ACE KRX금현물',
      ['KOSPI', 'KOSDAQ', '005930', '000660', '133690', '411060'].every(c => wl.includes("code: '" + c + "'")) &&
      wl.includes("name: '관심그룹 1'") && wl.includes("name: 'TIGER 미국나스닥100'") && wl.includes("name: 'ACE KRX금현물'"));
    check('watchlist.html — 그룹 칩·관리 모달(추가·이름변경·삭제)·종목추가 모달·정렬 4종·편집 모드',
      ['groupChips', 'groupModal', 'grpList', 'grpAddBtn', 'grpNewName', 'addModal', 'addSearchInput', 'addResults', 'sortSelect', 'btnEditMode', 'btnWlAdd'].every(id => wl.includes('id="' + id + '"')) &&
      ['직접설정순', '등락률 높은순', '등락률 낮은순', '거래량순'].every(t => wl.includes(t)) &&
      wl.includes('data-gact="rename"') && wl.includes('data-gact="delete"') && wl.includes('data-act="up"') && wl.includes('data-act="down"') && wl.includes('data-act="remove"'));
    check('watchlist.html — 실시간 LIVE 3초 토글 · 장마감/일시정지 상태 · api/search 재사용',
      wl.includes('btnLiveToggle') && wl.includes('LIVE 3초') && wl.includes('일시정지') && wl.includes('장마감') &&
      wl.includes("fetch('api/search?q='") && wl.includes("'api/watchlist'") && wl.includes("'api/intraday/signals'"));
    check('watchlist.html — 행 클릭 → terminal.html?code= · 주문 버튼 없음(공개 안전) · Math.random 없음',
      wl.includes("terminal.html?code=") && !/주문/.test(wl) && !/Math\.random/.test(wl));
    check('watchlist.html — 기존 필수 DOM ID 유지(공통 셸·카테고리·장중신호)',
      ['shellRoot', 'regimeLabel', 'metaRegime', 'metaKbase', 'metaScan', 'metaUniverse', 'wlUpdated', 'catTabs', 'wlBody', 'sigTabs', 'sigBody', 'sigNote', 'errbox'].every(id => wl.includes('id="' + id + '"')) &&
      wl.includes('<a href="terminal.html">터미널 →</a>'));
    check('watchlist.html — $() 참조 ID 모두 존재', (() => {
      const refs = Array.from(wl.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)).map(m => m[1]);
      return Array.from(new Set(refs)).every(id => wl.includes('id="' + id + '"') || shell.includes('id="' + id + '"'));
    })());

    check('terminal.html — api/realtime 실시간 폴링 · 가시성 숨김 시 일시 중단 · 일시정지 버튼',
      term.includes("api/realtime?codes=") && term.includes("document.visibilityState === 'hidden'") &&
      term.includes('btnLivePause') && term.includes('liveStateClass') && term.includes('rt-flash-'));
    check('terminal.html — ☆/★ 즐겨찾기 토글 · fp_fav_groups_v1 공유 · 관심그룹 추가/제거',
      term.includes('btnFavStar') && term.includes("FAV_GROUPS_KEY = 'fp_fav_groups_v1'") &&
      term.includes('toggleFavCode') && term.includes('favStateFor') && term.includes("'☆'") && term.includes("'★'"));
    check('terminal.html — Math.random 없음 · 기준 스크립트 종료 태그 안전', !/Math\.random/.test(term));
    check('terminal-shell.css — rt-flash-up/down 애니메이션 · favtoggle · livepill-term',
      css.includes('.rt-flash-up{') && css.includes('.rt-flash-down{') && css.includes('@keyframes fpFlashUp') &&
      css.includes('@keyframes fpFlashDown') && css.includes('.favtoggle{') && css.includes('.livepill-term{'));
  }

  console.log('\n────────────────────────────────────────');
  console.log('  결과: ' + pass + ' 통과 · ' + fail + ' 실패');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('테스트 러너 오류:', e);
  process.exit(1);
});
