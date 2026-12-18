/**
 * 토스증권 Open API 클라이언트 — 시세 조회 전용
 *
 * 공식 문서: https://developers.tossinvest.com/docs
 *   POST /oauth2/token                  OAuth2 client_credentials 액세스 토큰 발급
 *   GET  /api/v1/stocks/all?market=...  마켓별 전체 종목 목록 (KOSPI / KOSDAQ …)
 *   GET  /api/v1/prices?symbols=...     현재가 조회 (콤마 구분, 최대 200종목)
 *
 * 계좌(/api/v1/accounts)·보유주식(/api/v1/holdings) 엔드포인트는 의도적으로 구현하지 않았다.
 * 이 사이트는 공개용이며 개인 보유주식 정보를 다루지 않는다.
 *
 * 자격증명은 환경변수에서만 읽는다 — 코드·저장소에 시크릿을 적지 않는다.
 *   TOSS_INVEST_CLIENT_ID
 *   TOSS_INVEST_CLIENT_SECRET
 *   TOSS_API_BASE (선택, 기본 https://openapi.tossinvest.com)
 */
'use strict';

const DEFAULT_BASE_URL = 'https://openapi.tossinvest.com';
const PRICE_BATCH_SIZE = 200;
// 토큰 만료 직전에 미리 재발급한다. expires_in이 짧으면(테스트 등) 그 10%만 남긴다.
const TOKEN_SAFETY_MARGIN_MS = 60 * 1000;

function cleanEnv(raw) {
  if (!raw) return raw;
  let v = String(raw).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

function snippet(text) {
  return String(text || '').replace(/\s+/g, ' ').slice(0, 200);
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * 클라이언트 공장. 테스트에서 fetch/now/자격증명을 갈아끼울 수 있게 분리했다.
 */
function createClient(opts = {}) {
  const baseUrl = String(opts.baseUrl || cleanEnv(process.env.TOSS_API_BASE) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const fetchImpl = opts.fetch || ((...args) => globalThis.fetch(...args));
  const now = opts.now || (() => Date.now());

  const getCreds = () => ({
    clientId: cleanEnv(opts.clientId != null ? opts.clientId : process.env.TOSS_INVEST_CLIENT_ID),
    clientSecret: cleanEnv(opts.clientSecret != null ? opts.clientSecret : process.env.TOSS_INVEST_CLIENT_SECRET),
  });

  // client 당 유효한 access token은 1개뿐이라(재발급하면 이전 토큰이 즉시 무효),
  // 만료 전까지는 같은 토큰을 재사용하고 동시 요청은 하나의 발급 약속으로 합친다.
  let tokenCache = null;   // { accessToken, expiresAt }
  let tokenPromise = null;

  async function issueToken() {
    const { clientId, clientSecret } = getCreds();
    if (!clientId || !clientSecret) {
      throw new Error('토스증권 Open API 자격증명이 없습니다. 환경변수 TOSS_INVEST_CLIENT_ID / TOSS_INVEST_CLIENT_SECRET을 설정하십시오.');
    }
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }).toString();

    const res = await fetchImpl(`${baseUrl}/oauth2/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`토스증권 토큰 발급 실패 (HTTP ${res.status}): ${snippet(text)}`);
    }
    let j;
    try { j = JSON.parse(text); } catch { throw new Error('토스증권 토큰 응답이 JSON이 아닙니다: ' + snippet(text)); }
    if (!j || !j.access_token) throw new Error('토스증권 토큰 응답에 access_token이 없습니다.');

    const expiresInSec = Number(j.expires_in) > 0 ? Number(j.expires_in) : 3600;
    const ttlMs = expiresInSec * 1000;
    const marginMs = Math.min(TOKEN_SAFETY_MARGIN_MS, Math.floor(ttlMs * 0.1));
    tokenCache = { accessToken: j.access_token, expiresAt: now() + ttlMs - marginMs };
    return tokenCache.accessToken;
  }

  async function getAccessToken({ force = false } = {}) {
    if (!force && tokenCache && now() < tokenCache.expiresAt) return tokenCache.accessToken;
    if (!tokenPromise) {
      tokenPromise = issueToken().finally(() => { tokenPromise = null; });
    }
    return tokenPromise;
  }

  async function apiGet(path, { retryOn401 = true } = {}) {
    const token = await getAccessToken();
    const res = await fetchImpl(`${baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (res.status === 401 && retryOn401) {
      // 토큰이 중간에 무효화됐을 때(재발급·만료) 한 번만 새 토큰으로 다시 시도한다.
      await getAccessToken({ force: true });
      return apiGet(path, { retryOn401: false });
    }
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`토스증권 API 오류 (HTTP ${res.status}) ${path.split('?')[0]}: ${snippet(text)}`);
    }
    let j;
    try { j = JSON.parse(text); } catch { throw new Error('토스증권 API 응답이 JSON이 아닙니다: ' + snippet(text)); }
    // 공통 envelope { result: ... }
    return j && j.result !== undefined ? j.result : j;
  }

  /** 마켓별 전체 종목 목록. market: KOSPI | KOSDAQ | KR_ETC … */
  async function listStocks({ market, status = 'ACTIVE', securityType, commonShare } = {}) {
    if (!market) throw new Error('market은 필수입니다 (예: KOSPI, KOSDAQ).');
    const qs = new URLSearchParams({ market });
    if (status) qs.set('status', status);
    if (securityType) qs.set('securityType', securityType);
    if (commonShare === true || commonShare === false) qs.set('commonShare', String(commonShare));

    const result = await apiGet(`/api/v1/stocks/all?${qs.toString()}`);
    const arr = Array.isArray(result) ? result : (result && Array.isArray(result.stocks) ? result.stocks : []);
    return arr
      .filter(x => x && x.symbol)
      .map(x => ({
        symbol: String(x.symbol),
        name: x.name ? String(x.name) : String(x.symbol),
        securityType: x.securityType || null,
        isCommonShare: x.isCommonShare != null ? !!x.isCommonShare : null,
        isinCode: x.isinCode || null,
      }));
  }

  /** 국내(코스피+코스닥) 등 여러 마켓의 전체 종목을 합쳐 중복을 제거한다. */
  async function getAllStocks({ markets = ['KOSPI', 'KOSDAQ'], status = 'ACTIVE', securityType = 'STOCK', commonShare } = {}) {
    const seen = new Set();
    const out = [];
    for (const market of markets) {
      const list = await listStocks({ market, status, securityType, commonShare });
      for (const s of list) {
        if (seen.has(s.symbol)) continue;
        seen.add(s.symbol);
        out.push({ ...s, market });
      }
    }
    return out;
  }

  /**
   * 현재가 조회. 심볼이 많으면 200개씩 잘라 순서대로 호출한다.
   * 반환: [{ symbol, lastPrice, currency, timestamp }] (lastPrice는 숫자)
   */
  async function getPrices(symbols) {
    const list = Array.isArray(symbols)
      ? symbols.map(String).map(s => s.trim()).filter(Boolean)
      : String(symbols || '').split(',').map(s => s.trim()).filter(Boolean);
    const unique = [...new Set(list)];
    const out = [];
    for (const batch of chunk(unique, PRICE_BATCH_SIZE)) {
      // 콤마는 그대로 두고(문서 예시 005930,000660) 심볼만 인코딩한다.
      const qs = 'symbols=' + batch.map(encodeURIComponent).join(',');
      const result = await apiGet(`/api/v1/prices?${qs}`);
      const arr = Array.isArray(result) ? result : (result && Array.isArray(result.prices) ? result.prices : []);
      for (const p of arr) {
        if (!p || !p.symbol) continue;
        const price = Number(p.lastPrice);
        if (!Number.isFinite(price)) continue;
        out.push({
          symbol: String(p.symbol),
          lastPrice: price,
          currency: p.currency || null,
          timestamp: p.timestamp || null,
        });
      }
    }
    return out;
  }

  return {
    baseUrl,
    getAccessToken,
    listStocks,
    getAllStocks,
    getPrices,
    __reset() { tokenCache = null; tokenPromise = null; },
  };
}

const defaultClient = createClient();

module.exports = {
  DEFAULT_BASE_URL,
  PRICE_BATCH_SIZE,
  createClient,
  getAccessToken: (opts) => defaultClient.getAccessToken(opts),
  listStocks: (opts) => defaultClient.listStocks(opts),
  getAllStocks: (opts) => defaultClient.getAllStocks(opts),
  getPrices: (symbols) => defaultClient.getPrices(symbols),
  __resetTokenCache: () => defaultClient.__reset(),
};
