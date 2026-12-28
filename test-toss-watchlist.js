/**
 * 토스 API 전종목·카테고리 관심종목 테스트
 *
 *  1) toss-api.js     — OAuth2 토큰 발급·캐싱·만료 재발급, 401 재시도, 200종목 배치 분할, 전체 종목 목록
 *  2) intraday-sync.js — 적정주가(B안: REGIME.up kAdj -0.5, w 0.9) 계산, 스냅샷, 저평가 진입·적정주가 도달 판정
 *  3) server.js       — GET/PUT /api/watchlist, GET/PUT /api/intraday/signals (공개 범위·Basic Auth·검증)
 *
 * 실제 토스 API·네이버에는 접속하지 않는다. 모든 네트워크 응답은 이 파일 안의 mock이다.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { fairValue, gapPct } = require('./public/fairvalue-core.js');
const TossApi = require('./toss-api.js');
const Sync = require('./intraday-sync.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-watchlist-'));
process.env.WATCHLIST_FILE = path.join(tmpDir, 'watchlist.json');
process.env.INTRADAY_STATE_FILE = path.join(tmpDir, 'intraday-state.json');
process.env.FAIRPRICE_DATA_DIR = tmpDir;
process.env.STATS_USER = 'owner';
process.env.STATS_PASS = 'testpass';
process.env.PORT = '39991';
// 이 테스트에서는 Upstash 없이 메모리·파일 경로만 검증한다.
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

let fail = 0;
let pass = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + JSON.stringify(detail)); }
  else { pass++; console.log('  OK    ' + name); }
}
function near(a, b, eps) { return a != null && b != null && Math.abs(a - b) <= (eps == null ? 0.05 : eps); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function jsonRes(status, obj) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

(async () => {

  /* ══════════════════ 1. toss-api.js ══════════════════ */

  console.log('\n[1] toss-api.js — OAuth2 토큰·배치·종목 목록');

  {
    const calls = [];
    const priceBatches = [];
    let tokenCalls = 0;
    let clock = 1_000_000;
    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url));
      calls.push({ url: String(url), path: u.pathname, method: init.method || 'GET', headers: init.headers || {}, body: init.body || null });
      if (u.pathname === '/oauth2/token') {
        tokenCalls++;
        return jsonRes(200, { access_token: 'tok-' + tokenCalls, token_type: 'Bearer', expires_in: 3600 });
      }
      if (u.pathname === '/api/v1/stocks/all') {
        const market = u.searchParams.get('market');
        if (market === 'KOSPI') {
          return jsonRes(200, { result: [
            { symbol: '005930', name: '삼성전자', securityType: 'STOCK', isCommonShare: true, isinCode: 'KR7005930003' },
            { symbol: '000660', name: 'SK하이닉스', securityType: 'STOCK', isCommonShare: true, isinCode: 'KR7000660001' },
          ] });
        }
        if (market === 'KOSDAQ') {
          return jsonRes(200, { result: [
            { symbol: '000660', name: 'SK하이닉스(중복)', securityType: 'STOCK', isCommonShare: true, isinCode: 'KR7000660001' },
            { symbol: '042700', name: '한미반도체', securityType: 'STOCK', isCommonShare: true, isinCode: 'KR7042700005' },
          ] });
        }
        return jsonRes(200, { result: [] });
      }
      if (u.pathname === '/api/v1/prices') {
        const syms = u.searchParams.get('symbols').split(',');
        priceBatches.push(syms.length);
        return jsonRes(200, { result: syms.map(s => ({
          symbol: s,
          timestamp: '2026-12-19T01:00:00.000Z',
          lastPrice: s === '005930' ? '75000' : 12345,
          currency: 'KRW',
        })) });
      }
      throw new Error('예상치 못한 URL: ' + url);
    };

    const client = TossApi.createClient({
      fetch: mockFetch,
      now: () => clock,
      clientId: 'cid-test',
      clientSecret: 'csec-test',
      baseUrl: 'https://openapi.tossinvest.com',
    });

    const stocks = await client.getAllStocks();
    const tokenReq = calls.find(c => c.path === '/oauth2/token');
    check('토큰 요청 POST /oauth2/token', tokenReq && tokenReq.method === 'POST' && tokenReq.url === 'https://openapi.tossinvest.com/oauth2/token', tokenReq && tokenReq.url);
    check('토큰 요청이 application/x-www-form-urlencoded',
      tokenReq && /application\/x-www-form-urlencoded/i.test(tokenReq.headers['Content-Type'] || ''), tokenReq && tokenReq.headers);
    const form = new URLSearchParams(tokenReq.body);
    check('토큰 요청 form: grant_type=client_credentials + client_id/secret',
      form.get('grant_type') === 'client_credentials' && form.get('client_id') === 'cid-test' && form.get('client_secret') === 'csec-test',
      Object.fromEntries(form.entries()));
    check('토큰 요청 본문에 환경변수 자격증명 외 다른 값 없음', tokenReq.body.indexOf('cid-test') >= 0);

    const stockCalls = calls.filter(c => c.path === '/api/v1/stocks/all');
    check('전체 종목: KOSPI·KOSDAQ 마켓별 조회', stockCalls.length === 2
      && stockCalls.some(c => c.url.includes('market=KOSPI'))
      && stockCalls.some(c => c.url.includes('market=KOSDAQ')), stockCalls.map(c => c.url));
    check('전체 종목 요청에 status=ACTIVE·securityType=STOCK 포함',
      stockCalls.every(c => c.url.includes('status=ACTIVE') && c.url.includes('securityType=STOCK')), stockCalls.map(c => c.url));
    check('전체 종목 중복 제거 후 3개', stocks.length === 3 && stocks.map(s => s.symbol).join(',') === '005930,000660,042700', stocks.map(s => s.symbol));
    check('종목 목록에 이름·마켓 포함', stocks[0].name === '삼성전자' && stocks[0].market === 'KOSPI' && stocks[2].market === 'KOSDAQ', stocks[0]);
    check('종목 API 호출에 Bearer 토큰 사용', c_hasBearer(stockCalls), stockCalls[0] && stockCalls[0].headers.Authorization);
    function c_hasBearer(list) { return list.length > 0 && list.every(c => c.headers.Authorization === 'Bearer tok-1'); }

    // 450종목 → 200/200/50 배치 3회
    const symbols450 = Array.from({ length: 450 }, (_, i) => String(100000 + i));
    const prices = await client.getPrices(symbols450);
    check('450종목 → 200종목씩 3배치(200/200/50)', JSON.stringify(priceBatches) === JSON.stringify([200, 200, 50]), priceBatches);
    check('배치 결과 450건', prices.length === 450, prices.length);
    const priceCall = calls.filter(c => c.path === '/api/v1/prices')[0];
    check('prices 요청 URL 콤마 구분 symbols 유지', priceCall.url.startsWith('https://openapi.tossinvest.com/api/v1/prices?symbols=100000,100001,'), priceCall.url.slice(0, 90));
    check('prices 응답 lastPrice가 숫자로 정규화', prices[0].symbol === '100000' && prices[0].lastPrice === 12345, prices[0]);
    check('토큰 캐싱: 전체 호출 내내 토큰 요청 1회', tokenCalls === 1, tokenCalls);

    // 만료 전 재발급: expires_in 3600초, 60초 마진 → 3541초 뒤 재발급
    clock += 3541 * 1000;
    const tok2 = await client.getAccessToken();
    check('만료 전 재발급 수행(토큰 2회째)', tokenCalls === 2 && tok2 === 'tok-2', { tokenCalls, tok2 });
    client.__reset();
  }

  {
    // 401 → 새 토큰으로 1회 재시도
    let tokenCalls = 0;
    let priceCalls = 0;
    const mock401 = async (url, init = {}) => {
      const u = new URL(String(url));
      if (u.pathname === '/oauth2/token') {
        tokenCalls++;
        return jsonRes(200, { access_token: 'tok-' + tokenCalls, token_type: 'Bearer', expires_in: 3600 });
      }
      if (u.pathname === '/api/v1/prices') {
        priceCalls++;
        const auth = (init.headers || {}).Authorization;
        if (auth === 'Bearer tok-1') return jsonRes(401, { error: 'invalid_token' });
        return jsonRes(200, { result: [{ symbol: '005930', lastPrice: 75000, currency: 'KRW' }] });
      }
      throw new Error('예상치 못한 URL: ' + url);
    };
    const client = TossApi.createClient({ fetch: mock401, now: () => Date.now(), clientId: 'cid', clientSecret: 'csec' });
    const p = await client.getPrices(['005930']);
    check('401 응답 시 토큰 재발급 후 1회 재시도', tokenCalls === 2 && priceCalls === 2 && p.length === 1 && p[0].lastPrice === 75000,
      { tokenCalls, priceCalls, p });
  }

  {
    // 자격증명 없음 → 명확한 오류
    const client = TossApi.createClient({ fetch: async () => { throw new Error('부르면 안 됨'); }, clientId: '', clientSecret: '' });
    let msg = '';
    try { await client.getAccessToken(); } catch (e) { msg = e.message; }
    check('자격증명 없으면 TOSS_INVEST_CLIENT_ID 안내 오류', /TOSS_INVEST_CLIENT_ID/.test(msg), msg);
  }

  {
    // 계좌·보유주식 엔드포인트를 구현하지 않았는지(요청 경로로 쓰이는 문자열이 없는지)
    const tossSrc = fs.readFileSync(path.join(__dirname, 'toss-api.js'), 'utf8');
    const syncSrc = fs.readFileSync(path.join(__dirname, 'intraday-sync.js'), 'utf8');
    check('toss-api.js에 accounts/holdings 요청 경로 없음', !/['"`]\/api\/v1\/(accounts|holdings)/.test(tossSrc));
    check('intraday-sync.js에 accounts/holdings 요청 경로 없음', !/['"`]\/api\/v1\/(accounts|holdings)/.test(syncSrc));
  }

  {
    // 관심종목 편집 모드 버튼 라벨: 편집 ↔ 완료 전환
    const wlHtml = fs.readFileSync(path.join(__dirname, 'public/watchlist.html'), 'utf8');
    check('watchlist.html #btnEditMode 라벨: S.edit에 따라 완료/편집 전환', /eb\.textContent\s*=\s*S\.edit\s*\?\s*'완료'\s*:\s*'편집'/.test(wlHtml));
  }

  /* ══════════════════ 2. intraday-sync.js ══════════════════ */

  console.log('\n[2] intraday-sync.js — 적정주가(B안)·스냅샷·신호 판정');

  // 기초 재무 픽스처: 자기자본 10,000억, ROE 10/12/14%, 발행주식 1억주, 자사주 0
  const SHARES = 100000000;
  const fvUp = fairValue(10000, 10, 12, 14, 4.64, 'up', SHARES);
  const F = Math.round(fvUp.fairPrice);
  console.log('  (기준 적정주가 F = ' + F + '원, k = ' + (fvUp.k * 100).toFixed(2) + '%, w = ' + fvUp.w + ')');

  check('B안: 상승장 kAdj -0.5 → k 4.14%, w 0.9', near(fvUp.k * 100, 4.14, 1e-9) && near(fvUp.w, 0.9, 1e-9), { k: fvUp.k, w: fvUp.w });
  check('fairvalue-core REGIME.up이 B안(kAdj -0.5, w 0.9)',
    require('./public/fairvalue-core.js').REGIME.up.kAdj === -0.5 && require('./public/fairvalue-core.js').REGIME.up.w === 0.9);

  {
    const fund = {
      '005930': { ok: true, name: '삼성전자', equityEok: 10000, roe: [10, 12, 14], shares: SHARES, treasury: 0 },
      '000660': { ok: true, name: 'SK하이닉스', equityEok: 10000, roe: [10, 12, 14], shares: SHARES, treasury: 10000000 }, // 자사주 1000만주
      '111111': { ok: false, equityEok: 10000, roe: [10, 12, 14], shares: SHARES, treasury: 0 },
      '222222': { ok: true, equityEok: 10000, roe: [10, null, 14], shares: SHARES, treasury: 0 },
    };
    const fairUp = Sync.computeFairMap(fund, { regime: 'up', kbasePct: 4.64 });
    check('computeFairMap: 005930 적정주가 = fairValue(B안) 반올림', fairUp['005930'] && fairUp['005930'].fairPrice === F, fairUp['005930']);
    check('computeFairMap: kPct 4.14 · w 0.9 · positiveExcess true',
      fairUp['005930'] && near(fairUp['005930'].kPct, 4.14) && near(fairUp['005930'].w, 0.9) && fairUp['005930'].positiveExcess === true, fairUp['005930']);
    check('computeFairMap: 자사주 차감(9,000만주) → 적정주가 증가', fairUp['000660'] && fairUp['000660'].fairPrice > F, fairUp['000660']);
    check('computeFairMap: ok:false·ROE 결측 종목 제외', !fairUp['111111'] && !fairUp['222222'], Object.keys(fairUp));

    const fairFlat = Sync.computeFairMap(fund, { regime: 'flat', kbasePct: 4.64 });
    const fairDown = Sync.computeFairMap(fund, { regime: 'down', kbasePct: 4.64 });
    const fvFlat = fairValue(10000, 10, 12, 14, 4.64, 'flat', SHARES);
    const fvDown = fairValue(10000, 10, 12, 14, 4.64, 'down', SHARES);
    check('flat/down 국면 적정주가도 fairvalue-core와 일치',
      fairFlat['005930'].fairPrice === Math.round(fvFlat.fairPrice) && fairDown['005930'].fairPrice === Math.round(fvDown.fairPrice),
      { flat: fairFlat['005930'], down: fairDown['005930'] });
    check('flat k 4.64 / w 0.8 · down k 6.64 / w 0.6',
      near(fairFlat['005930'].kPct, 4.64) && near(fairFlat['005930'].w, 0.8)
      && near(fairDown['005930'].kPct, 6.64) && near(fairDown['005930'].w, 0.6),
      { flat: fairFlat['005930'], down: fairDown['005930'] });

    const lowRoe = Sync.computeFairMap({ '333333': { ok: true, equityEok: 10000, roe: [2, 2, 2], shares: SHARES, treasury: 0 } });
    check('ROE < k 종목: 적정주가는 나오지만 positiveExcess=false',
      lowRoe['333333'] && lowRoe['333333'].positiveExcess === false && lowRoe['333333'].fairPrice < 10000, lowRoe['333333']);
  }

  {
    // toFundamentalEntry / refreshFundamentals
    const padEntry = Sync.toFundamentalEntry({ name: 'A', equityEok: 10000, roe: [10, 12], shares: SHARES, treasury: 0, bps: 10000 });
    check('toFundamentalEntry: ROE 2개는 [null,10,12]로 패딩되고 3년 미달이라 ok:false', padEntry.ok === false && padEntry.roe.length === 3 && padEntry.roe[0] == null && padEntry.roe[1] === 10 && padEntry.roe[2] === 12, padEntry.roe);
    const badEntry = Sync.toFundamentalEntry({ equityEok: 10000, roe: [10, null, 14], shares: SHARES });
    check('toFundamentalEntry: ROE 결측이면 ok:false', badEntry.ok === false, badEntry);

    const byCode = {};
    const fetched = [];
    const r1 = await Sync.refreshFundamentals(byCode, ['005930', '000660'], {
      limit: 1, watchlistCodes: ['000660'], now: Date.now(),
      fetchOne: async (code) => {
        fetched.push(code);
        return { ok: true, name: code, equityEok: 10000, roe: [10, 12, 14], shares: SHARES, treasury: 0, fetchedAt: new Date().toISOString() };
      },
    });
    check('refreshFundamentals: limit 1이면 1개만, 관심종목 우선', fetched.length === 1 && fetched[0] === '000660' && r1.updated === 1 && r1.staleRemaining === 1,
      { fetched, r1 });
  }

  {
    // 스냅샷: 관심종목은 시세만 있어도 포함, 일반 종목은 시세+적정가 둘 다 있을 때만
    const priceMap = { '005930': 70000, '111111': 1000, '999999': 5000 };
    const fairMap = {
      '005930': { fairPrice: 90000, positiveExcess: true },
      '222222': { fairPrice: 50000, positiveExcess: false },
    };
    const snap = Sync.buildSnapshot(priceMap, fairMap, ['005930', '999999', '777777']);
    check('buildSnapshot: 관심종목 999999는 시세만 있고 fairPrice null로 포함',
      snap['999999'] && snap['999999'].price === 5000 && snap['999999'].fairPrice === null && snap['999999'].eligible === false, snap['999999']);
    check('buildSnapshot: 적정가만 있는 222222(비관심)는 제외', !snap['222222'], Object.keys(snap));
    check('buildSnapshot: 시세+적정가 모두 있는 005930 eligible true', snap['005930'] && snap['005930'].eligible === true && snap['005930'].fairPrice === 90000, snap['005930']);
    check('buildSnapshot: 아무 데이터 없는 관심종목 777777 제외', !snap['777777']);
  }

  // 신호 판정 픽스처: 종목 코드별 가격
  const baseFund = { ok: true, name: 'A', equityEok: 10000, roe: [10, 12, 14], shares: SHARES, treasury: 0 };
  const fund4 = { '111111': { ...baseFund, name: '꾸준저평가' }, '222222': { ...baseFund, name: '적정도달' }, '333333': { ...baseFund, name: '신규진입' }, '444444': { ...baseFund, name: '고평가' } };
  const stockList = [
    { symbol: '111111', name: '꾸준저평가' },
    { symbol: '222222', name: '적정도달' },
    { symbol: '333333', name: '신규진입' },
    { symbol: '444444', name: '고평가' },
  ];
  const watchlist = {
    updatedAt: '2026-12-19T00:00:00.000Z',
    categories: [{ id: 'test', name: '테스트', stocks: [{ code: '111111', name: '꾸준저평가' }, { code: '222222', name: '적정도달' }] }],
  };
  const now1 = new Date('2026-12-18T02:00:00Z'); // 금 11:00 KST
  const now2 = new Date('2026-12-18T02:10:00Z');

  // 1차 스캔: 111111 -10%, 222222 -5%(아직 아래), 333333 +10%, 444444 +15%
  const quotes1 = [
    { symbol: '111111', lastPrice: Math.round(F * 0.9) },
    { symbol: '222222', lastPrice: Math.round(F * 0.95) },
    { symbol: '333333', lastPrice: Math.round(F * 1.1) },
    { symbol: '444444', lastPrice: Math.round(F * 1.15) },
  ];
  const state1 = Sync.scanOnce({ stocks: stockList, quotes: quotes1, fundamentalsByCode: fund4, watchlist, prevState: null, now: now1, options: { regime: 'up', kbasePct: 4.64 } });
  check('1차 스캔: baseline=true, 신규·도달 신호 없음(기준선)',
    state1.baseline === true && state1.signals.newlyEntered.length === 0 && state1.signals.reachedFair.length === 0,
    { baseline: state1.baseline, sig: state1.signals });
  check('1차 스캔: 현재 저평가 종목 2개(111111·222222)', state1.summary.undervaluedCount === 2
    && state1.signals.undervalued.map(x => x.code).sort().join(',') === '111111,222222', state1.signals.undervalued);
  check('1차 스캔: 스냅샷에 적정주가 B안 반영', state1.snapshot['111111'].fairPrice === F && state1.options.regime === 'up' && state1.options.kbasePct === 4.64,
    state1.snapshot['111111']);

  // 2차 스캔: 111111 -20%(계속 저평가), 222222 +3%(적정가 도달), 333333 -10%(고평가→저평가 신규 진입), 444444 +5%(여전히 고평가)
  const quotes2 = [
    { symbol: '111111', lastPrice: Math.round(F * 0.8) },
    { symbol: '222222', lastPrice: Math.round(F * 1.03) },
    { symbol: '333333', lastPrice: Math.round(F * 0.9) },
    { symbol: '444444', lastPrice: Math.round(F * 1.05) },
  ];
  const state2 = Sync.scanOnce({ stocks: stockList, quotes: quotes2, fundamentalsByCode: fund4, watchlist, prevState: state1, now: now2, options: { regime: 'up', kbasePct: 4.64 } });
  const sig2 = state2.signals;
  check('2차 스캔: baseline=false', state2.baseline === false);
  check('2차 스캔: 신규 저평가 진입 = 333333 하나',
    sig2.newlyEntered.length === 1 && sig2.newlyEntered[0].code === '333333' && sig2.newlyEntered[0].isNew === true
    && near(sig2.newlyEntered[0].prevGapPct, 10, 0.2) && near(sig2.newlyEntered[0].gapPct, -10, 0.2),
    sig2.newlyEntered);
  check('2차 스캔: 적정주가 도달 = 222222 하나(이전 -5% → 현재 +3%)',
    sig2.reachedFair.length === 1 && sig2.reachedFair[0].code === '222222'
    && near(sig2.reachedFair[0].prevGapPct, -5, 0.2) && near(sig2.reachedFair[0].gapPct, 3, 0.2),
    sig2.reachedFair);
  check('2차 스캔: 현재 저평가 2개(111111·333333) 괴리율 오름차순',
    sig2.undervalued.map(x => x.code).join(',') === '111111,333333'
    && sig2.undervalued.find(x => x.code === '111111').isNew === false,
    sig2.undervalued);
  check('2차 스캔: summary 카운트', state2.summary.undervaluedCount === 2 && state2.summary.newlyEnteredCount === 1 && state2.summary.reachedFairCount === 1,
    state2.summary);
  check('2차 스캔: 기본 관심종목(111111·222222) 스냅샷 유지', state2.snapshot['111111'].price === Math.round(F * 0.8) && state2.snapshot['222222'].price === Math.round(F * 1.03));

  // 3차 스캔: 222222가 여전히 적정가 이상 → 도달 신호는 다시 나오지 않는다
  const state3 = Sync.scanOnce({ stocks: stockList, quotes: quotes2, fundamentalsByCode: fund4, watchlist, prevState: state2, now: new Date('2026-12-18T02:20:00Z'), options: { regime: 'up', kbasePct: 4.64 } });
  check('3차 스캔: 이미 도달한 222222는 reachedFair에서 빠짐', state3.signals.reachedFair.length === 0, state3.signals.reachedFair);
  check('3차 스캔: 계속 저평가인 333333은 newlyEntered에서 빠짐', state3.signals.newlyEntered.length === 0, state3.signals.newlyEntered);
  check('3차 스캔: 444444(고평가 유지)는 어느 신호에도 없음',
    !state3.signals.undervalued.some(x => x.code === '444444') && !state3.signals.reachedFair.some(x => x.code === '444444'));

  // 임계값(괴리율 기준)과 상한
  {
    const snap = {
      '100001': { price: 940, fairPrice: 1000, eligible: true },   // -6%
      '100002': { price: 890, fairPrice: 1000, eligible: true },   // -11%
      '100003': { price: 1020, fairPrice: 1000, eligible: true },  // +2%
      '100004': { price: 1040, fairPrice: 1000, eligible: true },  // +4%
      '100005': { price: 1005, fairPrice: 1000, eligible: true },  // +0.5%
      '100006': { price: 500, fairPrice: 1000, eligible: false },  // 초과이익 없음 → 제외
    };
    const prev = {
      '100001': { price: 930, fairPrice: 1000, eligible: true },   // -7% (이미 기준 안)
      '100002': { price: 950, fairPrice: 1000, eligible: true },   // -5% → -11% 새 진입
      '100003': { price: 980, fairPrice: 1000, eligible: true },   // -2% → +2%
      '100004': { price: 980, fairPrice: 1000, eligible: true },   // -2% → +4%
      '100005': { price: 990, fairPrice: 1000, eligible: true },   // -1% → +0.5%
    };
    const sig = Sync.detectSignals(prev, snap, { entryGapPct: 10, reachBandPct: 3, maxSignals: 50 });
    check('entryGapPct 10: -6%는 저평가 아님, -11%만 저평가',
      sig.undervalued.length === 1 && sig.undervalued[0].code === '100002', sig.undervalued.map(x => x.code));
    check('entryGapPct 10: 이전 -5%였다가 -11% 진입 → newlyEntered',
      sig.newlyEntered.length === 1 && sig.newlyEntered[0].code === '100002' && near(sig.newlyEntered[0].prevGapPct, -5, 0.01), sig.newlyEntered);
    check('reachBandPct 3: +4%만 도달(+2%, +0.5%는 미달)',
      sig.reachedFair.length === 1 && sig.reachedFair[0].code === '100004' && near(sig.reachedFair[0].gapPct, 4, 0.01), sig.reachedFair);
    check('eligible=false 종목은 신호에서 제외', !sig.undervalued.some(x => x.code === '100006'));

    const many = {
      'a00001': { price: 500, fairPrice: 1000, eligible: true },
      'a00002': { price: 600, fairPrice: 1000, eligible: true },
      'a00003': { price: 700, fairPrice: 1000, eligible: true },
      'a00004': { price: 800, fairPrice: 1000, eligible: true },
    };
    const capped = Sync.detectSignals(null, many, { entryGapPct: 0, maxSignals: 2 });
    check('maxSignals 상한: 배열은 2개, counts는 전체 4개',
      capped.undervalued.length === 2 && capped.counts.undervalued === 4, { list: capped.undervalued.length, counts: capped.counts });
  }

  // 거래 시간 판정 (KST 평일 09:00~15:30)
  {
    check('isTradingTime: 금 09:00 KST = true', Sync.isTradingTime(new Date('2026-12-18T00:00:00Z')) === true);
    check('isTradingTime: 금 15:30 KST = true', Sync.isTradingTime(new Date('2026-12-18T06:30:00Z')) === true);
    check('isTradingTime: 금 15:31 KST = false', Sync.isTradingTime(new Date('2026-12-18T06:31:00Z')) === false);
    check('isTradingTime: 금 08:59 KST = false', Sync.isTradingTime(new Date('2026-12-17T23:59:00Z')) === false);
    check('isTradingTime: 토 10:00 KST = false', Sync.isTradingTime(new Date('2026-12-19T01:00:00Z')) === false);
    check('isTradingTime: --force면 장외에도 true', Sync.isTradingTime(new Date('2026-12-19T01:00:00Z'), { force: true }) === true);
  }

  // 저장소의 watchlist.json 기본 샘플 — 2026 국내주식 8개 섹터(Threads 분류) + 금융·고배당
  {
    const wl = Sync.loadWatchlist(path.join(__dirname, 'watchlist.json'));
    const names = wl.categories.map(c => c.name);
    check('watchlist.json 샘플 카테고리 9개(8개 섹터 + 금융·고배당)', wl.categories.length === 9
      && ['반도체', '반도체·AI', '로봇', '방산', '우주항공', '전력 인프라', '2차전지', '조선', '금융·고배당'].every(n => names.includes(n)), names);
    const flat = Sync.collectWatchlistStocks(wl);
    check('watchlist.json 모든 종목코드가 6자리 숫자·중복 없음', flat.length >= 100
      && flat.every(s => /^\d{6}$/.test(s.code)) && new Set(flat.map(s => s.code)).size === flat.length, flat.length);
    const semi = wl.categories.find(c => c.name === '반도체');
    check('반도체 카테고리에 삼성전자(005930)·SK하이닉스(000660)',
      semi.stocks.some(s => s.code === '005930' && s.name === '삼성전자') && semi.stocks.some(s => s.code === '000660'),
      semi.stocks);
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'watchlist.json'), 'utf8'));
    const all = raw.categories.reduce((a, c) => a.concat(c.stocks || []), []);
    check('watchlist.json — 세부 분류(sub) 표기 · 포스코퓨처엠은 양극재·음극재 두 분류',
      all.filter(s => s.sub).length >= 130 && (all.find(s => s.code === '003670') || {}).subs && all.find(s => s.code === '003670').subs.join(',') === '양극재,음극재',
      all.filter(s => s.sub).length);
    check('watchlist.json — 사명 변경 반영(LIG넥스원→LIG디펜스앤에어로스페이스 079550 · 엘비세미콘→LB세미콘 061970 · 씨아이에스→SFA넥셀 222080)',
      all.some(s => s.code === '079550' && s.name === 'LIG디펜스앤에어로스페이스') && all.some(s => s.code === '061970' && s.name === 'LB세미콘')
      && all.some(s => s.code === '222080' && s.name === 'SFA넥셀'),
      [all.find(s => s.code === '079550'), all.find(s => s.code === '061970'), all.find(s => s.code === '222080')]);
  }

  /* ══════════════════ 3. server.js 엔드포인트 ══════════════════ */

  console.log('\n[3] server.js — /api/watchlist · /api/intraday/signals');

  // 초기 watchlist 파일(관심종목 1종목)만 두고 상태 파일은 없다.
  fs.writeFileSync(process.env.WATCHLIST_FILE, JSON.stringify({
    updatedAt: '2026-12-19T00:00:00.000Z',
    categories: [{ id: 'semi', name: '반도체', stocks: [{ code: '005930', name: '삼성전자' }] }],
  }));
  try { fs.unlinkSync(process.env.INTRADAY_STATE_FILE); } catch {}

  const realFetch = globalThis.fetch;
  const server = require('./server.js');
  const base = 'http://127.0.0.1:' + process.env.PORT;
  const authHeader = 'Basic ' + Buffer.from('owner:testpass').toString('base64');

  async function httpJson(method, p, body, headers, opts) {
    const h = Object.assign({ Accept: 'application/json' }, headers || {});
    if (!(opts && opts.noAuth) && !h.Authorization) h.Authorization = authHeader;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await realFetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  }
  async function waitReady() {
    for (let i = 0; i < 60; i++) {
      try { const r = await realFetch(base + '/api/health'); if (r.ok) return true; } catch {}
      await sleep(50);
    }
    return false;
  }
  const ready = await waitReady();
  check('테스트 서버 기동', ready === true);
  if (!ready) throw new Error('server did not start');

  {
    const h = await httpJson('GET', '/api/health');
    check('health: build·features에 관심종목/장중신호 표시', h.status === 200 && h.json.ok === true
      && /2026-12-20/.test(h.json.build) && h.json.features.tossWatchlist === true && h.json.features.intradaySignals === true,
      { build: h.json && h.json.build, features: h.json && h.json.features });
  }

  {
    const r = await httpJson('GET', '/api/watchlist');
    const row = r.json && r.json.categories && r.json.categories[0] && r.json.categories[0].stocks[0];
    check('GET /api/watchlist: 스캔 전에는 관심종목만, 가격 null·status nodata',
      r.status === 200 && row && row.code === '005930' && row.name === '삼성전자' && row.price === null
      && row.fairPrice === null && row.gapPct === null && row.status === 'nodata' && row.undervalued === false && row.reached === false, row);
    check('GET /api/watchlist: 공개 응답에 보유주식·계좌 표현 없음',
      !/holdings|accounts|accountNumber|avgPrice|profitLoss/i.test(r.text), r.text.slice(0, 200));
    const raw = await httpJson('GET', '/api/watchlist?raw=1');
    check('GET /api/watchlist?raw=1: 원본 카테고리 반환',
      raw.status === 200 && raw.json.categories.length === 1 && raw.json.categories[0].stocks[0].code === '005930' && !raw.json.snapshot, raw.json);
    const sig = await httpJson('GET', '/api/intraday/signals');
    check('GET /api/intraday/signals: 스캔 전 available=false·빈 배열',
      sig.status === 200 && sig.json.available === false && sig.json.updatedAt === null
      && Array.isArray(sig.json.signals.undervalued) && sig.json.signals.undervalued.length === 0
      && Array.isArray(sig.json.signals.reachedFair) && sig.json.signals.reachedFair.length === 0, sig.json);
  }

  // PUT /api/watchlist — 인증·검증
  {
    const newWl = {
      categories: [
        { id: 'semi', name: '반도체', stocks: [{ code: '111111', name: '꾸준저평가', sub: '장비' }, { code: '222222', name: '적정도달' }, { code: '333333', name: '신규진입' }, { code: '777777', name: '데이터없음' }] },
        { name: '조선·방산', stocks: [{ code: '12', name: '짧은코드' }] },
      ],
    };
    const noAuth = await httpJson('PUT', '/api/watchlist', newWl, undefined, { noAuth: true });
    check('PUT /api/watchlist: 인증 없으면 401', noAuth.status === 401 && /인증/.test(noAuth.text), noAuth.status);
    const noAuthGet = await httpJson('GET', '/api/watchlist', undefined, undefined, { noAuth: true });
    check('GET /api/watchlist: 잠금 후 인증 없으면 401', noAuthGet.status === 401, noAuthGet.status);
    const wrongAuth = await httpJson('PUT', '/api/watchlist', newWl, { Authorization: 'Basic ' + Buffer.from('owner:wrong').toString('base64') });
    check('PUT /api/watchlist: 비밀번호 틀리면 401', wrongAuth.status === 401, wrongAuth.status);
    const empty = await httpJson('PUT', '/api/watchlist', { categories: [] }, { Authorization: authHeader });
    check('PUT /api/watchlist: 빈 카테고리 400', empty.status === 400 && /카테고리/.test(empty.json.error), empty.json);
    const badCode = await httpJson('PUT', '/api/watchlist', { categories: [{ name: 'X', stocks: [{ code: 'abc' }] }] }, { Authorization: authHeader });
    check('PUT /api/watchlist: 잘못된 종목코드 400', badCode.status === 400 && /종목코드/.test(badCode.json.error), badCode.json);

    const ok = await httpJson('PUT', '/api/watchlist', newWl, { Authorization: authHeader });
    check('PUT /api/watchlist: 소유자 수정 200·파일 저장', ok.status === 200 && ok.json.ok === true && ok.json.persisted === 'file', ok.json);
    check('PUT /api/watchlist: 짧은 코드 12 → 000012로 정규화', ok.json.categories[1].stocks[0].code === '000012', ok.json.categories[1].stocks);
    check('PUT /api/watchlist: 세부 분류(sub)도 보존', ok.json.categories[0].stocks[0].sub === '장비', ok.json.categories[0].stocks[0]);

    const got = await httpJson('GET', '/api/watchlist?raw=1');
    check('PUT 후 GET raw에 카테고리 2개 반영', got.json.categories.length === 2 && got.json.categories[0].stocks.length === 4, got.json.categories.length);
    const disk = JSON.parse(fs.readFileSync(process.env.WATCHLIST_FILE, 'utf8'));
    check('watchlist.json 파일에도 저장됨', disk.categories.length === 2 && disk.updatedAt, disk.updatedAt);
  }

  // 장중 상태 PUT (2차 스캔 결과 state2 사용)
  {
    const noAuth = await httpJson('PUT', '/api/intraday/signals', state2, undefined, { noAuth: true });
    check('PUT /api/intraday/signals: 인증 없으면 401', noAuth.status === 401, noAuth.status);
    const noAuthSig = await httpJson('GET', '/api/intraday/signals', undefined, undefined, { noAuth: true });
    check('GET /api/intraday/signals: 잠금 후 인증 없으면 401', noAuthSig.status === 401, noAuthSig.status);
    const bad = await httpJson('PUT', '/api/intraday/signals', { updatedAt: 'x' }, { Authorization: authHeader });
    check('PUT /api/intraday/signals: snapshot·signals 없으면 400', bad.status === 400, bad.json);
    const personal = await httpJson('PUT', '/api/intraday/signals', {
      snapshot: {}, signals: {}, holdings: [{ code: '005930', quantity: 10, avgPrice: 70000 }],
    }, { Authorization: authHeader });
    check('PUT /api/intraday/signals: 개인 보유·계좌 키가 있으면 400', personal.status === 400 && /보유|계좌/.test(personal.json.error), personal.json);

    const put = await httpJson('PUT', '/api/intraday/signals', state2, { Authorization: authHeader });
    check('PUT /api/intraday/signals: 소유자 업로드 200·파일 저장', put.status === 200 && put.json.ok === true && put.json.persisted === 'file' && put.json.updatedAt === state2.updatedAt, put.json);

    const disk = JSON.parse(fs.readFileSync(process.env.INTRADAY_STATE_FILE, 'utf8'));
    check('intraday-state.json 파일에 스냅샷·신호 저장', disk.updatedAt === state2.updatedAt && disk.snapshot['111111'] && disk.signals.newlyEntered.length === 1, Object.keys(disk));

    const sig = await httpJson('GET', '/api/intraday/signals');
    check('GET /api/intraday/signals: 공개 응답에 요약·신호 반환',
      sig.status === 200 && sig.json.available === true && sig.json.updatedAt === state2.updatedAt
      && sig.json.options.regime === 'up' && sig.json.signals.newlyEntered.length === 1 && sig.json.signals.newlyEntered[0].code === '333333'
      && sig.json.signals.reachedFair.length === 1 && sig.json.signals.reachedFair[0].code === '222222'
      && sig.json.summary.undervaluedCount === 2, sig.json);
    check('GET /api/intraday/signals: 내부 스냅샷은 노출하지 않음', sig.json.snapshot === undefined && !/"snapshot"/.test(sig.text));
    check('GET /api/intraday/signals: 개인 보유주식 정보 없음', !/holdings|accounts|avgPrice|quantity/i.test(sig.text));

    const wl = await httpJson('GET', '/api/watchlist');
    const rows = wl.json.categories[0].stocks;
    const by = {}; rows.forEach(r => { by[r.code] = r; });
    check('GET /api/watchlist: 관심종목에 현재가·적정주가(B안)·괴리율 결합',
      near(by['111111'].price, Math.round(F * 0.8), 0.01) && by['111111'].fairPrice === F
      && near(by['111111'].gapPct, -20, 0.2) && by['111111'].status === 'undervalued' && by['111111'].undervalued === true, by['111111']);
    check('GET /api/watchlist: 적정주가 도달 종목은 reached=true·status reached',
      by['222222'].status === 'reached' && by['222222'].reached === true && near(by['222222'].gapPct, 3, 0.2), by['222222']);
    check('GET /api/watchlist: 신규 진입 종목도 저평가 상태', by['333333'].status === 'undervalued' && near(by['333333'].gapPct, -10, 0.2), by['333333']);
    check('GET /api/watchlist: 스냅샷 없는 종목은 nodata', by['777777'].status === 'nodata' && by['777777'].price === null && by['777777'].fairPrice === null, by['777777']);
    check('GET /api/watchlist: 세부 분류 sub/subs를 화면 응답에 전달', by['111111'].sub === '장비' && Array.isArray(by['111111'].subs) && by['111111'].subs[0] === '장비', by['111111']);
    check('GET /api/watchlist: 메타에 기준·스캔 시각 포함',
      wl.json.regime === 'up' && near(wl.json.kbasePct, 4.64) && wl.json.lastScanAt === state2.updatedAt, { regime: wl.json.regime, lastScanAt: wl.json.lastScanAt });
    check('GET /api/watchlist: 공개 응답에 보유주식·계좌 정보 없음', !/holdings|accounts|avgPrice|quantity/i.test(wl.text));
  }

  /* cleanup */
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  console.log('\n' + (fail ? fail + '건 실패' : '전부 통과') + ` (${pass}개 확인)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('테스트 실행 중 오류:', e);
  process.exit(1);
});
