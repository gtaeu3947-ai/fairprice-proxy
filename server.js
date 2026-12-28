/**
 * fairprice-proxy — 상황별 적정주가 계산기용 데이터 프록시
 *
 * 브라우저는 네이버 금융·FnGuide를 직접 호출할 수 없습니다(CORS).
 * 이 서버가 대신 페이지를 받아 파싱한 뒤 JSON으로 넘겨줍니다.
 *
 * 2026-12-21부터 전체 사이트(모든 화면·API)는 소유자 인증(fp_session 30일 서명 쿠키 또는 Basic Auth)이 필요하다.
 * 인증 없이 여는 것은 GET /api/health · /login · /login.html · /logout 과 /login 화면 자산(terminal-shell.css/js)뿐이다.
 *
 * 엔드포인트
 *   GET /api/health                   배포 확인·슬립 방지 핑 (유일하게 공개인 API, 비밀값 없음)
 *   GET /api/search?q=삼성전자        종목명 → 종목코드
 *   GET /api/stock/005930             계산기에 필요한 값 일괄 수집
 *   GET /api/raw/005930?src=fnguide   원본 HTML (파싱이 깨졌을 때 확인용)
 *   GET /stats                        방문자 통계 (Basic Auth, 소유자 전용)
 *   GET /screener.html, /api/screen   저평가·수급 스크리너 (Basic Auth, 소유자 전용)
 *   GET /api/watchlist                카테고리별 관심종목 + 장중 현재가·적정주가(B안)·괴리율 (공개)
 *   PUT /api/watchlist                관심종목 수정 (Basic Auth, 소유자 전용)
 *   GET /api/intraday/signals         전 종목 장중 스캔 신호 (공개, 개인 보유주식 정보 없음)
 *   PUT /api/intraday/signals         장중 스캔 상태 업로드 (Basic Auth, Lightsail 크론 전용)
 *   GET /optimal.html, /api/optimal-signals  종합 최적화 모델 (가치·수급·파동·Squeeze·추세, 공개 15분 캐시)
 *   GET /api/optimal-track   종합 4/5 이상 실전 성과 추적(포워드 테스트 · Redis/로컬 JSON · 벤치마크 KODEX200·나스닥100)
 *   GET /jelly.html, /api/jelly-plan?period=recent1y|prev1y|2y  젤리 100만 원 전략 — 기간별 실데이터 백테스트·다음 거래일 후보 (공개 20분 캐시)
 *   GET /api/chart/:code?tf=1m..60m   분봉 차트 — data/minute-archive 누적 분봉 + 네이버 최신 분봉 병합
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const cheerio = require('cheerio');
const iconv = require('iconv-lite');
const crypto = require('crypto');
const { fairValue, gapPct } = require('./public/fairvalue-core.js');
const MC = require('./public/momentum-core.js');
const US = require('./us-market.js');
const BT = require('./backtest.js');
const CompositeSignal = require('./composite-signal.js');
const JellyStrategy = require('./jelly-strategy.js');
const DualMomentum = require('./dual-momentum.js');
const MinuteArchive = require('./minute-archive.js');

const app = express();
const PORT = process.env.PORT || 3000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

app.set('trust proxy', true);   // Render는 프록시 뒤에 있어, 이게 있어야 req.ip가 실제 접속자 IP를 가리킴

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  next();
});

// PUT /api/watchlist, PUT /api/intraday/signals의 JSON 본문 파싱 (장중 상태 스냅샷 포함 최대 2MB)
app.use(express.json({ limit: '2mb' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON 본문을 해석하지 못했습니다.' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: '요청 본문이 너무 큽니다(2MB 초과).' });
  return next(err);
});

app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html')) {
    recordVisit(req).catch(() => {});
  }
  next();
});

// screener.html은 스크래핑 요청량이 훨씬 커서(수백 건) /stats와 같은 계정으로 막아둔다.
// express.static보다 먼저 등록해야 이 라우트가 우선한다.
app.get('/screener.html', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'screener.html'));
});

// 모멘텀 스크리너는 종목당 일봉 120일치를 받아오므로 요청량이 더 크다 — 같은 계정으로 막는다.
app.get('/momentum.html', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'momentum.html'));
});

app.get('/backtest.html', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'backtest.html'));
});

app.get('/us-momentum.html', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'us-momentum.html'));
});

// 고밀도 다크 터미널 뷰. 2026-12-21부터 전체 사이트가 소유자 인증 뒤에 있다.
app.get('/terminal.html', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'terminal.html'));
});

// 종합 최적화 모델 — S-RIM 가치 + 수급·파동·Squeeze·추세 전환을 하나의 점수로 보는 화면(소유자 전용).
app.get('/optimal.html', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'optimal.html'));
});

// 젤리 탭 — 100만 원 가상 모의투자(페이퍼 트레이딩) + 최근 1년 실제 일봉 백테스트 + 다음 거래일 후보.
// 읽기 전용 화면(소유자 전용)이다. 실제 주문 API는 호출하지 않는다.
app.get('/jelly.html', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'jelly.html'));
});

// 듀얼모멘텀 탭 — 글로벌 듀얼 모멘텀 적립식 10년 시뮬레이션 + 오늘의 매수 가이드 + 여윳돈 계산기.
// 읽기 전용 화면(소유자 전용)이다. 실제 주문 API는 호출하지 않는다.
app.get('/dual-momentum.html', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'dual-momentum.html'));
});

// 시작 화면(/)은 터미널을 바로 연다. 302 리다이렉트 대신 직접 sendFile해서
// 주소창의 쿼리스트링(?code=005930)이 그대로 유지되고 클라이언트 스크립트가 읽는다.
// 기존 적정주가 계산기 화면은 /index.html 경로와 상단 '계산기' 탭에서 그대로 동작한다.
// 방문자 카운터(recordVisit)는 위 미들웨어에서 / 와 /index.html 모두 집계한다.
app.get('/', checkStatsAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'terminal.html'));
});

/* ───────────────────────── 터미널 로그인 (소유자 전용 페이지) ─────────────────────────
 * 기존 Basic Auth(크론·API 호출)는 그대로 두고, 브라우저 페이지 요청만
 * /login의 터미널 스타일 로그인 화면에서 30일짜리 서명 쿠키(fp_session)를 받아 들어온다.
 * 쿠키 서명 키는 STATS_USER·STATS_PASS에서 유도하므로 추가 환경변수가 없고,
 * Render가 재시작·슬립해도(같은 계정 값이면) 쿠키가 유지된다.
 */
const LOGIN_TEMPLATE_FILE = path.join(__dirname, 'public', 'login.html');

function renderLoginPage(req, res, opts) {
  const next = safeNext(opts && opts.next);
  const err = opts && opts.error
    ? '<div class="err login-err" role="alert">아이디 또는 비밀번호가 올바르지 않습니다. 다시 입력해 주세요.</div>'
    : '';
  let html;
  try {
    html = fs.readFileSync(LOGIN_TEMPLATE_FILE, 'utf8');
  } catch (e) {
    return res.status(500).type('text/plain').send('로그인 화면을 불러오지 못했습니다.');
  }
  html = html.split('{{NEXT}}').join(escapeHtmlAttr(next))
             .split('{{NEXT_LABEL}}').join(escapeHtmlText(next))
             .split('{{ERROR}}').join(err);
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.type('html').send(html);
}

app.get('/login', (req, res) => {
  const cookie = parseCookies(req)[FP_SESSION_COOKIE];
  const next = safeNext(req.query.next);
  if (cookie && verifySessionToken(cookie, Math.floor(Date.now() / 1000))) {
    return res.redirect(302, next);
  }
  renderLoginPage(req, res, { next, error: String(req.query.error || '') === '1' });
});

// 템플릿 파일(/login.html)로 직접 들어오면 같은 /login 경로로 보낸다.
app.get('/login.html', (req, res) => res.redirect(302, '/login'));

app.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const next = safeNext(body.next);
  const { user, pass } = statsCreds();
  if (username && password && safeEqualStr(username, user) && safeEqualStr(password, pass)) {
    const token = makeSessionToken(user, Math.floor(Date.now() / 1000));
    setSessionCookie(req, res, token, FP_SESSION_MAX_AGE);
    return res.redirect(302, next);
  }
  return res.redirect(302, '/login?error=1&next=' + encodeURIComponent(next));
});

app.post('/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.redirect(302, '/terminal.html');
});

app.get('/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.redirect(302, '/terminal.html');
});

/* ───────────────────────── 전체 사이트 접근 잠금 (2026-12-21) ─────────────────────────
 * 모든 화면·API를 소유자 인증(fp_session 쿠키 또는 Basic Auth) 뒤로 잠근다.
 * 인증 없이 열어 두는 것은 로그인과 연결 유지에 꼭 필요한 것뿐이다:
 *   - GET /api/health (Lightsail Render 슬립 방지 핑)
 *   - /login · /login.html · POST /logout · GET /logout (위에서 처리)
 *   - /login 화면이 불러오는 공통 자산 /terminal-shell.css · /terminal-shell.js
 * 이 게이트는 express.static보다 먼저 등록해, 아래의 정적 파일(.html·.js 등)과
 * 그 뒤에 등록된 모든 /api/* 라우트가 인증을 거치게 한다.
 * 브라우저 HTML 이동은 302 /login?next=..., 그 밖의 요청은 401(Basic)이다.
 */
const PUBLIC_STATIC_ASSETS = new Set(['/terminal-shell.css', '/terminal-shell.js']);
app.use((req, res, next) => {
  if (req.method === 'OPTIONS') return next(); // CORS 프리플라이트
  const p = req.path || '';
  if ((req.method === 'GET' || req.method === 'HEAD') && (p === '/api/health' || PUBLIC_STATIC_ASSETS.has(p))) return next();
  return checkStatsAuth(req, res, next);
});

// HTML은 캐시하지 않는다.
// 고친 화면을 올렸는데 브라우저가 예전 파일을 계속 보여줘서 "왜 안 바뀌냐"로
// 시간을 버린 적이 있다. js/css는 정상 캐시하되 html만 매번 새로 받게 한다.
app.use(express.static('public', {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-store, must-revalidate');
  },
}));

/* ───────────────────────── 캐시 ───────────────────────── */
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.v;
  cache.delete(key);
  return null;
}
function cacheSet(key, v) {
  cache.set(key, { t: Date.now(), v });
  if (cache.size > 300) cache.delete(cache.keys().next().value);
}

// 과거 시세는 지나간 날짜 값이 안 바뀌므로 훨씬 길게 캐시한다 (오늘 하루치만 갱신 대상).
const HIST_CACHE_MS = 12 * 60 * 60 * 1000;
const histCache = new Map();
function histCacheGet(key) {
  const hit = histCache.get(key);
  if (hit && Date.now() - hit.t < HIST_CACHE_MS) return hit.v;
  histCache.delete(key);
  return null;
}
function histCacheSet(key, v) {
  histCache.set(key, { t: Date.now(), v });
  if (histCache.size > 200) histCache.delete(histCache.keys().next().value);
}

/* ───────────────────────── 공통 유틸 ───────────────────────── */

// 한국 금융 사이트는 EUC-KR이 섞여 있어 메타 태그를 보고 디코딩한다.
async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: 'https://finance.naver.com/' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} — ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const head = buf.slice(0, 2048).toString('latin1').toLowerCase();
  const euc = /charset\s*=\s*["']?\s*(euc-kr|ks_c_5601)/.test(head);
  return euc ? iconv.decode(buf, 'euc-kr') : buf.toString('utf8');
}

// "1,234", "-5.6", "12.3%", "(1,234)" → 숫자. 값이 없으면 null.
function toNum(s) {
  if (s == null) return null;
  let t = String(s).replace(/\s|,|%|원|주|배/g, '').trim();
  if (!t || t === '-' || t === 'N/A') return null;
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  if (t.startsWith('-')) { neg = true; t = t.slice(1); }
  const v = parseFloat(t);
  if (!isFinite(v)) return null;
  return neg ? -v : v;
}

/**
 * 라벨 텍스트로 표의 행을 찾는다.
 * ID나 클래스 대신 "지배주주지분" 같은 항목명으로 찾기 때문에
 * 사이트가 마크업을 바꿔도 잘 버틴다.
 */
function rowByLabel($, patterns) {
  let found = null;
  $('tr').each((_, tr) => {
    if (found) return;
    const cells = $(tr).children('th,td');
    if (cells.length < 2) return;
    const label = $(cells[0]).text().replace(/\s+/g, ' ').trim();
    if (!label) return;
    const hit = patterns.some(p => (p instanceof RegExp ? p.test(label) : label.includes(p)));
    if (!hit) return;
    const values = [];
    cells.slice(1).each((_, td) => values.push($(td).text().replace(/\s+/g, ' ').trim()));
    found = { label, values, nums: values.map(toNum) };
  });
  return found;
}

/* ───────────────────────── 네이버 금융 ───────────────────────── */

/* ───────────── 종목 기본정보: API 우선, HTML은 예비 ─────────────
 *
 * 2026-09, 네이버가 종목 페이지(item/main.naver)도 Next.js로 재구축하면서
 * #_nowVal, p.no_today 같은 현재가 요소가 HTML에서 사라졌다. 현재가를 못 읽으니
 * 저평가 스크리너가 전 종목을 "데이터 부족"으로 탈락시켰고 계산기도 멈췄다.
 *
 * 그래서 JSON API를 먼저 쓴다. 마크업과 달리 API 응답은 화면 개편에 잘 흔들리지 않고,
 * 키 이름만 보고 찾으므로 감싸는 구조가 바뀌어도 버틴다.
 */

/**
 * "1,605조 5,679억원" 같은 한국식 금액 표기를 원 단위 숫자로 바꾼다.
 * 네이버 종목 API의 totalInfos는 화면에 그대로 쓰는 표시용 문자열이라
 * 조·억·만 단위가 섞여 있어서, 쉼표만 떼서는 숫자가 되지 않는다.
 */
function parseKoreanAmount(str) {
  if (str == null) return null;
  let rest = String(str).replace(/[\s,]/g, '');
  if (!rest) return null;
  let total = 0, matched = false;
  for (const [unit, mul] of [['조', 1e12], ['억', 1e8], ['만', 1e4]]) {
    const m = rest.match(new RegExp('(-?[\\d.]+)' + unit));
    if (!m) continue;
    total += parseFloat(m[1]) * mul;
    matched = true;
    rest = rest.slice(rest.indexOf(unit) + 1);
  }
  if (!matched) return toNum(rest);
  const tail = rest.match(/^(-?[\d.]+)/);   // 단위 뒤에 남은 원 단위 숫자
  if (tail) total += parseFloat(tail[1]);
  return total;
}

/**
 * { code, key, value } 목록(totalInfos)에서 라벨로 값을 찾는다.
 * value가 "86,052원", "1,605조 5,679억원"처럼 표시용 문자열이라 단위 해석이 필요하다.
 */
function pickTotalInfo(node, keyRe, out, depth) {
  out = out || { value: null };
  if (out.value != null || node == null || (depth || 0) > 7) return out;
  if (Array.isArray(node)) {
    node.forEach(v => pickTotalInfo(v, keyRe, out, (depth || 0) + 1));
    return out;
  }
  if (typeof node !== 'object') return out;
  // 같은 항목이 code('marketValue')와 key('시가총액')로 이름이 다르게 붙어 있다.
  // 하나만 보고 판단하면 놓치므로 후보를 전부 대조한다.
  const labels = [node.code, node.key, node.title, node.name].filter(v => typeof v === 'string' && v.trim());
  const hit = labels.find(v => keyRe.test(v));
  if (hit && (typeof node.value === 'string' || typeof node.value === 'number')) {
    out.value = parseKoreanAmount(node.value);
    out.label = hit;
    out.desc = node.valueDesc || null;
    return out;
  }
  Object.values(node).forEach(v => {
    if (v && typeof v === 'object') pickTotalInfo(v, keyRe, out, (depth || 0) + 1);
  });
  return out;
}

/** JSON 어디에 묻혀 있든 키 이름 패턴으로 값을 찾아낸다. */
function findValueByKey(node, keyRe, depth) {
  if (node == null || (depth || 0) > 8) return null;
  if (Array.isArray(node)) {
    for (const v of node) {
      const r = findValueByKey(v, keyRe, (depth || 0) + 1);
      if (r != null) return r;
    }
    return null;
  }
  if (typeof node !== 'object') return null;

  for (const [k, v] of Object.entries(node)) {
    if (keyRe.test(k) && (typeof v === 'string' || typeof v === 'number')) {
      const n = toNum(v);
      if (n != null) return n;
    }
  }
  // 네이버 API는 { key: "상장주식수", value: "5,969,782,550" } 형태의 목록도 쓴다.
  const label = node.key ?? node.title ?? node.name;
  const value = node.value ?? node.currentValue;
  if (typeof label === 'string' && keyRe.test(label) && value != null) {
    const n = toNum(value);
    if (n != null) return n;
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') {
      const r = findValueByKey(v, keyRe, (depth || 0) + 1);
      if (r != null) return r;
    }
  }
  return null;
}

function findStringByKey(node, keyRe, depth) {
  if (node == null || (depth || 0) > 8) return null;
  if (Array.isArray(node)) {
    for (const v of node) {
      const r = findStringByKey(v, keyRe, (depth || 0) + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  for (const [k, v] of Object.entries(node)) {
    if (keyRe.test(k) && typeof v === 'string' && v.trim() && !/^[\d,.\-]+$/.test(v)) return v.trim();
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') {
      const r = findStringByKey(v, keyRe, (depth || 0) + 1);
      if (r) return r;
    }
  }
  return null;
}

async function fetchJson(url, referer) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: referer || 'https://m.stock.naver.com/' },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  try { return JSON.parse(text); }
  catch { throw new Error('JSON 아님: ' + text.slice(0, 120)); }
}

const PRICE_KEY = /^(close|now|current|trade|last)?price$|^nowVal$|^closePrice$/i;
const STOCK_NAME_KEY = /^(stock|item)?name$/i;
const SHARES_KEY = /listed.*(stock|share).*(count|cnt)|stockTotCnt|shareTotCnt|상장주식수/i;
const BPS_KEY = /^bps$/i;

/**
 * 종목 기본정보를 JSON API에서 가져온다.
 * 세 경로를 모두 시도하고 얻은 값을 합친다 — 한 경로가 죽어도 나머지로 메운다.
 * 특히 마지막 trend API는 수급 스크리너가 이미 쓰고 있어 동작이 검증된 경로라,
 * 현재가만큼은 여기서라도 확보된다.
 */
async function fromNaverApi(code) {
  const attempts = [
    { name: 'basic', url: `https://m.stock.naver.com/api/stock/${code}/basic` },
    { name: 'integration', url: `https://m.stock.naver.com/api/stock/${code}/integration` },
    { name: 'trend', url: `https://m.stock.naver.com/api/stock/${code}/trend?pageSize=1&page=1` },
  ];
  const out = {
    sourceUrl: attempts[0].url, apiSources: [],
    price: null, name: null, shares: null, bps: null, marketCapWon: null, sharesNote: null,
    stockEndType: null, market: null,
  };
  const errors = [];

  for (const a of attempts) {
    let j;
    try { j = await fetchJson(a.url, a.name === 'trend' ? 'https://m.stock.naver.com/' : undefined); }
    catch (e) { errors.push(`${a.name}: ${e.message}`); continue; }
    out.apiSources.push(a.name);
    // 종목 종류·시장 — ETF/ETN 판별과 검색 결과의 시장/구분 표시에 쓴다.
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      if (out.stockEndType == null && j.stockEndType) out.stockEndType = String(j.stockEndType).toLowerCase();
      const ex = j.stockExchangeType && (j.stockExchangeType.name || j.stockExchangeType.nameKor);
      if (out.market == null && ex) {
        const exs = String(ex);
        out.market = /kosdaq|코스닥/i.test(exs) ? 'KOSDAQ' : (/kospi|코스피/i.test(exs) ? 'KOSPI' : exs.toUpperCase());
      }
    }
    if (out.price == null) out.price = findValueByKey(j, PRICE_KEY, 0);
    if (out.name == null) out.name = findStringByKey(j, STOCK_NAME_KEY, 0);
    if (out.shares == null) out.shares = findValueByKey(j, SHARES_KEY, 0);
    // BPS·시가총액은 표시용 문자열("86,052원", "1,605조 5,679억원")이라 단위 해석이 필요하다.
    if (out.bps == null) out.bps = pickTotalInfo(j, /^bps$|^BPS$/, null, 0).value ?? findValueByKey(j, BPS_KEY, 0);
    if (out.marketCapWon == null) out.marketCapWon = pickTotalInfo(j, /^marketValue$|시가총액/, null, 0).value;
  }

  // 네이버 API에는 상장주식수 항목이 없다. 시가총액 ÷ 현재가로 역산한다.
  // 우선주는 시가총액에 안 들어가므로 보통주 기준으로 맞는 값이 나온다.
  if (out.shares == null && out.marketCapWon > 0 && out.price > 0) {
    out.shares = Math.round(out.marketCapWon / out.price);
    out.sharesNote = '시가총액 ÷ 현재가로 역산';
  }

  if (out.price == null) {
    const e = new Error('현재가를 어떤 API에서도 읽지 못했습니다 — ' + (errors.join(' | ') || '값 없음'));
    e.apiErrors = errors;
    throw e;
  }
  out.errors = errors;
  return out;
}

/**
 * 라벨이 붙은 시계열 행을 JSON에서 찾아낸다.
 *
 * 네이버 재무 API는 대략 { rowList: [{ title:"ROE", columns:{ "202312":{value:"9.1"}, ... } }] }
 * 꼴인데, 감싸는 이름이나 값 자리(value/val/amount)가 판마다 다르다.
 * 그래서 "문자열 라벨 + 기간별 숫자 묶음"이라는 모양만 보고 뽑는다.
 */
function extractLabeledSeries(node, out, depth) {
  out = out || [];
  if (node == null || (depth || 0) > 7) return out;
  if (Array.isArray(node)) {
    node.forEach(v => extractLabeledSeries(v, out, (depth || 0) + 1));
    return out;
  }
  if (typeof node !== 'object') return out;

  const label = [node.title, node.key, node.name, node.itemName, node.accountName]
    .find(v => typeof v === 'string' && v.trim());
  if (label) {
    // 기간별 값이 담긴 자리를 찾는다. 객체({기간:{value}})든 배열이든 받는다.
    for (const [k, v] of Object.entries(node)) {
      if (!v || typeof v !== 'object') continue;
      const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x]) : Object.entries(v);
      if (entries.length < 2 || entries.length > 24) continue;
      const values = entries.map(([, cell]) => {
        if (cell == null) return null;
        if (typeof cell === 'string' || typeof cell === 'number') return toNum(cell);
        if (typeof cell === 'object') {
          const inner = [cell.value, cell.val, cell.amount, cell.num].find(x => x != null);
          return inner == null ? null : toNum(inner);
        }
        return null;
      });
      if (values.filter(x => x != null).length >= 2) {
        out.push({ label: label.trim(), field: k, periods: entries.map(([p]) => p), values });
        break;
      }
    }
  }
  Object.values(node).forEach(v => {
    if (v && typeof v === 'object') extractLabeledSeries(v, out, (depth || 0) + 1);
  });
  return out;
}

/**
 * 네이버 재무 API에서 ROE·지배주주지분을 읽는다.
 * FnGuide 파싱이 값을 못 낼 때를 대비한 두 번째 출처.
 */
/**
 * 추정치(컨센서스) 기간을 골라낸다.
 *
 * 네이버 연간 재무에는 마지막에 (E)가 붙은 추정 컬럼이 섞여 들어온다.
 * 실제로 삼성전자 ROE가 [4.15, 9.03, 10.85, 56.4]로 나왔는데 마지막 값은
 * 실적이 아니다. 컬럼 제목 목록에서 (E)가 붙은 기간 키를 추려 걸러낸다.
 */
function collectEstimatePeriods(node, set, depth) {
  set = set || new Set();
  if (node == null || (depth || 0) > 7) return set;
  if (Array.isArray(node)) {
    node.forEach(v => collectEstimatePeriods(v, set, (depth || 0) + 1));
    return set;
  }
  if (typeof node !== 'object') return set;

  const key = node.key ?? node.period ?? node.columnKey;
  const title = node.title ?? node.name ?? node.label;
  const isEstimate = node.isEstimate === true || node.estimate === true
    || (typeof title === 'string' && /\(\s*E\s*\)/i.test(title));
  if (isEstimate && key != null) set.add(String(key));

  Object.values(node).forEach(v => {
    if (v && typeof v === 'object') collectEstimatePeriods(v, set, (depth || 0) + 1);
  });
  return set;
}

async function fromNaverFinance(code) {
  const urls = [
    `https://m.stock.naver.com/api/stock/${code}/finance/annual`,
    `https://api.stock.naver.com/stock/${code}/finance/annual`,
  ];
  const out = { sourceUrl: urls[0], roeSeries: null, bps: null, equityEok: null };
  let rows = null, estimates = new Set(), lastErr = null;
  for (const u of urls) {
    try {
      const j = await fetchJson(u);
      rows = extractLabeledSeries(j, [], 0);
      if (rows.length) { estimates = collectEstimatePeriods(j, null, 0); out.sourceUrl = u; break; }
    } catch (e) { lastErr = e.message; }
  }
  if (!rows || !rows.length) throw new Error('재무 API에서 항목을 읽지 못했습니다' + (lastErr ? ' — ' + lastErr : ''));

  const find = (re) => rows.find(r => re.test(r.label));
  /** 기간·값 쌍으로 돌려주되 추정치 컬럼은 뺀다. */
  const seriesOf = (re) => {
    const r = find(re);
    if (!r) return null;
    const pairs = r.periods.map((p, i) => ({ period: p, value: r.values[i] }))
      .filter(x => x.value != null && !estimates.has(String(x.period)));
    return pairs.length ? pairs : null;
  };

  const roe = seriesOf(/^ROE/i);
  if (roe) {
    out.roeSeries = roe.map(x => x.value);
    out.roeColumns = roe;         // 어느 기간 값을 썼는지 확인용
  }
  out.estimatePeriods = [...estimates];

  const bps = seriesOf(/^BPS/i);
  if (bps) out.bps = bps[bps.length - 1].value;

  // 이 API에는 자본총계·지배주주지분 항목이 없다(2026-09 확인).
  // 그래도 판이 바뀌어 생기면 바로 쓰도록 찾아는 둔다.
  const eq = seriesOf(/지배주주지분|지배기업.*소유주|지배기업주주지분/) || seriesOf(/^자본총계/);
  if (eq) {
    out.equityEok = eq[eq.length - 1].value;   // 억원 단위
    out.equityIsConsolidatedTotal = !find(/지배주주지분|지배기업/);
  }
  out.labelsSeen = rows.map(r => r.label).slice(0, 40);
  return out;
}

async function fromNaver(code) {
  const url = `https://finance.naver.com/item/main.naver?code=${code}`;
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);
  const out = { sourceUrl: url };

  out.name = $('.wrap_company h2 a').first().text().trim()
          || $('.wrap_company h2').first().text().trim()
          || null;

  // 현재가: 여러 위치 중 먼저 잡히는 값
  out.price = toNum($('#_nowVal').first().text())
           ?? toNum($('.no_today .blind').first().text())
           ?? toNum($('p.no_today').first().text());

  const listed = rowByLabel($, ['상장주식수']);
  out.shares = listed ? listed.nums.find(n => n != null) ?? null : null;

  // 기업실적분석 표의 ROE(지배주주). 컬럼 순서 = 과거 → 최근 → 전망(E)
  const roeRow = rowByLabel($, [/^ROE/]);
  if (roeRow) {
    out.roeSeries = roeRow.nums;
    out.roeLabels = $('.tb_type1_ifrs thead tr').last().children('th')
      .map((_, th) => $(th).text().replace(/\s+/g, ' ').trim()).get();
  }

  const bps = rowByLabel($, ['BPS']);
  out.bps = bps ? bps.nums.find(n => n != null) ?? null : null;

  return out;
}

/* ───────────────────────── FnGuide ───────────────────────── */

async function fromFnGuide(code) {
  const url = `https://comp.fnguide.com/SVO2/ASP/SVD_Main.asp`
            + `?pGB=1&gicode=A${code}&cID=&MenuYn=Y&ReportGB=&NewMenuID=101&stkGb=701`;
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);
  const out = { sourceUrl: url };

  // 연간 재무 하이라이트의 기간 라벨. "(E)"가 붙은 컬럼은 추정치라 제외한다.
  // 첫 칸은 항목명 헤더이므로 빼고 세야 값 컬럼과 자리가 맞는다.
  const periods = [];
  $('#highlight_D_A thead tr').last().children('th').slice(1).each((_, th) => {
    periods.push($(th).text().replace(/\s+/g, ' ').trim());
  });
  out.periods = periods;
  const actualIdx = periods.map((p, i) => ({ p, i })).filter(x => x.p && !/\(E\)/i.test(x.p)).map(x => x.i);

  // 표만 떼어내 다시 파싱한다. innerHTML만 넘기면 thead/tbody가 버려지므로 outerHTML을 쓴다.
  const $hl = cheerio.load($.html($('#highlight_D_A')) || '<table></table>');
  const pick = (pats) => {
    const r = rowByLabel($hl, pats);
    if (!r) return null;
    return { nums: r.nums, label: r.label };
  };

  const equity = pick(['지배주주지분', '지배기업주주지분']);
  const roe = pick([/^ROE/]);
  const capital = pick(['자본총계']);

  const takeActual = (row) => {
    if (!row) return null;
    if (!actualIdx.length) return row.nums.filter(n => n != null);
    return actualIdx.map(i => row.nums[i]).filter(n => n != null);
  };

  const eqSeries = takeActual(equity) || takeActual(capital);
  out.equityEok = eqSeries && eqSeries.length ? eqSeries[eqSeries.length - 1] : null;  // 억원
  out.equityIsConsolidatedTotal = !equity && !!capital;

  const roeSeries = takeActual(roe);
  out.roeSeries = roeSeries || null;

  // 발행주식수 / 자기주식: 표 밖 텍스트에 있는 경우가 많아 본문 전체에서 찾는다.
  const text = $.root().text().replace(/\s+/g, ' ');
  const mShares = text.match(/발행주식수[^0-9]{0,20}([\d,]{4,})/);
  if (mShares) out.shares = toNum(mShares[1]);
  const mTre = text.match(/(?:자기주식|자사주)[^0-9-]{0,20}([\d,]{3,})/);
  if (mTre) out.treasury = toNum(mTre[1]);

  const share = rowByLabel($, [/발행주식수/]);
  if (!out.shares && share) out.shares = share.nums.find(n => n != null) ?? null;

  const tre = rowByLabel($, ['자사주', '자기주식']);
  if (!out.treasury && tre) out.treasury = tre.nums.find(n => n != null) ?? null;

  out.name = $('#giName').first().text().trim() || null;

  return out;
}

/* ───────────────────────── 통합 종목 검색 (이름 → 코드) ─────────────────────────
 *
 * 2026-12-21: "Tiger·Krx·금현물·금 현물을 넣으면 전부 검색 실패"라는 제보로 다시 짰다.
 * 원인은 두 가지였다.
 *   1) m.stock.naver.com 자동완성이 돌려주는 ETF(isEtf:true)를 일부러 걸러냈다
 *      — "Tiger"는 결과가 전부 ETF라 0건 → 502.
 *   2) 자동완성은 "Krx"·"금현물"·"금 현물"·"S&P500"을 부분 일치로 찾지 못한다
 *      (이름 가운데 단어를 치면 빈 배열).
 * 그래서 세 경로를 합친다 — 하나가 죽거나 비어도 나머지가 받쳐 준다.
 *   ① 네이버 모바일 증권 자동완성 (국내 주식·ETF·ETN, 6자리 숫자/영숫자 코드)
 *   ② 전체 종목·ETF·ETN 목록의 인메모리 정규화 매칭 (공백·대소문자 무시, 부분 일치)
 *   ③ 6자리 코드 직접 입력 → 그 코드의 종목/ETF 반환
 * 어떤 경우에도 502 "검색 실패" 대신 200과 배열(빈 배열 포함)을 돌려준다.
 */
const SEARCH_CODE_RE = /^[0-9A-Z]{6}$/;          // 005930 · 0162Z0 (신형 ETF는 영숫자 6자리)
const SEARCH_INDEX_TTL_MS = 6 * 60 * 60 * 1000;  // 전체 목록 6시간 캐시
const SEARCH_RESULT_LIMIT = 20;

/** '5930'·'005930'·'0162z0' → 6자리 코드. 숫자만 있으면 앞을 0으로 채우고, 영문은 대문자로. */
function normalizeStockCode(raw) {
  const s = String(raw == null ? '' : raw).trim().toUpperCase();
  if (/^\d{1,6}$/.test(s)) return s.padStart(6, '0');
  if (SEARCH_CODE_RE.test(s)) return s;
  return null;
}

/** 검색어가 종목코드 직접 입력인지 — 6자리 숫자, 또는 숫자를 포함한 영숫자 6자리(0162Z0 등). */
function isStockCodeQuery(raw) {
  const s = String(raw || '').trim();
  return /^\d{6}$/.test(s) || (/^[0-9A-Za-z]{6}$/.test(s) && /\d/.test(s));
}

/** 검색 비교용 정규화 — 영문 소문자 + 공백 전부 제거("금 현물" == "금현물", "TIGER" == "tiger"). */
function normSearchText(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, '');
}

/** 목록에서 못 받아도 항상 검색되도록 넣어 두는 주요 ETF (이름은 네이버 목록에서 확인한 값). */
const SEARCH_SEED_ETFS = [
  ['133690', 'TIGER 미국나스닥100'], ['360750', 'TIGER 미국S&P500'], ['102110', 'TIGER 200'],
  ['411060', 'ACE KRX금현물'], ['0072R0', 'TIGER KRX금현물'], ['132030', 'KODEX 골드선물(H)'],
  ['153130', 'KODEX 단기채권'], ['143850', 'TIGER 미국S&P500선물(H)'], ['069500', 'KODEX 200'],
  ['379800', 'KODEX 미국S&P500'], ['379810', 'KODEX 미국나스닥100'], ['360200', 'ACE 미국S&P500'],
  ['379780', 'RISE 미국S&P500'], ['367380', 'ACE 미국나스닥100'], ['292190', 'KODEX KRX300'],
];

/** 검색 결과 항목 하나를 만든다. 내부 필드(norm·cap·rank)는 응답으로 내보내지 않는다. */
function makeSearchItem(code, name, market, kind, cap, rank) {
  const c = String(code || '').trim().toUpperCase();
  const n = String(name || '').trim();
  if (!SEARCH_CODE_RE.test(c) || !n) return null;
  const k = String(kind || 'stock').toLowerCase();
  const assetType = k === 'etf' ? 'etf' : k === 'etn' ? 'etn' : 'stock';
  const mk = market === 'KOSDAQ' ? 'KOSDAQ' : (market === 'KOSPI' ? 'KOSPI' : '');
  const typeLabel = assetType === 'etf' ? 'ETF' : assetType === 'etn' ? 'ETN' : (mk || '주식');
  return { code: c, name: n, market: mk, assetType, typeLabel, norm: normSearchText(n), cap: Number(cap) || 0, rank: rank || 0 };
}

function publicSearchItem(x) {
  if (!x) return null;
  return { code: x.code, name: x.name, market: x.market || '', assetType: x.assetType || '', typeLabel: x.typeLabel || '' };
}

/** 네이버 자동완성 항목 → { code, name, market, assetType, typeLabel }. 국내 주식·ETF·ETN만 남긴다. */
function mapNaverAutoItem(it) {
  if (!it || typeof it !== 'object') return null;
  const code = String(it.code || it.itemCode || '').trim().toUpperCase();
  const name = String(it.name || it.stockName || '').trim();
  if (!name || !SEARCH_CODE_RE.test(code)) return null;
  const nation = String(it.nationCode || '').trim().toUpperCase();
  if (nation && nation !== 'KOR') return null;   // 해외 종목·해외지수(NDAQ·SPX 등) 제외
  const endType = String(it.stockEndType || '').trim().toLowerCase();
  const isEtf = it.isEtf === true || endType === 'etf';
  const isEtn = endType === 'etn';
  const tc = String(it.typeCode || '').trim().toUpperCase();
  const market = tc === 'KOSDAQ' ? 'KOSDAQ' : (tc === 'KOSPI' || tc === 'KS' ? 'KOSPI' : '');
  return makeSearchItem(code, name, market, isEtn ? 'etn' : (isEtf ? 'etf' : 'stock'));
}

/* ① 네이버 모바일 증권 자동완성. 예전엔 target=stock + ETF 제외였는데, 이제 ETF·ETN까지 받는다. */
async function searchByNaverPage(q) {
  const url = 'https://m.stock.naver.com/front-api/search/autoComplete?query='
            + encodeURIComponent(q) + '&target=stock,index,marketindicator';
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://m.stock.naver.com/' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); }
  catch { throw new Error('JSON 파싱 실패: ' + text.slice(0, 120)); }

  const items = (j.result && j.result.items) || [];
  const out = [];
  const seen = new Set();
  for (const it of items) {
    const m = mapNaverAutoItem(it);
    if (!m || seen.has(m.code)) continue;
    seen.add(m.code);
    out.push(publicSearchItem(m));
  }
  return out.slice(0, 10);
}

/* ② 네이버 종목 목록(KOSPI·KOSDAQ 시가총액순, 페이지당 100)을 긁어 전체 검색 인덱스를 만든다. */
async function fetchNaverMarketListPage(market, page) {
  const url = `https://m.stock.naver.com/api/stocks/marketValue/${market}?page=${page}&pageSize=100`;
  const j = await fetchJson(url);
  if (!j || !Array.isArray(j.stocks)) throw new Error('목록 응답 형식 오류');
  return j;
}

/** 보조 경로: 네이버 금융 ETF 전체 목록(단일 호출, EUC-KR JSON). */
async function fetchNaverEtfList() {
  const r = await fetch('https://finance.naver.com/api/sise/etfItemList.nhn', {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: 'https://finance.naver.com/' },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  let text = buf.toString('utf8');
  if (/\uFFFD/.test(text.slice(0, 2000))) text = iconv.decode(buf, 'euc-kr');
  const j = JSON.parse(text);
  const list = (j.result && j.result.etfItemList) || [];
  return list.map(x => ({ code: x.itemcode, name: x.itemname }));
}

async function buildSearchCatalogue() {
  const items = [];
  const seen = new Set();
  const errors = [];
  let networkHits = 0;
  const push = (it) => {
    if (!it || seen.has(it.code)) return;
    seen.add(it.code);
    it.rank = items.length;
    items.push(it);
  };

  for (const market of ['KOSPI', 'KOSDAQ']) {
    try {
      const first = await fetchNaverMarketListPage(market, 1);
      const total = Number(first.totalCount) || first.stocks.length;
      const pages = Math.min(60, Math.max(1, Math.ceil(total / 100)));
      const rest = await mapLimit(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2), 5,
        (p) => fetchNaverMarketListPage(market, p).catch(e => ({ __error: e.message, stocks: [] })));
      const all = [first].concat(rest || []);
      for (const page of all) {
        if (page && page.__error) { errors.push(market + ': ' + page.__error); continue; }
        for (const s of (page && page.stocks) || []) {
          const kind = String(s.stockEndType || 'stock').toLowerCase();
          const cap = Number(String(s.marketValue || '').replace(/[^0-9.]/g, '')) || 0;
          const it = makeSearchItem(s.itemCode, s.stockName, market, kind, cap);
          if (it) { push(it); networkHits++; }
        }
      }
    } catch (e) {
      errors.push(market + ': ' + e.message);
    }
  }

  // 시가총액 목록에서 ETF를 한 건도 못 얻었으면 ETF 전체 목록을 따로 받아 온다.
  if (!items.some(x => x.assetType === 'etf')) {
    try {
      const list = await fetchNaverEtfList();
      for (const x of list) {
        const it = makeSearchItem(x.code, x.name, 'KOSPI', 'etf');
        if (it) { push(it); networkHits++; }
      }
    } catch (e) {
      errors.push('ETF 목록: ' + e.message);
    }
  }

  // 주요 ETF 상시 포함 — 목록 조회가 통째로 실패해도 대표 ETF는 검색된다.
  for (const [code, name] of SEARCH_SEED_ETFS) {
    const it = makeSearchItem(code, name, 'KOSPI', 'etf', 0, -1);
    if (it && !seen.has(it.code)) { seen.add(it.code); it.rank = items.length; items.push(it); }
  }
  return { items, errors, networkHits };
}

let searchCatalogue = { at: 0, items: [], byCode: new Map(), errors: [], building: null };

function isSearchCatalogueFresh() {
  return !!(searchCatalogue.items.length && Date.now() - searchCatalogue.at < SEARCH_INDEX_TTL_MS);
}

/** 저장소에 커밋해 둔 종목·ETF 목록 스냅숏(data/search-catalogue.json)을 메모리에 올린다.
 *  Render가 새로 깨어난 직후에도 첫 검색이 기다리지 않고 즉시 동작하게 하는 씨앗이다. */
function loadSearchCatalogueSnapshot() {
  try {
    const file = path.join(__dirname, 'data', 'search-catalogue.json');
    if (!fs.existsSync(file)) return;
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(arr) || !arr.length) return;
    const items = [];
    for (const row of arr) {
      if (!Array.isArray(row)) continue;
      const it = makeSearchItem(row[0], row[1], row[2], row[3], row[4]);
      if (!it) continue;
      it.rank = items.length;
      items.push(it);
    }
    if (!items.length) return;
    // at=0(오래된 스냅숏) — 첫 검색에 결과는 즉시 스냅숏으로 주고, 최신 목록은 백그라운드로 다시 받는다.
    searchCatalogue = { at: 0, items, byCode: new Map(items.map(x => [x.code, x])), errors: [], building: null };
  } catch (e) {
    console.warn('[search] 스냅숏을 읽지 못했습니다: ' + e.message);
  }
}

/** 전체 목록 인덱스를 돌려준다. 처음 호출될 때 한 번 만들고 6시간 캐시한다(실패 시 1분 뒤 재시도). */
async function ensureSearchCatalogue(force) {
  const now = Date.now();
  if (!force && searchCatalogue.items.length && now - searchCatalogue.at < SEARCH_INDEX_TTL_MS) return searchCatalogue;
  if (searchCatalogue.building) return searchCatalogue.building;
  const building = (async () => {
    let built;
    try { built = await buildSearchCatalogue(); }
    catch (e) { built = { items: [], errors: ['목록 조회: ' + e.message], networkHits: 0 }; }
    const items = built.items && built.items.length ? built.items : [];
    const fresh = !!built.networkHits && items.length >= built.networkHits;
    const at = fresh ? Date.now() : (Date.now() - SEARCH_INDEX_TTL_MS + 60000);
    const next = { at, items, byCode: new Map(items.map(x => [x.code, x])), errors: built.errors || [], building: null };
    // 네트워크 목록을 못 받았으면(시드 15개뿐) 기존 스냅숏·인덱스를 지우지 않고 유지한 채 1분 뒤 재시도한다.
    const prev = searchCatalogue;
    searchCatalogue = (!fresh && prev.items.length) ? { ...prev, at, building: null } : next;
    return searchCatalogue;
  })();
  searchCatalogue.building = building;
  return building;
}

loadSearchCatalogueSnapshot();

/** ② 정규화 부분 일치 — 점수(정확 0 < 접두 1 < 부분 2, ETN은 +0.5) → 시가총액 → 짧은 이름 순. */
function searchCatalogueByText(items, q, limit) {
  const qn = normSearchText(q);
  if (!qn || !Array.isArray(items)) return [];
  const hits = [];
  for (const it of items) {
    if (!it || !it.name) continue;
    const norm = it.norm || (it.norm = normSearchText(it.name));
    if (!norm.includes(qn)) continue;
    let score = norm === qn ? 0 : (norm.startsWith(qn) ? 1 : 2);
    if (it.assetType === 'etn') score += 0.5;
    hits.push({ it, score });
  }
  hits.sort((a, b) => a.score - b.score || (b.it.cap || 0) - (a.it.cap || 0) || (a.it.rank || 0) - (b.it.rank || 0) || a.it.name.length - b.it.name.length);
  return hits.slice(0, limit || SEARCH_RESULT_LIMIT).map(h => publicSearchItem(h.it));
}

/** 6자리 코드 하나를 종목명·구분까지 붙여 돌려준다. 인덱스에 있으면 즉시, 없으면 네이버 기본정보 조회. */
async function lookupCodeForSearch(code) {
  const hit = searchCatalogue.byCode && searchCatalogue.byCode.get(code);
  if (hit) return publicSearchItem(hit);
  try {
    const j = await fetchJson(`https://m.stock.naver.com/api/stock/${code}/basic`);
    const m = mapNaverAutoItem({
      code: (j && (j.itemCode || j.reutersCode)) || code,
      name: j && j.stockName,
      stockEndType: j && j.stockEndType,
      nationCode: 'KOR',
      typeCode: j && j.stockExchangeType && (j.stockExchangeType.name || j.stockExchangeType.nameKor),
    });
    if (m) return publicSearchItem(m);
  } catch (e) { /* 조회 실패 시 코드만 돌려준다 */ }
  return { code, name: code, market: '', assetType: '', typeLabel: '' };
}

/* ───────────────────────── 과거 시세 (일별 종가) ─────────────────────────
 *
 * 2026-12: 예전에 쓰던 네이버 금융 "일별 시세" 페이지(finance.naver.com/item/sise_day.naver)가
 * HTTP 410(Gone)을 반환해 시뮬레이터·수익률 계산이 모두 "가격 데이터를 가져오지 못했습니다"로
 * 실패했다. 그래서 지금은 아래 세 경로를 차례로 시도한다.
 *   1) api.finance.naver.com/siseJson.naver — 날짜 범위 일봉 (시가·고가·저가·종가·거래량)
 *   2) fchart.stock.naver.com/sise.nhn     — 최근 count개 일봉 XML (최대 3000봉)
 *   3) 기존 sise_day.naver HTML 표         — 되살아나면 사용
 * 어느 경로에서 읽든 날짜·종가를 뽑아 { date, close } 시계열(오름차순)로 돌려준다.
 */

/** siseJson.naver 응답(날짜별 배열 리터럴)에서 일봉 OHLCV를 뽑는다. 헤더 행은 날짜가 8자리 숫자가 아니라 걸러진다. */
function parseSiseJsonDaily(text) {
  const rows = [];
  const re = /\[\s*["']?(\d{8})["']?\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const [, d, o, h, l, c, v] = m;
    const close = Number(c);
    if (!(close > 0)) continue;
    rows.push({ date: dashDate(d), open: Number(o), high: Number(h), low: Number(l), close, volume: Number(v) });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return rows;
}

/** fchart.stock.naver.com XML의 <item data="YYYYMMDD|시가|고가|저가|종가|거래량">을 뽑는다. */
function parseFchartDaily(xml) {
  const rows = [];
  const re = /<item\s+data="(\d{8})\|([\d.]+)\|([\d.]+)\|([\d.]+)\|([\d.]+)\|([\d.]+)"/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const [, d, o, h, l, c, v] = m;
    const close = Number(c);
    if (!(close > 0)) continue;
    rows.push({ date: dashDate(d), open: Number(o), high: Number(h), low: Number(l), close, volume: Number(v) });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return rows;
}

/** 1순위: 네이버 차트 API. sinceDate ~ 오늘 범위의 일봉을 한 번에 준다. */
async function fetchNaverHistorySiseJson(code, sinceDate) {
  const start = sinceDate.replace(/-/g, '');
  const end = kstDate().replace(/-/g, '');
  const url = `https://api.finance.naver.com/siseJson.naver?symbol=${code}&requestType=1`
    + `&startTime=${start}&endTime=${end}&timeframe=day`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: 'https://finance.naver.com/' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} — chart api`);
  return parseSiseJsonDaily(await res.text());
}

/** 2순위: fchart 주가 차트 XML. 최근 count봉만 주므로 sinceDate까지의 달력일을 거래일로 환산해 요청한다. */
async function fetchNaverHistoryFchart(code, sinceDate) {
  const todayMs = Date.parse(kstDate() + 'T00:00:00Z');
  const sinceMs = Date.parse(sinceDate + 'T00:00:00Z');
  const days = Number.isFinite(sinceMs) ? Math.max(0, Math.ceil((todayMs - sinceMs) / 86400000)) : 365;
  const count = Math.min(3000, Math.max(10, Math.ceil(days * 0.75) + 20));
  const url = `https://fchart.stock.naver.com/sise.nhn?symbol=${code}&timeframe=day&count=${count}&requestType=0`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://finance.naver.com/' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} — fchart`);
  return parseFchartDaily(await res.text());
}

/** 3순위: 네이버 금융 "일별 시세" HTML 표 (2026-12 기준 HTTP 410). 한 페이지에 10거래일씩이다. */
async function fetchNaverHistoryPage(code, page) {
  const url = `https://finance.naver.com/item/sise_day.naver?code=${code}&page=${page}`;
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);
  const rows = [];
  $('tr').each((_, tr) => {
    const tds = $(tr).children('td');
    if (tds.length < 2) return;
    const m = $(tds[0]).text().trim().match(/^(\d{4})\.(\d{2})\.(\d{2})$/);
    if (!m) return;
    const close = toNum($(tds[1]).text());
    if (close == null) return;
    rows.push({ date: `${m[1]}-${m[2]}-${m[3]}`, close });
  });
  return rows;
}

/**
 * HTML 표를 sinceDate까지 거슬러 올라가며 긁는다. 한 페이지에 며칠치가 실리는지 미리 알 수 없어서,
 * 배치로 병렬 요청하고 매 배치 뒤 "가장 이른 날짜가 sinceDate에 닿았는지"를 확인해 계속할지 정한다.
 */
async function fetchNaverHistoryHtml(code, sinceDate) {
  const BATCH = 6;
  const MAX_PAGES = 140; // 대략 2.5년치 안전판
  const all = new Map();
  let earliest = '9999-99-99';
  let page = 1;
  let firstBatch = true;

  while (page <= MAX_PAGES && earliest > sinceDate) {
    const pages = [];
    for (let i = 0; i < BATCH && page <= MAX_PAGES; i++, page++) pages.push(page);
    const settled = await Promise.allSettled(pages.map(p => fetchNaverHistoryPage(code, p)));
    if (firstBatch && settled.every(s => s.status === 'rejected')) throw settled[0].reason;
    firstBatch = false;
    let gotAny = false;
    for (const s of settled) {
      const rows = s.status === 'fulfilled' ? s.value : [];
      if (rows.length) gotAny = true;
      for (const r of rows) {
        all.set(r.date, r.close);
        if (r.date < earliest) earliest = r.date;
      }
    }
    if (!gotAny) break; // 더 이상 과거 데이터가 없음 (상장 초기까지 다다름)
  }

  return [...all.entries()]
    .map(([date, close]) => ({ date, close }))
    .filter(r => r.date >= sinceDate)
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * sinceDate부터 최근 거래일까지의 일별 종가 시계열.
 * 차트 API → fchart → HTML 표 순서로 시도하고, 먼저 데이터가 나온 경로의 결과를 쓴다.
 * 실패(0건)는 캐시하지 않는다 — 일시 장애가 캐시에 12시간 굳지 않도록.
 */
async function fetchNaverHistory(code, sinceDate) {
  const cacheKey = 'hist:' + code + ':' + sinceDate;
  const cached = histCacheGet(cacheKey);
  if (cached) return cached;

  const sources = [
    ['차트API', fetchNaverHistorySiseJson],
    ['fchart', fetchNaverHistoryFchart],
    ['일별시세HTML', fetchNaverHistoryHtml],
  ];
  const byDate = new Map();
  const errors = [];
  for (const [name, fn] of sources) {
    let rows;
    try {
      rows = await fn(code, sinceDate);
    } catch (e) {
      errors.push(name + ': ' + e.message);
      continue;
    }
    if (!rows || !rows.length) { errors.push(name + ': 결과 없음'); continue; }
    for (const r of rows) {
      if (r.date >= sinceDate && r.close > 0 && !byDate.has(r.date)) byDate.set(r.date, r.close);
    }
    if (byDate.size) break;
  }

  const out = [...byDate.entries()]
    .map(([date, close]) => ({ date, close }))
    .sort((a, b) => a.date.localeCompare(b.date));

  if (out.length) histCacheSet(cacheKey, out);
  else if (errors.length) console.warn('[history] ' + code + ' 조회 실패 — ' + errors.join(' / '));
  return out;
}


/* ───────────────────────── 조합 ───────────────────────── */

async function getFundamentals(code) {
  const cached = cacheGet('s:' + code);
  if (cached) return { ...cached, cached: true };

  const warnings = [];
  // 네이버는 API와 HTML 두 경로를 모두 시도한다. 2026-09 개편으로 HTML에서
  // 현재가가 사라졌기 때문에, 현재가는 사실상 API 쪽이 담당한다.
  const [a, fin, n, f] = await Promise.allSettled([
    fromNaverApi(code), fromNaverFinance(code), fromNaver(code), fromFnGuide(code),
  ]);
  const api = a.status === 'fulfilled' ? a.value : null;
  const nfin = fin.status === 'fulfilled' ? fin.value : null;
  const naver = n.status === 'fulfilled' ? n.value : null;
  const fn = f.status === 'fulfilled' ? f.value : null;
  if (!api) warnings.push('네이버 API를 읽지 못했습니다: ' + (a.reason?.message || '알 수 없음'));
  if (!nfin) warnings.push('네이버 재무 API를 읽지 못했습니다: ' + (fin.reason?.message || '알 수 없음'));
  if (!naver) warnings.push('네이버 종목페이지를 읽지 못했습니다: ' + (n.reason?.message || '알 수 없음'));
  if (!fn) warnings.push('FnGuide를 읽지 못했습니다: ' + (f.reason?.message || '알 수 없음'));
  if (!api && !nfin && !naver && !fn) {
    const e = new Error('모든 경로를 읽지 못했습니다.');
    e.warnings = warnings;
    throw e;
  }

  // ROE 최근 3개 (과거 → 최근 순)
  let roe = (fn && fn.roeSeries) || (nfin && nfin.roeSeries) || (naver && naver.roeSeries) || [];
  roe = roe.filter(v => v != null).slice(-3);
  while (roe.length < 3) roe.unshift(null);
  if (roe.some(v => v == null)) warnings.push('최근 3년 ROE를 다 채우지 못했습니다. 빈 칸은 직접 입력하십시오.');

  const bps = (naver && naver.bps) ?? (api && api.bps) ?? (nfin && nfin.bps) ?? null;
  const sharesAny = (naver && naver.shares) ?? (api && api.shares) ?? null;
  let equityEok = (fn && fn.equityEok) ?? (nfin && nfin.equityEok) ?? null;
  let equityNote = (fn && fn.equityEok) ? 'FnGuide 지배주주지분 (최근 연간)'
                 : (nfin && nfin.equityEok) ? '네이버 재무 API (최근 연간)'
                 : 'BPS × 상장주식수로 추정한 값 (확인 필요)';
  if (equityEok == null && bps && sharesAny) {
    equityEok = (bps * sharesAny) / 1e8;   // 원 → 억원
    equityNote = 'BPS × 상장주식수로 추정한 값 (확인 필요)';
    warnings.push('지배주주지분을 직접 읽지 못해 BPS × 상장주식수로 추정했습니다. FnGuide에서 실제 값을 확인하십시오.');
  }
  if ((fn && fn.equityIsConsolidatedTotal) || (!(fn && fn.equityEok) && nfin && nfin.equityIsConsolidatedTotal)) {
    warnings.push('지배주주지분 항목이 없어 자본총계를 사용했습니다. 비지배지분이 크면 값이 달라집니다.');
  }

  const shares = (fn && fn.shares) || (naver && naver.shares) || (api && api.shares) || null;
  const treasury = (fn && fn.treasury != null) ? fn.treasury : null;
  if (treasury == null) warnings.push('자사주 수를 읽지 못했습니다. 0으로 두거나 DART에서 확인해 직접 넣으십시오.');
  if (!shares) warnings.push('발행주식수를 읽지 못했습니다. 직접 입력하십시오.');
  else if (api && api.sharesNote && shares === api.shares) {
    warnings.push('발행주식수는 ' + api.sharesNote + '한 값입니다. 정확한 수치는 DART에서 확인하십시오.');
  }

  // ETF·ETN은 기업 재무제표가 없어 S-RIM용 ROE·자기자본·발행주식수 경고가 늘 잔뜩 생긴다 — 그 경고만 빼고,
  // 종류(assetType)·시장을 응답에 담아 화면이 적정가 대신 ETF 안내를 보여 주게 한다.
  const isEtfLike = !!(api && (api.stockEndType === 'etf' || api.stockEndType === 'etn'));
  if (isEtfLike) {
    const stockOnly = /^(네이버 재무 API를 읽지 못했습니다|최근 3년 ROE|지배주주지분|자사주 수를|발행주식수)/;
    warnings.splice(0, warnings.length, ...warnings.filter(w => !stockOnly.test(w)));
  }

  const payload = {
    code,
    name: (naver && naver.name) || (api && api.name) || (fn && fn.name) || null,
    assetType: (api && api.stockEndType) || null,   // 'stock' | 'etf' | 'etn' | null
    market: (api && api.market) || null,
    isEtf: isEtfLike,
    // 현재가는 API를 우선한다 — 개편된 HTML에서는 더 이상 읽히지 않는다.
    price: (api && api.price) ?? (naver && naver.price) ?? null,
    equityEok: equityEok != null ? Math.round(equityEok) : null,
    equityNote,
    roe,                       // [3년 전, 2년 전, 전년도] 단위 %
    shares,
    treasury: treasury ?? 0,
    bps: bps ?? null,
    warnings,
    sources: {
      naverApi: api ? api.apiSources.join(',') : null,
      naverFinance: nfin ? nfin.sourceUrl : null,
      naver: naver ? naver.sourceUrl : null,
      fnguide: fn ? fn.sourceUrl : null,
    },
    fetchedAt: new Date().toISOString(),
  };

  cacheSet('s:' + code, payload);
  return payload;
}

app.get('/api/stock/:code', async (req, res) => {
  const code = normalizeStockCode(req.params.code);
  if (!code) return res.status(400).json({ error: '종목코드는 6자리 숫자(또는 영문·숫자 6자리)입니다.' });
  try {
    res.json(await getFundamentals(code));
  } catch (e) {
    res.status(502).json({ error: e.message, warnings: e.warnings || [] });
  }
});

/* ───────────────────────── 종목 검색 ───────────────────────── */

app.get('/api/search', async (req, res) => {
  const raw = String(req.query.q || '').trim();
  if (!raw) return res.json([]);

  // ③ 6자리 코드 직접 입력 — 코드만으로 그 종목/ETF의 이름·구분까지 돌려준다.
  if (isStockCodeQuery(raw)) {
    const code = normalizeStockCode(raw);
    if (code) {
      const cachedCode = cacheGet('code:' + code);
      if (cachedCode) return res.json(cachedCode);
      const out = [await lookupCodeForSearch(code)];
      cacheSet('code:' + code, out);
      return res.json(out);
    }
  }

  const qKey = normSearchText(raw);
  const cached = cacheGet('q:' + qKey);
  if (cached) return res.json(cached);

  const errors = [];
  const results = [];
  const seen = new Set();
  const add = (item) => {
    if (!item || !item.code || !item.name || !SEARCH_CODE_RE.test(item.code) || seen.has(item.code)) return;
    seen.add(item.code);
    results.push(publicSearchItem(item));
  };

  // ① 네이버 모바일 증권 자동완성 (국내 주식·ETF·ETN)
  try {
    const auto = await searchByNaverPage(raw);
    auto.forEach(add);
  } catch (e) {
    errors.push('자동완성: ' + e.message);
  }

  // ② 전체 종목·ETF 목록 인메모리 정규화 매칭. 스냅숏(또는 직전 빌드)이 있으면 즉시 쓰고,
  //    6시간 지난 인덱스는 백그라운드에서 갱신한다. 스냅숏이 없으면 지금 빌드를 기다린다.
  if (!searchCatalogue.items.length) {
    try { await ensureSearchCatalogue(); }
    catch (e) { errors.push('목록 검색: ' + e.message); }
  } else if (!isSearchCatalogueFresh()) {
    ensureSearchCatalogue().catch(() => {});
  }
  if (results.length < SEARCH_RESULT_LIMIT) {
    searchCatalogueByText(searchCatalogue.items, raw).forEach(add);
  }

  // ①이 비어 있을 때만 legacy 자동완성 도메인도 한 번 더 확인한다.
  if (!results.length) {
    try {
      const url = 'https://ac.stock.naver.com/ac?q=' + encodeURIComponent(raw)
                + '&target=stock,index,marketindicator,coin,ipo&st=111';
      const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://m.stock.naver.com/' } });
      const text = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      let j;
      try { j = JSON.parse(text); }
      catch { throw new Error('JSON 파싱 실패: ' + text.slice(0, 120)); }
      const items = (j.result && j.result.items) || [];
      items.forEach(it => add(mapNaverAutoItem(it)));
    } catch (e) {
      errors.push('자동완성(legacy): ' + e.message);
    }
  }

  const out = results.slice(0, SEARCH_RESULT_LIMIT);
  if (out.length) cacheSet('q:' + qKey, out);
  if (!out.length && errors.length) console.warn('[search] "' + raw + '" 결과 없음 — ' + errors.join(' / '));
  // 외부 API가 다 죽어도 "검색 실패"(502) 대신 200과 빈 배열을 돌려준다 — 화면은 "검색 결과 없음"을 보여 준다.
  res.json(out);
});

app.get('/api/search-raw', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const src = req.query.src === 'ac' ? 'ac' : 'page';
  try {
    if (src === 'ac') {
      const url = 'https://ac.stock.naver.com/ac?q=' + encodeURIComponent(q)
                + '&target=stock,index,marketindicator,coin,ipo&st=111';
      const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://m.stock.naver.com/' } });
      res.type('text/plain').send(`HTTP ${r.status}\n\n` + await r.text());
    } else {
      const url = 'https://finance.naver.com/search/searchList.naver?query=' + encodeURIComponent(q);
      res.type('text/plain').send(await fetchHtml(url));
    }
  } catch (e) {
    res.status(502).send(e.message);
  }
});

/* ───────────────────────── 과거 시세 API ───────────────────────── */

app.get('/api/history/:code', async (req, res) => {
  const code = normalizeStockCode(req.params.code);
  if (!code) return res.status(400).json({ error: '종목코드는 6자리 숫자(또는 영문·숫자 6자리)입니다.' });

  const since = /^\d{4}-\d{2}-\d{2}$/.test(req.query.since || '')
    ? req.query.since
    : kstDate(new Date(Date.now() - 365 * 86400000));

  try {
    const series = await fetchNaverHistory(code, since);
    if (!series.length) {
      return res.status(502).json({ error: '가격 데이터를 가져오지 못했습니다. 종목코드나 기간을 확인하십시오.' });
    }
    res.json({ code, since, count: series.length, series });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/* ───────────────────────── 스크리너: 시가총액 유니버스 ─────────────────────────
 *
 * "네이버 금융 > 시가총액 순위"(코스피) 페이지를 페이지당 50종목씩 긁는다.
 * 이 페이지는 시가총액 내림차순이 기본 정렬이라, 등장 순서를 그대로 순위로 쓴다.
 * 종목명/코드는 표의 텍스트가 아니라 "/item/main.naver?code=XXXXXX" 링크에서 뽑는다 —
 * 컬럼 구성이 바뀌어도 이 링크 패턴은 잘 안 바뀐다.
 */

/**
 * 네트워크 실패는 대부분 일시적이다(네이버 일시 차단·점검·타임아웃).
 * 한 번 실패했다고 바로 포기하지 말고 점점 간격을 늘려가며 다시 시도한다.
 */
async function withRetry(fn, tries, baseDelayMs) {
  tries = tries || 3;
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      if (i < tries - 1) await new Promise(r => setTimeout(r, (baseDelayMs || 700) * Math.pow(2, i)));
    }
  }
  throw last;
}

/* ───────────── 시가총액 순위 수집 ─────────────
 *
 * 2026-09, 네이버가 시가총액 페이지를 Next.js로 다시 만들면서 HTML에
 * <a href="/item/main.naver?code=..."> 링크가 사라졌다. 앵커만 보던 파서가
 * 0개를 읽어서 스캔 전체가 죽었다.
 *
 * 같은 일이 또 나도 버티도록, 수집 경로를 셋 두고 되는 것을 쓴다.
 *   1) 모바일 JSON API   — 제일 깔끔. 응답 구조가 바뀌어도 재귀 탐색으로 흡수한다.
 *   2) 페이지 안 내장 JSON — Next.js는 데이터를 HTML 안에 문자열로 실어 보낸다.
 *                            마크업이 아니라 원문 텍스트에서 정규식으로 뽑으므로
 *                            화면 구조가 또 바뀌어도 대체로 살아남는다.
 *   3) 예전 앵커 마크업   — 구버전 페이지가 남아 있을 때를 위한 마지막 수단.
 *
 * 어느 경로가 먹혔는지는 /api/diag에서 확인할 수 있다.
 */

const CODE_KEY = /(^|_)(item)?code$/i;   // itemCode, code, reutersCode 등
const NAME_KEY = /name$/i;               // stockName, itemName, name 등

/**
 * 아무 모양의 JSON에서든 { 6자리 코드, 종목명 } 쌍을 찾아낸다.
 * 응답이 { result: { stocks: [...] } }든 { datas: [...] }든 상관없이 동작하게
 * 키 이름 패턴만 보고 재귀로 훑는다 — 네이버가 감싸는 껍데기를 바꿔도 버티게 하려는 것.
 */
function collectStocksFromJson(node, out, seen, depth) {
  if (node == null || (depth || 0) > 8) return out;
  if (Array.isArray(node)) {
    node.forEach(v => collectStocksFromJson(v, out, seen, (depth || 0) + 1));
    return out;
  }
  if (typeof node !== 'object') return out;

  let code = null, name = null;
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string') {
      if (!code && CODE_KEY.test(k) && /^\d{6}$/.test(v)) code = v;
      else if (!name && NAME_KEY.test(k) && v.trim() && !/^\d+$/.test(v)) name = v.trim();
    }
  }
  if (code && name && !seen.has(code)) { seen.add(code); out.push({ code, name }); }

  Object.values(node).forEach(v => {
    if (v && typeof v === 'object') collectStocksFromJson(v, out, seen, (depth || 0) + 1);
  });
  return out;
}

/**
 * HTML 원문에서 코드·종목명 쌍을 뽑는다.
 * Next.js가 데이터를 self.__next_f.push([1,"...\"itemCode\":\"005930\"..."]) 형태로
 * 실어 보내기 때문에 따옴표가 이스케이프돼 있다. \\? 를 곳곳에 넣어 두 경우를 다 받는다.
 * 순서는 등장 순서 = 시가총액 순위 순서를 그대로 따른다.
 */
function extractStocksFromText(text) {
  const out = [];
  const seen = new Set();
  const push = (code, name) => {
    if (!/^\d{6}$/.test(code)) return;
    const n = String(name).replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).trim();
    if (!n || seen.has(code)) return;
    seen.add(code);
    out.push({ code, name: n });
  };

  // 코드가 먼저 나오는 경우
  const re1 = /(?:item)?[Cc]ode\\?"\s*:\s*\\?"(\d{6})\\?"[\s\S]{0,300}?(?:stockName|itemName|name)\\?"\s*:\s*\\?"((?:[^"\\]|\\.){1,40}?)\\?"/g;
  // 이름이 먼저 나오는 경우
  const re2 = /(?:stockName|itemName)\\?"\s*:\s*\\?"((?:[^"\\]|\\.){1,40}?)\\?"[\s\S]{0,300}?(?:item)?[Cc]ode\\?"\s*:\s*\\?"(\d{6})\\?"/g;

  let m;
  while ((m = re1.exec(text)) !== null) push(m[1], m[2]);
  if (!out.length) { while ((m = re2.exec(text)) !== null) push(m[2], m[1]); }
  return out;
}

/** 예전 마크업: /item/main.naver?code=XXXXXX 앵커 */
function extractStocksFromAnchors(html) {
  const $ = cheerio.load(html);
  const out = [];
  const seen = new Set();
  $('a[href*="/item/main.naver?code="]').each((_, a) => {
    const m = ($(a).attr('href') || '').match(/code=(\d{6})/);
    if (!m) return;
    const code = m[1];
    const name = $(a).text().replace(/\s+/g, ' ').trim();
    if (!name || seen.has(code)) return;
    seen.add(code);
    out.push({ code, name });
  });
  return out;
}

const MARKET_NAME = ['KOSPI', 'KOSDAQ'];

/** 시가총액 순위 페이지/ API 후보 목록. 위에서부터 시도해 처음 성공한 것을 쓴다. */
function marketCapSources(page, sosok, perPage) {
  const mk = MARKET_NAME[sosok];
  return [
    {
      name: 'mobile-api',
      url: `https://m.stock.naver.com/api/stocks/marketValue/${mk}?page=${page}&pageSize=${perPage}`,
      parse: (text) => {
        let j;
        try { j = JSON.parse(text); } catch { return []; }
        return collectStocksFromJson(j, [], new Set(), 0);
      },
    },
    {
      name: 'embedded-json',
      url: `https://finance.naver.com/sise/sise_market_sum.naver?sosok=${sosok}&page=${page}`,
      parse: (text) => extractStocksFromText(text),
    },
    {
      name: 'legacy-anchors',
      url: `https://finance.naver.com/sise/sise_market_sum.naver?sosok=${sosok}&page=${page}`,
      parse: (text) => extractStocksFromAnchors(text),
    },
  ];
}

/** 마지막 스캔에서 어느 경로가 먹혔는지 — /api/diag에서 보여준다. */
let LAST_UNIVERSE_SOURCE = null;

async function fetchMarketCapPage(page, sosok, perPage) {
  sosok = sosok === 1 ? 1 : 0; // 0=코스피, 1=코스닥
  const sources = marketCapSources(page, sosok, perPage || 50);
  const tried = [];
  for (const src of sources) {
    try {
      const text = await withRetry(() => fetchHtml(src.url), 2, 600);
      const rows = src.parse(text);
      if (rows.length) {
        LAST_UNIVERSE_SOURCE = src.name;
        return rows;
      }
      tried.push(`${src.name}: 0건`);
    } catch (e) {
      tried.push(`${src.name}: ${e.message}`);
    }
  }
  throw new Error(tried.join(' | '));
}

/**
 * 마지막으로 성공한 시가총액 순위. 12시간 캐시와 달리 만료가 없다.
 *
 * 겪은 문제: 낮에는 잘 되다가 저녁에 "시가총액 순위를 가져오지 못했습니다"로 죽었다.
 * 시가총액 상위 100~150위 구성은 하루 사이에 거의 안 바뀌는데, 네이버가 잠깐
 * 막거나 점검에 들어가면 스캔 전체가 통째로 실패했다. 그럴 바엔 좀 지난 목록으로라도
 * 돌리는 게 낫다 — 대신 응답에 stale 표시를 남겨서 오래된 목록임을 알 수 있게 한다.
 */
const LAST_GOOD_UNIVERSE = new Map(); // key -> { list, at }

// 단일 시장(코스피 또는 코스닥) 안에서 시가총액 상위 n개를 모은다.
async function fetchMarketCapSingle(n, sosok) {
  const marketName = sosok === 1 ? 'kosdaq' : 'kospi';
  const cacheKey = 'universe:' + marketName + ':' + n;
  const cached = histCacheGet(cacheKey); // 하루 단위로 바뀌어도 무방 — 12시간 캐시 재사용
  if (cached) return cached;

  const perPage = 50;
  const pages = Math.ceil(n / perPage);
  // 실패 이유를 삼키지 않는다 — 어디서 왜 막혔는지 알아야 고칠 수 있다.
  const errors = [];
  // 유니버스를 크게 잡으면 페이지가 수십 장이 된다. 한꺼번에 던지면 차단을 부르므로
  // 5장씩 끊어서 받는다.
  const results = [];
  const PAGE_BATCH = 5;
  for (let start = 0; start < pages; start += PAGE_BATCH) {
    const batch = [];
    for (let i = start; i < Math.min(pages, start + PAGE_BATCH); i++) {
      batch.push(fetchMarketCapPage(i + 1, sosok, perPage)
        .catch(e => { errors.push(`p${i + 1}: ${e.message}`); return []; }));
    }
    results.push(...await Promise.all(batch));
    // 빈 페이지가 연속으로 나오면 그 시장의 끝에 도달한 것 — 더 받지 않는다.
    if (results.slice(-PAGE_BATCH).every(r => r.length === 0)) break;
  }
  const seen = new Set();
  const merged = [];
  for (const rows of results) {
    for (const r of rows) {
      if (seen.has(r.code)) continue;
      seen.add(r.code);
      merged.push({ ...r, market: marketName === 'kosdaq' ? 'KOSDAQ' : 'KOSPI' });
    }
  }
  const out = merged.slice(0, n);

  if (out.length) {
    histCacheSet(cacheKey, out);
    LAST_GOOD_UNIVERSE.set(cacheKey, { list: out, at: Date.now() });
    return out;
  }

  // 한 종목도 못 건졌다 → 마지막 성공 목록으로 대체한다.
  const fallback = LAST_GOOD_UNIVERSE.get(cacheKey);
  if (fallback) {
    const ageH = Math.round((Date.now() - fallback.at) / 3600000 * 10) / 10;
    console.error(`시가총액 순위 수집 실패(${marketName}) — ${ageH}시간 전 목록으로 대체. 원인: ${errors.join(' | ') || '알 수 없음'}`);
    const stale = fallback.list.slice();
    stale.staleHours = ageH;
    return stale;
  }
  const e = new Error(`시가총액 순위(${marketName}) 수집 실패 — ${errors.join(' | ') || '페이지는 받았으나 종목 링크를 하나도 찾지 못함(마크업 변경 가능성)'}`);
  e.universeFailure = true;
  throw e;
}

/**
 * market: 'KOSPI'(기본) | 'KOSDAQ' | 'ALL'.
 * 'ALL'은 진짜 통합 시가총액 순위가 아니다 — 코스피·코스닥 각 시장 안에서의
 * 순위를 절반씩 가져와 이어붙인 것이다(코스닥은 1위 기업도 코스피 중위권보다
 * 작은 경우가 많아서, 시가총액 숫자 자체를 비교해 하나로 재정렬하려면 그 값을
 * 따로 파싱해야 하는데 여기서는 하지 않는다). "코스닥도 후보에 들어오게"
 * 하는 목적에는 이 정도로 충분하다.
 */
async function fetchMarketCapUniverse(n, market) {
  market = market === 'KOSDAQ' ? 'KOSDAQ' : market === 'ALL' ? 'ALL' : 'KOSPI';
  if (market === 'ALL') {
    const half = Math.ceil(n / 2);
    // 한쪽 시장이 실패해도 다른 쪽만으로 스캔은 돌린다 — 둘 다 실패할 때만 던진다.
    const [k, d] = await Promise.allSettled([
      fetchMarketCapSingle(half, 0),
      fetchMarketCapSingle(half, 1),
    ]);
    const kospi = k.status === 'fulfilled' ? k.value : [];
    const kosdaq = d.status === 'fulfilled' ? d.value : [];
    if (!kospi.length && !kosdaq.length) {
      throw new Error('시가총액 순위 수집 실패 — 코스피: '
        + (k.reason ? k.reason.message : '빈 결과') + ' / 코스닥: '
        + (d.reason ? d.reason.message : '빈 결과'));
    }
    const out = [...kospi, ...kosdaq].slice(0, n);
    out.staleHours = kospi.staleHours || kosdaq.staleHours || undefined;
    return out;
  }
  return fetchMarketCapSingle(n, market === 'KOSDAQ' ? 1 : 0);
}

/* ───────────────────────── 스크리너: 수급(기관·외국인 순매매) ─────────────────────────
 *
 * "네이버 금융 > 종목 > 외국인·기관 매매동향"(frgn.naver) 페이지 하나에
 * 최근 거래일 20일치 날짜·종가·거래량·기관순매매·외국인순매매가 실려 있다.
 * 헤더 셀 텍스트로 "기관"/"외국인"/"거래량" 열의 위치를 찾아서 읽기 때문에,
 * 열 순서가 바뀌어도 헤더 문구만 같으면 버틴다.
 */

/**
 * 필드명 후보 여러 개 중 실제로 존재하는 키를 찾는다.
 * 실제 응답(m.stock.naver.com/api/stock/{code}/trend, 2026-12)으로 확인된 필드명은
 * organPureBuyQuant(기관 순매수), foreignerPureBuyQuant(외국인 순매수),
 * accumulatedTradingVolume(거래량), closePrice(종가), bizdate(날짜)다.
 * 정확한 키 대신 "organ+buy가 같이 들어감" 같은 느슨한 매칭을 쓰는 이유는,
 * 네이버가 필드명을 조금 바꿔도(예: Quant → Amt) 계속 버티게 하기 위해서다.
 * 매칭이 안 되면 /api/flow-raw로 실제 응답을 보고 검색 키워드를 조정한다.
 */
function pickField(row, mustIncludeAll) {
  const keys = Object.keys(row || {});
  const key = keys.find(k => {
    const lk = k.toLowerCase();
    return mustIncludeAll.every(s => lk.includes(s.toLowerCase()));
  });
  return key ? row[key] : undefined;
}
function pickDate(row) {
  const keys = Object.keys(row || {});
  const key = keys.find(k => /date/i.test(k));
  return key ? row[key] : undefined;
}

async function fetchInvestorFlow(code, days) {
  const N = days || 5;
  const cacheKey = 'flow:' + code + ':' + N;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const url = `https://m.stock.naver.com/api/stock/${code}/trend?pageSize=20&page=1`;
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://m.stock.naver.com/' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); }
  catch { throw new Error('JSON 파싱 실패: ' + text.slice(0, 150)); }

  // 응답이 배열인지, {result:[...]}인지, {result:{rows:[...]}}인지 아직 실제로 못 봤다 — 셋 다 시도.
  const raw = Array.isArray(j) ? j
    : Array.isArray(j.result) ? j.result
    : (j.result && Array.isArray(j.result.rows)) ? j.result.rows
    : (Array.isArray(j.rows)) ? j.rows
    : [];

  const rows = raw.map(row => {
    const rawDate = String(pickDate(row) ?? '');
    const m = rawDate.match(/(\d{4})\D?(\d{2})\D?(\d{2})/);
    const date = m ? `${m[1]}-${m[2]}-${m[3]}` : null;
    const volume = toNum(pickField(row, ['volume']));
    const foreignNet = toNum(pickField(row, ['foreign', 'buy']) ?? pickField(row, ['foreign', 'net']));
    const instNet = toNum(pickField(row, ['organ', 'buy']) ?? pickField(row, ['inst', 'net']));
    return { date, volume, instNet, foreignNet };
  }).filter(r => r.date);
  rows.sort((a, b) => a.date.localeCompare(b.date));

  const recentForFlow = rows.slice(-N);
  const recentForVol = rows.slice(-20);
  const flowSum = recentForFlow.reduce((s, r) => s + (r.instNet || 0) + (r.foreignNet || 0), 0);
  const volSumRecent = recentForFlow.reduce((s, r) => s + (r.volume || 0), 0);
  const volAvg20 = recentForVol.length ? recentForVol.reduce((s, r) => s + (r.volume || 0), 0) / recentForVol.length : null;
  const lastVol = rows.length ? rows[rows.length - 1].volume : null;
  const volumeRatio = (volAvg20 && lastVol != null) ? lastVol / volAvg20 : null;
  const flowStrength = volSumRecent > 0 ? flowSum / volSumRecent : null;

  const out = {
    code, url, rows, flowSum, flowStrength, volumeRatio, volAvg20, lastVol,
    hasData: rows.length > 0 && rows.some(r => r.instNet != null || r.foreignNet != null),
  };
  cacheSet(cacheKey, out);
  return out;
}

/* ───────────────────────── 스크리너: 스캔 오케스트레이터 ───────────────────────── */

const SCREEN_BATCH = 8;

/**
 * 값 배열을 각 값의 백분위(0~1)로 바꾼다. 제일 작은 값이 0, 제일 큰 값이 1.
 * 저평가 정도·수급강도·거래량비율처럼 단위가 다른 지표를 하나의 점수로
 * 합치기 전에, 같은 유니버스 안에서의 "상대적 순위"로 맞추는 용도다.
 * 값이 1개 이하면 비교 대상이 없으므로 전부 1로 취급한다.
 */
function percentileRanks(values) {
  const n = values.length;
  if (n <= 1) return values.map(() => 1);
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
  const ranks = new Array(n);
  order.forEach((origIdx, sortedPos) => { ranks[origIdx] = sortedPos / (n - 1); });
  return ranks;
}

// ROE가 요구수익률을 이 정도(%p) 이내로만 넘으면 "경계선"으로 본다.
// 상승장(w가 높을수록)에서는 이런 종목일수록 요구수익률 가정을 조금만 바꿔도
// 적정주가가 크게 흔들린다 — 실제로 신용등급 기본값을 BBB-에서 AA로
// 바꾸자 결과가 통째로 달라진 종목들이 있어서 넣은 안전장치다.
const THIN_MARGIN_PCT = 3;

async function screenOne(item, opt) {
  try {
    const [fund, flow] = await Promise.all([
      getFundamentals(item.code),
      fetchInvestorFlow(item.code, opt.flowDays),
    ]);
    // "데이터 부족" 한마디로 뭉뚱그리면 무엇이 빠졌는지 알 수 없어 원인 추적이 안 된다.
    // 어느 항목이 비었는지 남겨서 화면에 집계로 보여준다.
    const missing = [];
    if (!fund.price) missing.push('현재가');
    if (!fund.equityEok) missing.push('자기자본');
    if (!fund.shares) missing.push('발행주식수');
    if (fund.roe.some(v => v == null)) missing.push('ROE 3년');
    if (missing.length) {
      return { code: item.code, name: item.name, skipped: '데이터 부족: ' + missing.join('·') };
    }
    const sharesOut = fund.shares - (fund.treasury || 0);
    const fv = fairValue(fund.equityEok, fund.roe[0], fund.roe[1], fund.roe[2], opt.kbasePct, opt.regime, sharesOut);
    if (fv.fairPrice == null || fv.roeW <= fv.k * 100) {
      return { code: item.code, name: item.name, skipped: 'ROE가 요구수익률 이하(초과이익 없음)' };
    }
    const gap = gapPct(fund.price, fv.fairPrice);
    const flowOk = flow.hasData && flow.flowStrength != null && flow.volumeRatio != null;
    const marginPct = Math.round((fv.roeW - fv.k * 100) * 100) / 100;

    return {
      code: item.code,
      name: fund.name || item.name,
      market: item.market || null,
      price: fund.price,
      fairPrice: Math.round(fv.fairPrice),
      gapPct: gap,
      flowStrength: flow.flowStrength,
      volumeRatio: flow.volumeRatio,
      flowSum: flow.flowSum,
      flowDataAvailable: flowOk,
      undervalued: gap != null && gap < 0,
      marginPct,
      thinMargin: marginPct < THIN_MARGIN_PCT,
    };
  } catch (e) {
    return { code: item.code, name: item.name, skipped: e.message };
  }
}

async function runScreen(opt) {
  const today = kstDate();
  const cacheKey = 'screen:' + JSON.stringify(opt) + ':' + today;
  const cached = histCacheGet(cacheKey);
  if (cached) return cached;

  const universe = await fetchMarketCapUniverse(opt.universeN, opt.market);
  if (!universe.length) {
    throw new Error('시가총액 순위를 가져오지 못했습니다. /api/diag로 어느 소스가 막혔는지 확인하십시오.');
  }
  const results = [];
  for (let i = 0; i < universe.length; i += SCREEN_BATCH) {
    const batch = universe.slice(i, i + SCREEN_BATCH);
    const r = await Promise.all(batch.map(item => screenOne(item, opt)));
    results.push(...r);
  }

  const scored = results.filter(r => !r.skipped);
  const skippedCount = results.length - scored.length;

  // 제외 사유를 집계한다. 전부 제외됐을 때 어디가 끊겼는지 바로 보이도록.
  const skipTally = {};
  results.filter(r => r.skipped).forEach(r => {
    const key = String(r.skipped).slice(0, 60);
    skipTally[key] = (skipTally[key] || 0) + 1;
  });
  const skipReasons = Object.entries(skipTally)
    .sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([reason, count]) => ({ reason, count }));

  // 어느 조건에서 다 떨어지는지 바로 보이게, 단계별로 몇 개가 남는지 센다.
  const funnel = {
    scored: scored.length,
    undervalued: scored.filter(r => r.undervalued).length,
    passedGap: scored.filter(r => r.undervalued && r.gapPct <= -opt.minGapPct).length,
    flowDataAvailable: scored.filter(r => r.flowDataAvailable).length,
    passedFlow: scored.filter(r => r.flowDataAvailable && r.flowStrength >= opt.minFlowStrength).length,
    passedVolume: scored.filter(r => r.flowDataAvailable && r.volumeRatio >= opt.minVolumeRatio).length,
  };

  // 저평가·수급강도·거래량비율 세 조건을 전부 동시에 넘겨야 하는 방식(AND 게이트)은
  // 각 조건을 통과하는 종목군이 우연히 안 겹치면 0개가 나온다 — 실제로 겪은 문제다.
  // 그래서 절대 기준(최소 저평가폭 등)은 "켜고 싶으면 켜는" 선택적 사전 필터로만 쓰고,
  // 그 필터를 통과한 종목들 안에서는 세 지표를 각각 백분위로 바꿔 가중합한 점수로
  // 순위를 매긴다 — 매일 "그나마 제일 나은 3개"가 나오게 하려는 목적이다.
  //
  // 코스피+코스닥을 한 유니버스로 합쳐서 매기면, 그날그날 우연히 한쪽 시장이
  // TOP3를 싹쓸이할 수 있다(코스닥 종목이 하나도 안 뽑히는 날이 있었다).
  // market이 'ALL'이면 이 함수를 시장별로 따로 호출해서 각자 TOP3를 뽑는다.
  const rankPool = (list) => {
    const filtered = list.filter(r =>
      r.undervalued &&
      r.gapPct <= -opt.minGapPct &&
      r.flowDataAvailable &&
      r.flowStrength >= opt.minFlowStrength &&
      r.volumeRatio >= opt.minVolumeRatio
    );
    const pGap = percentileRanks(filtered.map(r => -r.gapPct));      // 클수록 더 저평가
    const pFlow = percentileRanks(filtered.map(r => r.flowStrength));
    const pVol = percentileRanks(filtered.map(r => r.volumeRatio));
    filtered.forEach((r, i) => {
      r.score = opt.weightGap * pGap[i] + opt.weightFlow * pFlow[i] + opt.weightVolume * pVol[i];
      r.score = Math.round(r.score * 1000) / 1000;
    });
    filtered.sort((a, b) => b.score - a.score); // 점수 높은 순
    return filtered;
  };

  let out;
  if (opt.market === 'ALL') {
    const poolKospi = rankPool(scored.filter(r => r.market === 'KOSPI'));
    const poolKosdaq = rankPool(scored.filter(r => r.market === 'KOSDAQ'));
    const candidatesKospi = poolKospi.slice(0, 3);
    const candidatesKosdaq = poolKosdaq.slice(0, 3);
    out = {
      date: today,
      universeSize: universe.length,
      universeStaleHours: universe.staleHours ?? null,
      consideredCount: scored.length,
      skippedCount,
      skipReasons,
      passedCount: poolKospi.length + poolKosdaq.length,
      funnel,
      candidatesKospi,
      candidatesKosdaq,
      runnerUpsKospi: poolKospi.slice(3, 13),
      runnerUpsKosdaq: poolKosdaq.slice(3, 13),
      // 코스피/코스닥 구분 없이 보고 싶을 때를 위해 합친 것도 같이 준다.
      // 성과검증에 기록되는 것도 이 합쳐진 목록이라, 시장 통합으로 스캔하면
      // 코스피 TOP3 + 코스닥 TOP3가 함께(최대 6종목) 추천 기록에 남는다.
      candidates: [...candidatesKospi, ...candidatesKosdaq],
      runnerUps: [...poolKospi.slice(3, 13), ...poolKosdaq.slice(3, 13)],
      opt,
    };
  } else {
    const pool = rankPool(scored);
    out = {
      date: today,
      universeSize: universe.length,
      universeStaleHours: universe.staleHours ?? null,
      consideredCount: scored.length,
      skippedCount,
      skipReasons,
      passedCount: pool.length,
      funnel,
      candidates: pool.slice(0, 3),
      runnerUps: pool.slice(3, 13), // 참고용으로 좀 더 보여줌
      opt,
    };
  }

  // 성과검증은 부가 기능이다 — 여기서 실패해도(Upstash 설정 오류 등) 스캔 결과 자체는
  // 정상적으로 돌려줘야 한다. 실패는 조용히 넘어가되, 원인 파악용으로 콘솔에는 남긴다.
  try {
    await recordRecommendation(today, opt, out.candidates, 'value');
  } catch (e) {
    console.error('추천 기록 저장 실패(스캔 결과에는 영향 없음):', e.message);
  }
  histCacheSet(cacheKey, out);
  return out;
}

/* ═════════════════════ 모멘텀 스크리너 (사용자 정의 조건식) ═════════════════════
 *
 * 저평가·수급 스크리너는 재무 데이터로 순위를 매기기 때문에, 분기 실적이 바뀌기
 * 전까지는 며칠을 돌려도 거의 같은 종목이 나온다(실제로 이틀 연속 같은 6종목).
 * 이쪽은 일봉 지표의 "그날의 돌파"를 보므로
 * 후보가 매일 바뀐다. 두 탭은 성격이 반대라 같이 쓰는 편이 낫다.
 *
 * 데이터: 종목당 일봉 약 120거래일. 네이버 차트 API(요청 1건)를 먼저 쓰고,
 * 형식이 바뀌어 실패하면 기존 시세 HTML 페이지(요청 여러 건)로 자동 대체한다.
 *
 * 조건식 자체는 이 파일에 없다 — loadMomentumConfig()가 환경변수나 로컬 파일에서 읽어온다.
 */

const OHLCV_BATCH = 6;
const OHLCV_DAYS = 200;      // 달력일 기준 — 지표 워밍업에 필요한 거래일 확보용

/* ───────────── 조건 정의 불러오기 ─────────────
 *
 * 조건식은 이 저장소 안에 두지 않는다. 저장소가 공개되면 조건식도 같이 공개되기 때문이다.
 * 우선순위:
 *   1) 환경변수 MOMENTUM_CONDITIONS  (JSON 문자열) — Render 배포용
 *   2) conditions.local.json          (.gitignore에 등록됨) — 로컬 개발용
 *   3) 없으면 조건 없음 — 스캔은 돌아가지만 조건 판정 없이 섹터·거래량만으로 순위를 매긴다.
 *
 * 코드에는 기본 조건식을 넣지 않는다. 여기에 적어두면 숨기는 의미가 없다.
 */
let MOM_CONFIG_CACHE = null;

function normalizeConditions(raw) {
  if (!raw || !Array.isArray(raw.conditions)) return { label: null, conditions: [], source: raw.source };
  const seen = new Set();
  const conditions = raw.conditions
    .filter(c => c && c.key != null && (c.indicator || (Array.isArray(c.any) && c.any.length)))
    .map((c, idx) => ({
      key: String(c.key || String.fromCharCode(65 + idx)),
      indicator: String(c.indicator),
      params: c.params && typeof c.params === 'object' ? c.params : {},
      type: String(c.type || 'above'),
      level: Number.isFinite(Number(c.level)) ? Number(c.level) : null,  // rising/falling은 level이 없다
      bars: c.bars ? Number(c.bars) : undefined,
      offset: c.offset ? Number(c.offset) : undefined,   // "2봉전" 판정
      tol: c.tol != null ? Number(c.tol) : undefined,    // within 허용폭
      any: Array.isArray(c.any) ? c.any : undefined,     // (A or B or C) 묶음
      desc: c.desc ? String(c.desc) : null,
    }))
    .filter(c => c.indicator || (c.any && c.any.length))
    .filter(c => { if (seen.has(c.key)) return false; seen.add(c.key); return true; })
    .slice(0, 12);
  return { label: raw.label ? String(raw.label) : null, conditions, source: raw.source };
}

function loadMomentumConfig() {
  if (MOM_CONFIG_CACHE) return MOM_CONFIG_CACHE;
  let raw = null;
  const env = (process.env.MOMENTUM_CONDITIONS || '').trim();
  if (env) {
    try { raw = JSON.parse(env); raw.source = 'env'; }
    catch (e) { console.error('MOMENTUM_CONDITIONS 파싱 실패 — JSON 형식을 확인하십시오:', e.message); }
  }
  if (!raw) {
    try {
      const p = path.join(__dirname, 'conditions.local.json');
      if (fs.existsSync(p)) { raw = JSON.parse(fs.readFileSync(p, 'utf8')); raw.source = 'file'; }
    } catch (e) {
      console.error('conditions.local.json 읽기 실패:', e.message);
    }
  }
  MOM_CONFIG_CACHE = normalizeConditions(raw || { source: 'none' });
  return MOM_CONFIG_CACHE;
}

/** 'YYYYMMDD' → 'YYYY-MM-DD' */
function dashDate(s) {
  return String(s).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
}
function ymd(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/**
 * 네이버 차트 API. 응답이 정식 JSON이 아니라 작은따옴표가 섞인 JS 배열 리터럴이라
 * JSON.parse가 안 된다. 행 패턴을 정규식으로 훑어 뽑는다 — 컬럼이 하나 늘거나
 * 헤더 문구가 바뀌어도 앞의 6개 값(날짜·시가·고가·저가·종가·거래량)만 맞으면 버틴다.
 */
async function fetchOhlcvChartApi(code, days) {
  const end = new Date();
  const start = new Date(Date.now() - days * 86400000);
  const url = `https://api.finance.naver.com/siseJson.naver?symbol=${code}&requestType=1`
    + `&startTime=${ymd(start)}&endTime=${ymd(end)}&timeframe=day`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://finance.naver.com/' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} — chart api`);
  const text = await res.text();

  const rows = [];
  const re = /\[\s*["']?(\d{8})["']?\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const [, d, o, h, l, c, v] = m;
    const bar = {
      date: dashDate(d),
      open: Number(o), high: Number(h), low: Number(l),
      close: Number(c), volume: Number(v),
    };
    if (bar.close > 0 && bar.high > 0 && bar.low > 0) rows.push(bar);
  }
  if (rows.length < 30) throw new Error('차트 API 응답에서 일봉을 충분히 읽지 못함 (' + rows.length + '개)');
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return rows;
}

/** 대체 경로: 기존 일별시세 HTML 표. 한 페이지에 10거래일이라 페이지를 여러 번 받는다. */
async function fetchOhlcvPageHtml(code, page) {
  const url = `https://finance.naver.com/item/sise_day.naver?code=${code}&page=${page}`;
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);
  const out = [];
  $('tr').each((_, tr) => {
    const tds = $(tr).children('td');
    if (tds.length < 7) return;
    const dm = $(tds[0]).text().trim().match(/^(\d{4})\.(\d{2})\.(\d{2})$/);
    if (!dm) return;
    // 열 순서: 날짜 | 종가 | 전일비 | 시가 | 고가 | 저가 | 거래량
    const close = toNum($(tds[1]).text());
    const open = toNum($(tds[3]).text());
    const high = toNum($(tds[4]).text());
    const low = toNum($(tds[5]).text());
    const volume = toNum($(tds[6]).text());
    if (close == null || high == null || low == null) return;
    out.push({ date: `${dm[1]}-${dm[2]}-${dm[3]}`, open: open ?? close, high, low, close, volume: volume ?? 0 });
  });
  return out;
}

async function fetchOhlcvHtml(code, needBars) {
  const pages = Math.ceil(needBars / 10) + 1;
  const results = [];
  for (let p = 1; p <= pages; p += 5) {
    const batch = [];
    for (let k = p; k < p + 5 && k <= pages; k++) batch.push(k);
    const r = await Promise.all(batch.map(n => fetchOhlcvPageHtml(code, n).catch(() => [])));
    r.forEach(rows => results.push(...rows));
  }
  const byDate = new Map();
  results.forEach(r => byDate.set(r.date, r));
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchOhlcv(code, calendarDays) {
  const days = calendarDays || OHLCV_DAYS;
  const cacheKey = 'ohlcv:' + code + ':' + days;
  const cached = histCacheGet(cacheKey);
  if (cached) return cached;

  let bars, source = 'chart-api';
  try {
    bars = await fetchOhlcvChartApi(code, days);
  } catch (e) {
    // HTML 대체 경로는 한 페이지에 10거래일이라 길게 받으면 요청이 폭증한다.
    // 백테스트처럼 긴 기간이 필요할 때는 차트 API가 사실상 유일한 경로다.
    source = 'html-fallback';
    bars = await fetchOhlcvHtml(code, Math.min(260, Math.round(days * 0.7)));
  }
  const out = { bars, source };
  histCacheSet(cacheKey, out);
  return out;
}

/* ───────────── 업종(섹터) 매핑과 섹터 강도 ─────────────
 *
 * "강한 섹터"를 사람 판단이 아니라 데이터로 정하기 위해, 네이버 업종 분류를 받아
 * 유니버스 종목을 업종별로 묶은 뒤 구성종목의 최근 수익률 평균으로 순위를 매긴다.
 * 업종 목록 1건 + 업종별 상세 약 40건 = 하루 한 번만 받으면 되므로 12시간 캐시한다.
 */

/**
 * 업종 목록을 API에서 받는다.
 *
 * 네이버가 업종 페이지도 Next.js로 재구축해 HTML에서 링크가 사라졌다(2026-09).
 * 대신 이 API가 업종 번호·이름·구성종목수·당일 등락률까지 한 번에 준다.
 * 응답: { groups: [{ no, name, totalCount, changeRate, riseCount, fallCount }] }
 */
/**
 * 업종 목록. 한 번에 20개씩만 주므로 페이지를 넘겨가며 다 받는다.
 *
 * 응답의 totalCount가 전체 업종 수를 알려주므로 그걸 기준으로 멈춘다.
 * 파라미터 이름이 판마다 달라 404가 나기도 해서, 통하는 형태를 한 번 찾아
 * 그 형태로 계속 넘긴다.
 */
async function fetchSectorListApi() {
  const base = 'https://m.stock.naver.com/api/stocks/industry';
  const shapes = [
    (p) => `${base}?page=${p}`,
    (p) => `${base}?page=${p}&pageSize=100`,
    (p) => `${base}?pageSize=100&page=${p}`,
    () => base,
  ];

  const parse = (j) => {
    const groups = j?.groups || j?.result?.groups || j?.industries || [];
    return Array.isArray(groups) ? groups : [];
  };

  let shape = null, first = null, lastErr = null;
  for (const f of shapes) {
    try {
      const j = await fetchJson(f(1));
      if (parse(j).length) { shape = f; first = j; break; }
    } catch (e) { lastErr = e; }
  }
  if (!first) throw lastErr || new Error('업종 API에서 groups를 찾지 못했습니다');

  const all = [...parse(first)];
  const total = toNum(first.totalCount) ?? null;
  const perPage = all.length;

  // 페이지를 넘길 수 있는 형태였고, 아직 덜 받았으면 이어서 받는다.
  if (shape !== shapes[3] && perPage > 0 && total && all.length < total) {
    const pages = Math.min(12, Math.ceil(total / perPage));   // 과도한 요청 방지
    for (let p = 2; p <= pages; p++) {
      try {
        const more = parse(await fetchJson(shape(p)));
        if (!more.length) break;
        all.push(...more);
      } catch { break; }
    }
  }

  const seen = new Set();
  return all
    .filter(g => g && g.no != null && g.name && !seen.has(String(g.no)) && seen.add(String(g.no)))
    .map(g => ({
      no: String(g.no),
      name: String(g.name).trim(),
      memberCount: toNum(g.totalCount) ?? null,
      changeRate: toNum(g.changeRate),
    }));
}

/** 업종별 구성종목을 API에서 받는다. */
/** 업종별 구성종목. 이쪽도 20개씩 끊겨 오므로 페이지를 넘겨 다 받는다. */
async function fetchSectorMembersApi(no) {
  const base = `https://m.stock.naver.com/api/stocks/industry/${no}`;
  const pick = (j) => {
    const list = j?.stocks || j?.result?.stocks || j?.items || j?.stockList || [];
    const out = [];
    (Array.isArray(list) ? list : []).forEach(x => {
      const m = String(x.itemCode || x.code || x.reutersCode || '').match(/\d{6}/);
      if (m) out.push(m[0]);
    });
    return out;
  };

  const codes = [];
  const seen = new Set();
  for (let p = 1; p <= 10; p++) {
    let got = null;
    for (const u of [`${base}?page=${p}`, `${base}?page=${p}&pageSize=100`, (p === 1 ? base : null)]) {
      if (!u) continue;
      try { got = pick(await fetchJson(u)); if (got.length) break; } catch { /* 다음 형태 */ }
    }
    if (!got || !got.length) break;
    let added = 0;
    got.forEach(c => { if (!seen.has(c)) { seen.add(c); codes.push(c); added++; } });
    if (added === 0) break;          // 같은 페이지가 반복되면 중단
  }
  return codes;
}

async function fetchSectorList() {
  const url = 'https://finance.naver.com/sise/sise_group.naver?type=upjong';
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);
  const out = [];
  const seen = new Set();
  $('a[href*="sise_group_detail"]').each((_, a) => {
    const href = $(a).attr('href') || '';
    const m = href.match(/no=(\d+)/);
    if (!m) return;
    const no = m[1];
    if (seen.has(no)) return;
    const name = $(a).text().replace(/\s+/g, ' ').trim();
    if (!name) return;
    seen.add(no);
    out.push({ no, name });
  });
  return out;
}

/**
 * 업종 분류를 종목별 API에서 거꾸로 모은다.
 *
 * 업종 목록 페이지가 재구축돼 0건이 나올 때를 위한 대체 경로다.
 * 종목마다 요청이 하나씩 더 붙지만, 어차피 유니버스는 캐시돼 있고
 * 업종 매핑도 12시간 캐시라 하루 한 번만 부담이 생긴다.
 */
async function fetchSectorMapFromStocks(codes) {
  const byCode = {};
  const counts = {};
  const BATCH = 6;
  for (let i = 0; i < codes.length; i += BATCH) {
    const batch = codes.slice(i, i + BATCH);
    await Promise.all(batch.map(async (code) => {
      try {
        const j = await fetchJson(`https://m.stock.naver.com/api/stock/${code}/integration`);
        // 업종명이 industryCodeType.industryName 등 어디에 있든 찾아낸다.
        const name = findStringByKey(j, /industryname|업종/i, 0);
        if (name && name.length <= 30) {
          byCode[code] = name;
          counts[name] = (counts[name] || 0) + 1;
        }
      } catch { /* 개별 실패는 무시 — 일부만 있어도 섹터 강도는 낸다 */ }
    }));
  }
  const sectors = Object.entries(counts).map(([name, memberCount]) => ({ no: name, name, memberCount }));
  return { byCode, sectors };
}

async function fetchSectorMembers(no) {
  const url = `https://finance.naver.com/sise/sise_group_detail.naver?type=upjong&no=${no}`;
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);
  const codes = new Set();
  $('a[href*="/item/main.naver?code="]').each((_, a) => {
    const m = ($(a).attr('href') || '').match(/code=(\d{6})/);
    if (m) codes.add(m[1]);
  });
  return [...codes];
}

/** { byCode: {code: 업종명}, sectors: [{no, name, memberCount}] } */
async function fetchSectorMap() {
  const cached = histCacheGet('sectormap');
  if (cached) return cached;

  // 1순위: 업종 API. HTML 페이지가 재구축된 뒤로 이쪽이 유일하게 살아 있다.
  try {
    const groups = await fetchSectorListApi();
    const byCode = {};
    const sectors = [];
    for (let i = 0; i < groups.length; i += 6) {
      const batch = groups.slice(i, i + 6);
      const res = await Promise.all(batch.map(g => fetchSectorMembersApi(g.no).catch(() => [])));
      batch.forEach((g, k) => {
        res[k].forEach(c => { if (!byCode[c]) byCode[c] = g.name; });
        sectors.push({ no: g.no, name: g.name, memberCount: res[k].length || g.memberCount, changeRate: g.changeRate });
      });
    }
    if (Object.keys(byCode).length) {
      const out = { byCode, sectors, source: 'industry-api', fetchedAt: new Date().toISOString() };
      histCacheSet('sectormap', out);
      return out;
    }
    // 구성종목을 못 받아도 업종 목록만으로는 의미가 없다 — 다음 경로로 넘어간다.
  } catch (e) {
    console.error('업종 API 실패:', e.message);
  }

  const list = await fetchSectorList().catch(() => []);

  // 업종 목록 페이지도 죽었으면 종목별 API로 거꾸로 모은다.
  if (!list.length) {
    const universe = histCacheGet('universe:kospi:150') || histCacheGet('universe:kospi:100') || [];
    const universe2 = histCacheGet('universe:kosdaq:150') || histCacheGet('universe:kosdaq:100') || [];
    const codes = [...universe, ...universe2].map(x => x.code).slice(0, 300);
    if (codes.length) {
      const alt = await fetchSectorMapFromStocks(codes);
      const out2 = { ...alt, source: 'per-stock', fetchedAt: new Date().toISOString() };
      histCacheSet('sectormap', out2);
      return out2;
    }
    const empty = { byCode: {}, sectors: [], source: 'none', fetchedAt: new Date().toISOString() };
    histCacheSet('sectormap', empty);
    return empty;
  }

  const byCode = {};
  const sectors = [];
  for (let i = 0; i < list.length; i += 6) {
    const batch = list.slice(i, i + 6);
    const res = await Promise.all(batch.map(s => fetchSectorMembers(s.no).catch(() => [])));
    batch.forEach((s, k) => {
      const codes = res[k];
      codes.forEach(c => { if (!byCode[c]) byCode[c] = s.name; });
      sectors.push({ no: s.no, name: s.name, memberCount: codes.length });
    });
  }
  const out = { byCode, sectors, source: 'group-page', fetchedAt: new Date().toISOString() };
  histCacheSet('sectormap', out);
  return out;
}

/* ───────────── 스캔 본체 ───────────── */

async function evaluateOne(item, opt, config) {
  try {
    const { bars, source } = await fetchOhlcv(item.code);
    const ev = MC.evaluate(bars, config, { barsAgo: opt.barsAgo });
    if (!ev.ok) return { code: item.code, name: item.name, market: item.market, skipped: ev.reason };
    return { code: item.code, name: item.name, market: item.market || null, source, ...ev };
  } catch (e) {
    return { code: item.code, name: item.name, market: item.market, skipped: e.message };
  }
}

/**
 * 강한 업종 / 약한 업종을 겹치지 않게 자른다.
 *
 * 예전에는 위 8개·아래 5개를 그냥 잘라서, 업종이 4개뿐일 때 같은 업종이
 * 양쪽에 다 나왔다. 나눌 만큼 많지 않으면 약한 업종은 아예 비운다.
 */
function splitSectorRanks(sorted) {
  const n = sorted.length;
  if (n < 6) return { top: sorted.slice(0, 8), bottom: [] };   // 갈라 봐야 의미 없음
  const topN = Math.min(8, Math.ceil(n / 2));
  return {
    top: sorted.slice(0, topN),
    bottom: sorted.slice(topN).slice(-5).reverse(),
  };
}

/** 유니버스 평가 결과를 업종별로 묶어 "섹터 강도"를 매긴다. */
function computeSectorStrength(rows, sectorByCode, minMembers) {
  const groups = new Map();
  rows.forEach(r => {
    const name = sectorByCode[r.code];
    if (!name) return;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(r);
  });
  const list = [];
  groups.forEach((members, name) => {
    const r5 = members.map(m => m.ret5).filter(v => v != null);
    const r20 = members.map(m => m.ret20).filter(v => v != null);
    const above = members.filter(m => m.ma20 != null && m.close > m.ma20).length;
    if (!r5.length) return;
    const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
    list.push({
      name,
      memberCount: members.length,
      ret5: Math.round(mean(r5) * 100) / 100,
      ret20: r20.length ? Math.round(mean(r20) * 100) / 100 : null,
      aboveMa20Pct: Math.round((above / members.length) * 100),
      reliable: members.length >= (minMembers || 3),
    });
  });

  // 강도 점수 = 5일 수익률 백분위 70% + 20일 수익률 백분위 30%.
  // 단기 돌파를 찾는 스크리너라 최근 5일에 더 비중을 뒀다.
  const scored = list.filter(s => s.reliable);
  const p5 = MC.percentileRanks(scored.map(s => s.ret5));
  const p20 = MC.percentileRanks(scored.map(s => s.ret20 == null ? 0 : s.ret20));
  scored.forEach((s, i) => { s.strength = Math.round((0.7 * p5[i] + 0.3 * p20[i]) * 1000) / 1000; });
  scored.sort((a, b) => b.strength - a.strength);

  const strengthByName = {};
  scored.forEach(s => { strengthByName[s.name] = s.strength; });
  // 구성종목이 적어 순위에서 뺀 업종은 중립(0.5)으로 둔다.
  list.filter(s => !s.reliable).forEach(s => { s.strength = 0.5; strengthByName[s.name] = 0.5; });

  return { sectors: scored, allSectors: list, strengthByName };
}

/**
 * 최종 후보에만 적정주가를 붙인다.
 *
 * 재무 조회는 종목당 요청이 여러 건이라 유니버스 전체(수백~수천)에 돌리면
 * 스캔이 몇 배로 느려진다. 순위가 정해진 뒤 상위 몇 종목에만 얹어서,
 * 모멘텀 신호와 밸류에이션을 한 화면에서 같이 보게 하는 정도로 쓴다.
 */
async function attachFairValue(list, opt) {
  if (!list.length) return list;
  const BATCH = 3;
  for (let i = 0; i < list.length; i += BATCH) {
    const batch = list.slice(i, i + BATCH);
    await Promise.all(batch.map(async (c) => {
      try {
        const fund = await getFundamentals(c.code);
        if (!fund.equityEok || !fund.shares || fund.roe.some(v => v == null)) {
          c.fairNote = '재무 데이터 부족';
          return;
        }
        const sharesOut = fund.shares - (fund.treasury || 0);
        const fv = fairValue(fund.equityEok, fund.roe[0], fund.roe[1], fund.roe[2],
                             opt.kbasePct, opt.regime, sharesOut);
        if (fv.fairPrice == null) { c.fairNote = '적정주가 계산 불가'; return; }
        c.fairPrice = Math.round(fv.fairPrice);
        c.roeW = Math.round(fv.roeW * 100) / 100;
        c.marginPct = Math.round((fv.roeW - fv.k * 100) * 100) / 100;
        // 계산 근거를 같이 내보낸다. 적정주가가 터무니없이 나올 때 어디서 비롯됐는지
        // 숫자를 보고 판단할 수 있어야 한다.
        c.fairInputs = {
          roe: fund.roe, equityEok: round2(fund.equityEok), bps: round2(fund.bps),
          shares: fund.shares, equityNote: fund.equityNote,
        };
        // 괴리율은 화면에 띄운 종가 기준으로 계산해야 카드 안에서 앞뒤가 맞는다.
        c.gapPct = round2(gapPct(c.close, fv.fairPrice));

        /* 경고 순서는 "더 위험한 것부터". S-RIM은 ROE가 영원히 유지된다고 가정하므로
         * ROE가 높을수록 값이 기하급수로 커진다. 조선·반도체처럼 실적이 크게 출렁이는
         * 업종에서는 이 가정이 무너져서 적정주가가 몇 배로 부풀려진다. */
        if (fv.roeW <= fv.k * 100) c.fairNote = 'ROE가 요구수익률 이하 (초과이익 없음)';
        else if (fv.roeW >= 20) c.fairNote = 'ROE ' + c.roeW + '%가 계속 유지된다는 가정 — 경기민감주면 과대평가';
        else if (c.gapPct != null && c.gapPct <= -50) c.fairNote = '괴리율이 과도합니다 — 계산 근거를 확인하십시오';
        else if (fund.equityNote && /BPS/.test(fund.equityNote)) c.fairNote = '자기자본이 BPS 기반 추정값';
      } catch (e) {
        c.fairNote = '재무 조회 실패';
      }
    }));
  }
  return list;
}

async function runMomentum(opt) {
  const today = kstDate();
  const config = loadMomentumConfig();
  const cacheKey = 'mom:' + JSON.stringify(opt) + ':' + today;
  const cached = histCacheGet(cacheKey);
  if (cached) return cached;

  const universe = await fetchMarketCapUniverse(opt.universeN, opt.market);
  if (!universe.length) throw new Error('시가총액 순위를 가져오지 못했습니다. /api/diag로 어느 소스가 막혔는지 확인하십시오.');

  // 업종 매핑은 실패해도 스캔 자체는 계속한다(섹터 가중치만 중립이 된다).
  let sectorMap = { byCode: {}, sectors: [] };
  let sectorError = null;
  if (opt.weightSector > 0 || opt.keywords.length) {
    try { sectorMap = await fetchSectorMap(); }
    catch (e) { sectorError = e.message; }
  }

  const results = [];
  for (let i = 0; i < universe.length; i += OHLCV_BATCH) {
    const batch = universe.slice(i, i + OHLCV_BATCH);
    results.push(...await Promise.all(batch.map(it => evaluateOne(it, opt, config))));
  }

  const rows = results.filter(r => !r.skipped);
  const skippedCount = results.length - rows.length;
  rows.forEach(r => { r.sector = sectorMap.byCode[r.code] || null; });

  const sectorInfo = computeSectorStrength(rows, sectorMap.byCode, 3);

  // ── 시장 국면 (유니버스 전체의 상태로 읽는다 — 지수를 따로 받지 않아도 된다)
  const withMa = rows.filter(r => r.ma20 != null);
  const aboveMa20Pct = withMa.length ? Math.round((withMa.filter(r => r.close > r.ma20).length / withMa.length) * 100) : null;
  const withMa60 = rows.filter(r => r.ma60 != null);
  const aboveMa60Pct = withMa60.length ? Math.round((withMa60.filter(r => r.close > r.ma60).length / withMa60.length) * 100) : null;
  const r5s = rows.map(r => r.ret5).filter(v => v != null);
  const avgRet5 = r5s.length ? Math.round((r5s.reduce((s, v) => s + v, 0) / r5s.length) * 100) / 100 : null;
  const regime = aboveMa20Pct == null ? 'unknown'
    : aboveMa20Pct >= 65 ? 'strong'
    : aboveMa20Pct >= 45 ? 'neutral' : 'weak';

  // 조건별 통과 수는 조건 정의에서 키를 읽어 만든다 — 코드에 조건이 박혀 있지 않다.
  const condCount = config.conditions.length;
  const byCondition = {};
  config.conditions.forEach(c => { byCondition[c.key] = rows.filter(r => r.conds && r.conds[c.key]).length; });
  const funnel = {
    evaluated: rows.length,
    byCondition,
    strict: rows.filter(r => r.strict).length,
    nearMiss: condCount > 1 ? rows.filter(r => r.passCount === condCount - 1).length : 0,
    liquidityPassed: rows.filter(r => r.avgTurnoverEok == null || r.avgTurnoverEok >= opt.minTurnoverEok).length,
  };

  // ── 점수: 조건충족수 · 섹터강도 · 거래량비율 백분위의 가중합 + 테마 키워드 가점
  const kw = opt.keywords.map(k => k.trim()).filter(Boolean);
  const matchKeyword = (r) => kw.some(k => (r.name || '').includes(k) || (r.sector || '').includes(k));

  const rankPool = (list) => {
    // minPassCount는 "조건 몇 개 이상"인데, 조건 개수보다 크게 잡히면 아무것도 안 남는다.
    const minPass = Math.min(opt.minPassCount, condCount);
    const filtered = list.filter(r =>
      (r.avgTurnoverEok == null || r.avgTurnoverEok >= opt.minTurnoverEok) &&
      r.passCount >= minPass
    );
    const pVol = MC.percentileRanks(filtered.map(r => r.volumeRatio == null ? 0 : r.volumeRatio));
    filtered.forEach((r, i) => {
      r.sectorStrength = r.sector ? (sectorInfo.strengthByName[r.sector] ?? 0.5) : 0.5;
      r.volumePct = Math.round(pVol[i] * 1000) / 1000;
      r.keywordHit = matchKeyword(r);
      r.score = Math.round((
        opt.weightCond * (condCount ? r.passCount / condCount : 0) +
        opt.weightSector * r.sectorStrength +
        opt.weightVolume * pVol[i] +
        (r.keywordHit ? opt.weightKeyword : 0)
      ) * 1000) / 1000;
    });
    // 조건식을 전부 만족한 종목(strict)을 무조건 앞에 세우고, 그 안에서 점수순.
    filtered.sort((a, b) => (Number(b.strict) - Number(a.strict)) || (b.score - a.score));
    return filtered;
  };

  // 지표 이름을 응답에 박아두지 않는다 — 조건 키(A, B…)와 그 값만 넘기고,
  // 무슨 지표인지는 조건 정의를 읽을 수 있는 사람(=소유자)만 알 수 있다.
  const slim = (r) => ({
    code: r.code, name: r.name, market: r.market, sector: r.sector,
    date: r.date, close: r.close,
    conds: r.conds, values: r.values, passCount: r.passCount, condCount: r.condCount, strict: r.strict,
    volumeRatio: round2(r.volumeRatio), avgTurnoverEok: round2(r.avgTurnoverEok),
    ret1: round2(r.ret1), ret5: round2(r.ret5), ret20: round2(r.ret20),
    aboveMa20: r.ma20 == null ? null : r.close > r.ma20,
    sectorStrength: r.sectorStrength, keywordHit: r.keywordHit, score: r.score,
    price: r.close, // 성과검증이 price 필드를 쓴다
  });

  const poolKospi = rankPool(rows.filter(r => r.market === 'KOSPI')).map(slim);
  const poolKosdaq = rankPool(rows.filter(r => r.market === 'KOSDAQ')).map(slim);
  const N = opt.topN;

  const topKospi = poolKospi.slice(0, N);
  const topKosdaq = poolKosdaq.slice(0, N);
  if (opt.withFairValue) {
    await attachFairValue([...topKospi, ...topKosdaq], opt);
  }

  const out = {
    date: today,
    barsAgo: opt.barsAgo,
    asOfBarDate: rows.length ? rows[0].date : null,
    universeSize: universe.length,
    universeStaleHours: universe.staleHours ?? null,
    consideredCount: rows.length,
    skippedCount,
    conditionsConfigured: condCount > 0,
    conditionSource: config.source || 'none',
    funnel,
    market: {
      regime, aboveMa20Pct, aboveMa60Pct, avgRet5,
      strictCount: funnel.strict,
      condCount,
    },
    sectorTop: splitSectorRanks(sectorInfo.sectors).top,
    sectorBottom: splitSectorRanks(sectorInfo.sectors).bottom,
    sectorError,
    candidatesKospi: topKospi,
    candidatesKosdaq: topKosdaq,
    runnerUpsKospi: poolKospi.slice(N, N + 10),
    runnerUpsKosdaq: poolKosdaq.slice(N, N + 10),
    candidates: [...topKospi, ...topKosdaq],
    opt,
  };

  try {
    await recordRecommendation(today, opt, out.candidates, 'momentum');
  } catch (e) {
    console.error('모멘텀 추천 기록 저장 실패(스캔 결과에는 영향 없음):', e.message);
  }
  histCacheSet(cacheKey, out);
  return out;
}

function round2(v) {
  return (v == null || !isFinite(v)) ? null : Math.round(v * 100) / 100;
}

/* ═════════════════════ 미국장 모멘텀 스크리너 ═════════════════════
 *
 * 한국장 탭과 조건식·지표는 같고 데이터 출처만 다르다.
 * 미국은 기관·외국인 일별 순매수 공개 자료가 없어 수급 축을 만들 수 없다.
 * 그래서 축이 셋이다 — 조건 충족 · 섹터 강도 · 거래량 급증. 여기에 적정주가를 얹는다.
 *
 * 유니버스는 두 방식 중에 고른다.
 *   시가총액 상위 — 안정적이지만 움직이는 중소형주를 놓친다.
 *   거래대금 상위 — 잘 움직이는 종목이 들어오지만 작전주 위험이 있다.
 *
 * 작전주 대책은 유니버스 단계에서 건다: 주가 하한, 시가총액 하한, 비주식 종목 제외,
 * 그리고 결정적으로 "20일 평균" 거래대금으로 거른다. 나스닥 스크리너가 주는 거래량은
 * 당일 값이라 하루 띄운 종목이 상위에 오는데, 20일 평균을 내면 그런 종목은 밀려난다.
 * 그 평균은 어차피 받아오는 일봉에서 직접 계산한다.
 */

const US_BATCH = 3;          // 야후 한도(체감 초당 2건)를 넘지 않도록
const US_BATCH_PAUSE_MS = 350;

async function fetchUsUniverse(opt) {
  const cacheKey = 'us-universe:' + opt.mode + ':' + opt.minPrice + ':' + opt.minMarketCapM;
  const cached = histCacheGet(cacheKey);
  if (cached) return cached;

  const rows = await US.fetchUsScreenerRows();
  const built = US.buildUsUniverse(rows, opt);
  histCacheSet(cacheKey, built);
  return built;
}

async function evaluateUsOne(item, opt, config) {
  try {
    const cacheKey = 'us-ohlcv:' + item.code;
    let got = histCacheGet(cacheKey);
    if (!got) {
      got = await US.fetchUsBars(item.code);
      histCacheSet(cacheKey, got);
    }
    const ev = MC.evaluate(got.bars, config, { barsAgo: opt.barsAgo });
    if (!ev.ok) return { ...item, skipped: ev.reason };
    return { ...item, source: got.source, ...ev };
  } catch (e) {
    return { ...item, skipped: e.message };
  }
}

/**
 * 미국 후보에 적정주가를 얹는다.
 *
 * 한국장과 계산식은 같지만 ROE가 최근 12개월 한 개뿐이라 3년 가중평균 대신
 * 같은 값을 세 번 넣는다(= 최근 ROE가 유지된다는 가정). 그래서 신뢰도가 낮고,
 * 카드에 그 사실을 함께 표시한다.
 */
async function attachUsFairValue(list, opt) {
  for (const c of list) {
    try {
      const f = await US.fetchUsFundamentals(c.code);
      if (f.equityUsd == null || f.roePct == null || !f.shares) {
        c.fairNote = '재무 데이터 부족';
        continue;
      }
      // fairValue는 자기자본을 1e8 단위로 받는다(한국은 억원). USD도 같은 배율로 맞추면
      // 주당 값은 달러로 그대로 나온다.
      const fv = fairValue(f.equityUsd / 1e8, f.roePct, f.roePct, f.roePct,
                           opt.kbasePct, opt.regime, f.shares);
      if (fv.fairPrice == null) { c.fairNote = '적정주가 계산 불가'; continue; }
      c.fairPrice = Math.round(fv.fairPrice * 100) / 100;
      c.roeW = Math.round(fv.roeW * 100) / 100;
      c.gapPct = round2(gapPct(c.close, fv.fairPrice));
      c.fairNote = fv.roeW <= fv.k * 100
        ? 'ROE가 요구수익률 이하 (초과이익 없음)'
        : 'ROE는 최근 12개월 값 하나 (3년 평균 아님)';
    } catch (e) {
      c.fairNote = '재무 조회 실패';
    }
    await US.sleep(200);   // quoteSummary도 같은 한도를 공유한다
  }
  return list;
}

async function runUsMomentum(opt) {
  const today = kstDate();
  const config = loadMomentumConfig();
  const cacheKey = 'us-mom:' + JSON.stringify(opt) + ':' + today;
  const cached = histCacheGet(cacheKey);
  if (cached) return cached;

  const universe = await fetchUsUniverse(opt);
  if (!universe.list.length) throw new Error('미국 유니버스가 비었습니다. /api/us-universe-raw로 확인하십시오.');

  // 후보군은 목표보다 넉넉히 잡는다. 아래에서 20일 평균 거래대금으로 다시 거를 것이라,
  // 여기서 딱 맞게 자르면 필터를 통과한 종목이 모자라게 된다.
  const poolSize = Math.min(universe.list.length, Math.round(opt.universeN * opt.poolMultiplier));
  const pool = universe.list.slice(0, poolSize);

  const results = [];
  for (let i = 0; i < pool.length; i += US_BATCH) {
    const batch = pool.slice(i, i + US_BATCH);
    results.push(...await Promise.all(batch.map(it => evaluateUsOne(it, opt, config))));
    if (i + US_BATCH < pool.length) await US.sleep(US_BATCH_PAUSE_MS);
  }

  const rows = results.filter(r => !r.skipped);
  const skippedCount = results.length - rows.length;

  // ── 진짜 유동성 필터: 당일이 아니라 20일 평균 거래대금
  const minTurnoverUsd = opt.minTurnoverM * 1e6;
  const liquid = rows.filter(r => (r.avgTurnoverEok == null) || (r.avgTurnoverEok * 1e8 >= minTurnoverUsd));

  // ── 신규 상장 제외 (지표 워밍업만으로는 SPAC 합병 직후를 못 거른다)
  const seasoned = liquid.filter(r => !opt.minListedYears
    || !r.ipoYear || (new Date().getFullYear() - r.ipoYear) >= opt.minListedYears);

  const condCount = config.conditions.length;
  const byCondition = {};
  config.conditions.forEach(c => { byCondition[c.key] = rows.filter(r => r.conds && r.conds[c.key]).length; });
  const funnel = {
    universeAfterPrefilter: universe.list.length,
    fetched: pool.length,
    evaluated: rows.length,
    byCondition,
    strict: rows.filter(r => r.strict).length,
    nearMiss: condCount > 1 ? rows.filter(r => r.passCount === condCount - 1).length : 0,
    liquidityPassed: liquid.length,
    seasonedPassed: seasoned.length,
    prefilterRejected: universe.rejected,
  };

  // ── 섹터 강도 (나스닥 스크리너가 준 GICS 섹터를 그대로 쓴다)
  const sectorByCode = {};
  rows.forEach(r => { if (r.sector) sectorByCode[r.code] = r.sector; });
  const sectorInfo = computeSectorStrength(rows, sectorByCode, 3);

  const withMa = rows.filter(r => r.ma20 != null);
  const aboveMa20Pct = withMa.length ? Math.round((withMa.filter(r => r.close > r.ma20).length / withMa.length) * 100) : null;
  const withMa60 = rows.filter(r => r.ma60 != null);
  const aboveMa60Pct = withMa60.length ? Math.round((withMa60.filter(r => r.close > r.ma60).length / withMa60.length) * 100) : null;
  const r5s = rows.map(r => r.ret5).filter(v => v != null);
  const avgRet5 = r5s.length ? Math.round((r5s.reduce((s, v) => s + v, 0) / r5s.length) * 100) / 100 : null;
  const regimeRead = aboveMa20Pct == null ? 'unknown'
    : aboveMa20Pct >= 65 ? 'strong' : aboveMa20Pct >= 45 ? 'neutral' : 'weak';

  const kw = opt.keywords.map(k => k.trim().toLowerCase()).filter(Boolean);
  const matchKeyword = (r) => kw.some(k =>
    (r.name || '').toLowerCase().includes(k)
    || (r.sector || '').toLowerCase().includes(k)
    || (r.industry || '').toLowerCase().includes(k));

  const eligible = seasoned.filter(r => r.passCount >= Math.min(opt.minPassCount, condCount));
  const pVol = MC.percentileRanks(eligible.map(r => r.volumeRatio == null ? 0 : r.volumeRatio));
  eligible.forEach((r, i) => {
    r.sectorStrength = r.sector ? (sectorInfo.strengthByName[r.sector] ?? 0.5) : 0.5;
    r.volumePct = Math.round(pVol[i] * 1000) / 1000;
    r.keywordHit = matchKeyword(r);
    r.score = Math.round((
      opt.weightCond * (condCount ? r.passCount / condCount : 0) +
      opt.weightSector * r.sectorStrength +
      opt.weightVolume * pVol[i] +
      (r.keywordHit ? opt.weightKeyword : 0)
    ) * 1000) / 1000;
  });
  eligible.sort((a, b) => (Number(b.strict) - Number(a.strict)) || (b.score - a.score));

  const slim = (r) => ({
    code: r.code, name: r.name, market: 'US', sector: r.sector, industry: r.industry,
    date: r.date, close: r.close,
    conds: r.conds, values: r.values, passCount: r.passCount, condCount: r.condCount, strict: r.strict,
    volumeRatio: round2(r.volumeRatio),
    avgTurnoverM: r.avgTurnoverEok == null ? null : Math.round(r.avgTurnoverEok * 1e8 / 1e6),
    marketCapM: Math.round(r.marketCapUsd / 1e6),
    ret1: round2(r.ret1), ret5: round2(r.ret5), ret20: round2(r.ret20),
    aboveMa20: r.ma20 == null ? null : r.close > r.ma20,
    sectorStrength: r.sectorStrength, keywordHit: r.keywordHit, score: r.score,
    ipoYear: r.ipoYear || null,
    price: r.close,
  });

  const ranked = eligible.map(slim);
  const top = ranked.slice(0, opt.topN);
  if (opt.withFairValue) await attachUsFairValue(top, opt);

  const out = {
    date: today,
    market: 'US',
    universeMode: opt.mode,
    barsAgo: opt.barsAgo,
    asOfBarDate: rows.length ? rows[0].date : null,
    universeSize: universe.list.length,
    fetchedCount: pool.length,
    consideredCount: rows.length,
    skippedCount,
    conditionsConfigured: condCount > 0,
    funnel,
    marketRead: { regime: regimeRead, aboveMa20Pct, aboveMa60Pct, avgRet5, strictCount: funnel.strict, condCount },
    sectorTop: splitSectorRanks(sectorInfo.sectors).top,
    sectorBottom: splitSectorRanks(sectorInfo.sectors).bottom,
    candidates: top,
    runnerUps: ranked.slice(opt.topN, opt.topN + 12),
    opt,
  };

  histCacheSet(cacheKey, out);
  return out;
}

/* ═════════════════════ 백테스트 ═════════════════════
 *
 * 조건식을 과거 봉에 되돌려 신호를 모두 찾고, 그 뒤 며칠이 어땠는지 센다.
 * 목적은 "좋은 조건식을 찾아내는 것"이 아니라 "조건을 바꿨을 때 나아졌는지
 * 알 수 있게 하는 것"이다. 승률만 보고 고르면 과거에만 맞는 조합을 고르게 되므로
 * 벤치마크·표본 수·검증 구간을 함께 낸다.
 */

/**
 * 추가 필터. 환경변수에 넣어둔 조건식은 그대로 두고, 여기서 하나씩 켜고 끄며
 * 무엇이 성적을 올리는지 비교한다. 앞서 이야기한 "추세 전환·거래대금·지지선"을
 * 조건 정의로 옮긴 것이다.
 */
const BACKTEST_FILTERS = {
  volumeSurge: {
    label: '거래량 급증 (20일 평균의 2.5배 이상)',
    conds: [{ key: 'V', indicator: 'volumeRatio', params: { n: 20 }, type: 'above', level: 2.5 }],
  },
  aboveMa20: {
    label: '종가가 20일선 위 (지지 확보)',
    conds: [{ key: 'M', indicator: 'closeVsMa', params: { n: 20 }, type: 'above', level: 100 }],
  },
  ma20Rising: {
    label: '20일선 상승 전환',
    conds: [{ key: 'R', indicator: 'ma', params: { n: 20 }, type: 'rising', bars: 1 }],
  },
  breakout5: {
    label: '최근 5일 고가 돌파',
    conds: [{ key: 'H', indicator: 'closeVsHigh', params: { n: 5 }, type: 'above', level: 100 }],
  },
  priorDrop: {
    label: '선행 하락 (60일 고점 대비 -15% 이하)',
    conds: [{ key: 'D', indicator: 'drawdown', params: { n: 60 }, type: 'below', level: -15 }],
  },
  notOverheated: {
    label: '당일 과열 배제 (상승률 10% 이하)',
    conds: [{ key: 'O', indicator: 'dayChange', params: {}, type: 'below', level: 10 }],
  },
  calmEnough: {
    label: '변동성 과다 배제 (ATR 10% 이하)',
    conds: [{ key: 'A', indicator: 'atrPct', params: { n: 14 }, type: 'below', level: 10 }],
  },

  /* ── 일목균형표 눌림 계열
   * 널리 참고되는 조건검색식을 그대로 옮긴 것이다. 논리는 "구름 위 상승추세에서
   * 기준선까지 눌린 자리를 잡는다"이고, 이는 실제 매매 방식(30분봉 기준선 대기)과
   * 같은 발상을 일봉으로 옮긴 것이다. 원식의 항목별로 켜고 끌 수 있게 나눠 뒀다.
   */
  ichiAboveTenkan2: {
    label: '[일목] 2봉전 종가가 전환선 위',
    conds: [{ key: 'T', indicator: 'closeVsTenkan', params: {}, type: 'above', level: 100, offset: 2 }],
  },
  ichiNearKijun: {
    label: '[일목] 종가·저가·시가 중 하나가 기준선 1% 이내 (눌림)',
    conds: [{
      key: 'K',
      any: [
        { indicator: 'closeVsKijun', params: {}, type: 'within', level: 100, tol: 1 },
        { indicator: 'lowVsKijun', params: {}, type: 'within', level: 100, tol: 1 },
        { indicator: 'openVsKijun', params: {}, type: 'within', level: 100, tol: 1 },
      ],
    }],
  },
  ichiAboveCloud: {
    label: '[일목] 종가가 선행스팬1·2 위 (구름 위)',
    conds: [
      { key: 'S1', indicator: 'closeVsSpanA', params: {}, type: 'above', level: 100 },
      { key: 'S2', indicator: 'closeVsSpanB', params: {}, type: 'above', level: 100 },
    ],
  },
  bullCandle: {
    label: '당일 양봉 (시가 < 종가)',
    conds: [{ key: 'G', indicator: 'candleBody', params: {}, type: 'above', level: 100 }],
  },
  ma120Up: {
    label: '120일선 2봉 연속 상승',
    conds: [{ key: 'L', indicator: 'ma', params: { n: 120 }, type: 'rising', bars: 2 }],
  },
  ma240Up: {
    label: '240일선 2봉 연속 상승',
    conds: [{ key: 'P', indicator: 'ma', params: { n: 240 }, type: 'rising', bars: 2 }],
  },
  newHigh120: {
    label: '20봉 이내에 120봉 신고가 발생',
    conds: [{ key: 'Q', indicator: 'newHighAge', params: { n: 120 }, type: 'below', level: 20 }],
  },
  turnoverSpike: {
    label: '20봉 이내 거래대금 500억 이상 1회 (미국은 백만$ 기준이라 값 조정 필요)',
    conds: [{ key: 'N', indicator: 'maxTurnoverM', params: { n: 20 }, type: 'above', level: 50000 }],
  },
  volumeSurge500: {
    label: '20봉 이내 전봉 거래량 대비 500% 이상 1회',
    conds: [{ key: 'W', indicator: 'maxVolumeSurge', params: { n: 20 }, type: 'above', level: 500 }],
  },
};

/** 기본 조건식 + 켜둔 추가 필터를 합쳐 하나의 조건 정의로 만든다. */
function buildBacktestConfig(filterNames, useBaseConditions) {
  const base = useBaseConditions ? loadMomentumConfig().conditions : [];
  // 필터 하나가 조건 여러 개를 담을 수 있다(구름 위 = 선행스팬1·2 둘 다처럼).
  const extra = [];
  (filterNames || []).forEach(n => {
    const f = BACKTEST_FILTERS[n];
    if (f) extra.push(...(f.conds || []));
  });
  const seen = new Set();
  const conditions = [...base, ...extra].filter(c => {
    if (seen.has(c.key)) return false;
    seen.add(c.key);
    return true;
  });
  return { label: '백테스트', conditions };
}

async function runBacktest(opt) {
  const config = buildBacktestConfig(opt.filters, opt.useBaseConditions);
  if (!config.conditions.length) {
    throw new Error('조건이 하나도 없습니다. 기본 조건식을 켜거나 추가 필터를 고르십시오.');
  }

  // 유니버스 — 스캔과 같은 경로를 쓴다. 백테스트는 오래 걸리므로 기본을 작게 잡는다.
  let universe;
  if (opt.market === 'US') {
    const built = await fetchUsUniverse({
      mode: opt.usMode, minPrice: opt.usMinPrice, minMarketCapM: opt.usMinMarketCapM,
    });
    universe = built.list.slice(0, opt.universeN);
  } else {
    universe = await fetchMarketCapUniverse(opt.universeN, opt.market);
  }
  if (!universe.length) throw new Error('유니버스가 비었습니다.');

  const perStock = [];
  const failures = [];
  const BATCH = opt.market === 'US' ? 3 : 6;

  for (let i = 0; i < universe.length; i += BATCH) {
    const batch = universe.slice(i, i + BATCH);
    const got = await Promise.all(batch.map(async (item) => {
      try {
        const res = opt.market === 'US'
          ? await (async () => {
              const key = 'us-ohlcv-long:' + item.code + ':' + opt.yahooRange;
              let g = histCacheGet(key);
              if (!g) {
                // 야후가 막히면 네이버·Stooq로 넘어가도록 공통 경로를 쓴다.
                // 예전에는 여기서 야후만 직접 불러서, 스크리너는 되는데 백테스트만 죽었다.
                g = await US.fetchUsBars(item.code, opt.yahooRange);
                histCacheSet(key, g);
              }
              return g;
            })()
          : await fetchOhlcv(item.code, opt.krCalendarDays);
        const bars = res.bars;
        if (bars.length < opt.warmupBars + opt.holdDays + 20) {
          return { code: item.code, name: item.name, error: '일봉 ' + bars.length + '개로는 부족' };
        }
        const trades = BT.simulateOne(bars, config, opt);
        return {
          code: item.code, name: item.name, trades,
          benchmark: BT.benchmarkReturns(bars, opt),
          barCount: bars.length, firstDate: bars[0].date, lastDate: bars[bars.length - 1].date,
        };
      } catch (e) {
        return { code: item.code, name: item.name, error: e.message };
      }
    }));
    got.forEach(g => { if (g.error) failures.push(g); else perStock.push(g); });
    if (opt.market === 'US' && i + BATCH < universe.length) await US.sleep(350);
  }

  if (!perStock.length) {
    throw new Error('일봉을 하나도 받지 못했습니다. ' + (failures[0]?.error || ''));
  }

  const agg = BT.aggregate(perStock, opt);
  const dates = perStock.map(s => s.firstDate).filter(Boolean).sort();

  return {
    market: opt.market,
    conditions: config.conditions.map(c => ({
      key: c.key, indicator: c.indicator, params: c.params, type: c.type,
      level: c.level, bars: c.bars, offset: c.offset, tol: c.tol,
      any: c.any ? c.any.map(x => x.indicator) : undefined,
    })),
    filtersUsed: opt.filters,
    useBaseConditions: opt.useBaseConditions,
    universeSize: universe.length,
    stocksUsed: perStock.length,
    stocksFailed: failures.length,
    failureSample: failures.slice(0, 5),
    dataFrom: dates[0] || null,
    dataTo: perStock[0]?.lastDate || null,
    splitDate: opt.splitDate,
    rules: {
      holdDays: opt.holdDays, targetPct: opt.targetPct, stopPct: opt.stopPct,
      minPassCount: Math.min(opt.minPassCount, config.conditions.length),
      entry: opt.pullbackPct > 0
        ? `신호일 종가 대비 -${opt.pullbackPct}% 지정가, ${opt.pullbackWaitBars}봉 안에 안 닿으면 진입 안 함`
        : '신호 다음 봉 시가',
      pullbackPct: opt.pullbackPct, pullbackWaitBars: opt.pullbackWaitBars,
      addOn: opt.addOnDropPct > 0
        ? `진입가 대비 -${opt.addOnDropPct}%에서 나머지 매수 (1차 ${Math.round(opt.firstWeight * 100)}%), 목표·손절은 새 평단 기준`
        : '1회 매수',
      addOnDropPct: opt.addOnDropPct, firstWeight: opt.firstWeight,
      exitPriority: '같은 날 목표·손절 동시 도달 시 손절로 계산',
    },
    ...agg,
  };
}

/**
 * 조합 탐색.
 *
 * 일봉은 한 번만 받고 조건별 참/거짓도 종목마다 한 번만 만든다.
 * 그 뒤로는 조합마다 불린 배열을 AND로 합치기만 하므로 수백 조합도 금방 끝난다.
 */
async function runComboSearch(opt) {
  const base = opt.useBaseConditions ? loadMomentumConfig().conditions : [];

  // 조건 풀: 기본 조건식 + 모든 추가 필터. 키가 겹치지 않게 필터마다 접두어를 붙인다.
  const pool = [...base];
  const filterConds = {};   // filterId -> [조건키]
  Object.entries(BACKTEST_FILTERS).forEach(([id, f]) => {
    const keys = [];
    (f.conds || []).forEach((c, i) => {
      const key = 'f_' + id + (i ? '_' + i : '');
      pool.push({ ...c, key });
      keys.push(key);
    });
    filterConds[id] = keys;
  });
  if (!pool.length) throw new Error('조건이 하나도 없습니다.');

  // 유니버스 + 일봉
  let universe;
  if (opt.market === 'US') {
    const built = await fetchUsUniverse({ mode: opt.usMode, minPrice: opt.usMinPrice, minMarketCapM: opt.usMinMarketCapM });
    universe = built.list.slice(0, opt.universeN);
  } else {
    universe = await fetchMarketCapUniverse(opt.universeN, opt.market);
  }

  const prepared = [];
  const prepFailures = [];
  const BATCH = opt.market === 'US' ? 3 : 6;
  for (let i = 0; i < universe.length; i += BATCH) {
    const batch = universe.slice(i, i + BATCH);
    const got = await Promise.all(batch.map(async (item) => {
      try {
        const res = opt.market === 'US'
          ? await US.fetchUsBars(item.code, opt.yahooRange)
          : await fetchOhlcv(item.code, opt.krCalendarDays);
        const bars = res.bars;
        if (bars.length < opt.warmupBars + opt.holdDays + 20) {
          return { error: `일봉 ${bars.length}개로는 부족 (필요 ${opt.warmupBars + opt.holdDays + 20})`, code: item.code };
        }
        return {
          code: item.code, name: item.name,
          stock: BT.prepareStock(bars, pool),
          benchmark: BT.benchmarkReturns(bars, opt),
        };
      } catch (e) { return { error: e.message, code: item.code }; }
    }));
    got.forEach(g => {
      if (g && !g.error && g.stock) prepared.push(g);
      else if (g && g.error) prepFailures.push(g);
    });
    if (opt.market === 'US' && i + BATCH < universe.length) await US.sleep(350);
  }
  if (!prepared.length) {
    throw new Error('일봉을 하나도 받지 못했습니다. '
      + (prepFailures.length ? prepFailures[0].error : '유니버스 ' + universe.length + '종목 전부 봉 수 부족'));
  }

  // 조합 만들기 — 기본 조건식은 항상 포함하고 추가 필터만 조합한다.
  const baseKeys = base.map(c => c.key);
  const filterIds = Object.keys(filterConds).filter(id => filterConds[id].length);
  const combos = BT.subsets(filterIds, opt.maxFilters).map((ids, idx) => ({
    id: idx,
    filters: ids,
    keys: [...baseKeys, ...ids.flatMap(id => filterConds[id])],
  })).filter(c => c.keys.length > 0);

  const results = BT.evaluateCombos(prepared, combos, opt);
  const labels = {};
  Object.entries(BACKTEST_FILTERS).forEach(([id, f]) => { labels[id] = f.label; });

  const baseline = results.find(r => r.filters.length === 0) || null;
  const passed = results.filter(r => BT.passesGuards(r, opt));

  const sorters = {
    avg: (a, b) => (b.avgReturnPct ?? -99) - (a.avgReturnPct ?? -99),
    stop: (a, b) => (a.stopHitRatePct ?? 99) - (b.stopHitRatePct ?? 99),
    edge: (a, b) => (b.edgeVsBenchmarkPct ?? -99) - (a.edgeVsBenchmarkPct ?? -99),
    test: (a, b) => (b.testAvgPct ?? -99) - (a.testAvgPct ?? -99),
  };
  passed.sort(sorters[opt.objective] || sorters.avg);
  const top = passed.slice(0, 30);

  return {
    market: opt.market,
    objective: opt.objective,
    stocksUsed: prepared.length,
    universeSize: universe.length,
    combosTried: combos.length,
    combosPassed: passed.length,
    guards: {
      minTrades: opt.minTrades, minYearAvg: opt.minYearAvg,
      note: '검증 구간이 학습 구간의 40% 미만이거나, 표본 15건 이상인 해 중 하나라도 기준 아래면 탈락',
    },
    rules: { holdDays: opt.holdDays, targetPct: opt.targetPct, stopPct: opt.stopPct, pullbackPct: opt.pullbackPct },
    baseline,
    top: top.map(r => ({ ...r, filterLabels: r.filters.map(f => labels[f] || f) })),
    filterFrequency: BT.filterFrequency(top, labels),
    labels,
  };
}

app.get('/api/backtest/search', checkStatsAuth, async (req, res) => {
  const num = (raw, def) => {
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? n : def;
  };
  const market = ['KOSPI', 'KOSDAQ', 'ALL', 'US'].includes(req.query.market) ? req.query.market : 'KOSDAQ';
  const krDays = Math.min(1800, Math.max(300, Math.round(num(req.query.krDays, 1800))));

  const opt = {
    market,
    universeN: Math.min(200, Math.max(5, Math.round(num(req.query.n, 150)))),
    useBaseConditions: req.query.base !== '0',
    maxFilters: Math.min(4, Math.max(1, Math.round(num(req.query.maxFilters, 2)))),
    objective: ['avg', 'stop', 'edge', 'test'].includes(req.query.objective) ? req.query.objective : 'avg',
    minTrades: Math.max(10, Math.round(num(req.query.minTrades, 50))),
    minYearAvg: num(req.query.minYearAvg, 0),
    holdDays: Math.min(60, Math.max(1, Math.round(num(req.query.hold, 10)))),
    targetPct: Math.max(0.5, num(req.query.target, 6)),
    stopPct: Math.max(0.5, num(req.query.stop, 6)),
    pullbackPct: Math.max(0, num(req.query.pullback, 5)),
    pullbackWaitBars: Math.min(10, Math.max(1, Math.round(num(req.query.pullbackWait, 3)))),
    addOnDropPct: 0,
    warmupBars: Math.min(260, Math.max(60, Math.round(num(req.query.warmup, 250)))),
    krCalendarDays: krDays,
    yahooRange: ['1y', '2y', '5y', '10y'].includes(req.query.range) ? req.query.range : '5y',
    usMode: req.query.usMode === 'turnover' ? 'turnover' : 'marketCap',
    usMinPrice: Math.max(0, num(req.query.minPrice, 5)),
    usMinMarketCapM: Math.max(0, num(req.query.minMarketCap, 500)),
    splitDate: String(req.query.splitDate || '').match(/^\d{4}-\d{2}-\d{2}$/) ? req.query.splitDate : null,
  };
  if (!opt.splitDate) {
    const d = new Date();
    const span = market === 'US' ? ({ '1y': 365, '2y': 730, '5y': 1825, '10y': 3650 })[opt.yahooRange] : krDays;
    d.setDate(d.getDate() - Math.round(span / 3));
    opt.splitDate = d.toISOString().slice(0, 10);
  }

  try {
    res.json(await runComboSearch(opt));
  } catch (e) {
    res.status(502).json({ error: e.message, stack: (e.stack || '').split('\n').slice(0, 4) });
  }
});

app.get('/api/backtest/filters', checkStatsAuth, (req, res) => {
  const base = loadMomentumConfig();
  res.json({
    baseConditionCount: base.conditions.length,
    baseLabel: base.label,
    filters: Object.entries(BACKTEST_FILTERS).map(([id, f]) => ({ id, label: f.label })),
  });
});

app.get('/api/backtest', checkStatsAuth, async (req, res) => {
  const num = (raw, def) => {
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? n : def;
  };
  const market = ['KOSPI', 'KOSDAQ', 'ALL', 'US'].includes(req.query.market) ? req.query.market : 'ALL';
  const krDays = Math.min(1800, Math.max(300, Math.round(num(req.query.krDays, 1800))));

  const opt = {
    market,
    universeN: Math.min(200, Math.max(5, Math.round(num(req.query.n, 150)))),
    useBaseConditions: req.query.base !== '0',
    filters: String(req.query.filters || '').split(',').map(s => s.trim()).filter(Boolean),
    holdDays: Math.min(40, Math.max(1, Math.round(num(req.query.hold, 10)))),
    targetPct: Math.max(0.5, num(req.query.target, 6)),
    stopPct: Math.max(0.5, num(req.query.stop, 6)),
    minPassCount: Math.max(1, Math.round(num(req.query.minPass, 99))),   // 기본은 전부 충족
    warmupBars: Math.min(200, Math.max(60, Math.round(num(req.query.warmup, 80)))),
    // 눌림목 진입: 0이면 예전처럼 다음 봉 시가에 바로 산다.
    pullbackPct: Math.max(0, num(req.query.pullback, 5)),
    pullbackWaitBars: Math.min(10, Math.max(1, Math.round(num(req.query.pullbackWait, 3)))),
    // 분할매수: 0이면 1회 매수. 값을 주면 진입가 대비 그만큼 빠질 때 나머지를 더 산다.
    addOnDropPct: Math.max(0, num(req.query.addOn, 0)),
    firstWeight: Math.min(0.95, Math.max(0.05, num(req.query.firstWeight, 0.5))),
    splitDate: String(req.query.splitDate || '').match(/^\d{4}-\d{2}-\d{2}$/) ? req.query.splitDate : null,
    krCalendarDays: krDays,
    yahooRange: ['1y', '2y', '5y', '10y'].includes(req.query.range) ? req.query.range : '5y',
    usMode: req.query.usMode === 'turnover' ? 'turnover' : 'marketCap',
    usMinPrice: Math.max(0, num(req.query.minPrice, 5)),
    usMinMarketCapM: Math.max(0, num(req.query.minMarketCap, 500)),
  };

  // 검증 구간을 안 정했으면 데이터의 뒤 3분의 1을 자동으로 떼어 둔다.
  if (!opt.splitDate) {
    const d = new Date();
    const span = market === 'US' ? ({ '1y': 365, '2y': 730, '5y': 1825, '10y': 3650 })[opt.yahooRange] : krDays;
    d.setDate(d.getDate() - Math.round(span / 3));
    opt.splitDate = d.toISOString().slice(0, 10);
    opt.splitDateAuto = true;
  }

  try {
    res.json(await runBacktest(opt));
  } catch (e) {
    res.status(502).json({ error: e.message, stack: (e.stack || '').split('\n').slice(0, 4) });
  }
});

app.get('/api/us-momentum', checkStatsAuth, async (req, res) => {
  const numParam = (raw, def) => {
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? n : def;
  };

  let wCond = Math.max(0, numParam(req.query.weightCond, 40));
  let wSector = Math.max(0, numParam(req.query.weightSector, 30));
  let wVolume = Math.max(0, numParam(req.query.weightVolume, 10));
  let wKeyword = Math.max(0, numParam(req.query.weightKeyword, 20));
  const sum = wCond + wSector + wVolume + wKeyword;
  if (sum <= 0) { wCond = 0.4; wSector = 0.3; wVolume = 0.1; wKeyword = 0.2; }
  else { wCond /= sum; wSector /= sum; wVolume /= sum; wKeyword /= sum; }

  const opt = {
    mode: req.query.mode === 'turnover' ? 'turnover' : 'marketCap',
    universeN: Math.min(600, Math.max(20, Math.round(numParam(req.query.n, 300)))),
    poolMultiplier: Math.min(3, Math.max(1, numParam(req.query.poolMultiplier, 1.5))),
    barsAgo: numParam(req.query.barsAgo, 0) >= 1 ? 1 : 0,
    minPrice: Math.max(0, numParam(req.query.minPrice, 5)),
    minMarketCapM: Math.max(0, numParam(req.query.minMarketCap, 500)),
    minTurnoverM: Math.max(0, numParam(req.query.minTurnover, 20)),
    minListedYears: Math.max(0, numParam(req.query.minListedYears, 1)),
    minPassCount: Math.min(5, Math.max(0, Math.round(numParam(req.query.minPass, 3)))),
    topN: Math.min(10, Math.max(1, Math.round(numParam(req.query.topN, 6)))),
    keywords: String(req.query.keywords || '').split(/[,]+/).map(s => s.trim()).filter(Boolean).slice(0, 12),
    weightCond: wCond, weightSector: wSector, weightVolume: wVolume, weightKeyword: wKeyword,
    withFairValue: req.query.fairValue !== '0',
    regime: ['up', 'flat', 'down'].includes(req.query.regime) ? req.query.regime : 'up',
    // 미국 회사채 수준을 감안한 기본값. 한국(4.64%)보다 높게 잡는다.
    kbasePct: (() => { const v = numParam(req.query.kbase, 5.5); return v > 0 ? v : 5.5; })(),
  };

  try {
    res.json(await runUsMomentum(opt));
  } catch (e) {
    res.status(502).json({ error: e.message, stack: (e.stack || '').split('\n').slice(0, 4) });
  }
});

app.get('/api/us-universe-raw', checkStatsAuth, async (req, res) => {
  try {
    const rows = await US.fetchUsScreenerRows();
    const mode = req.query.mode === 'turnover' ? 'turnover' : 'marketCap';
    const built = US.buildUsUniverse(rows, {
      mode,
      minPrice: Number(req.query.minPrice) || 5,
      minMarketCapM: Number(req.query.minMarketCap) || 500,
    });
    res.json({
      rawCount: rows.length,
      afterFilter: built.list.length,
      sortedBy: built.sortedBy,
      rejected: built.rejected,
      sampleRawKeys: Object.keys(rows[0] || {}),
      top20: built.list.slice(0, 20),
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/us-fundamentals-raw/:symbol', checkStatsAuth, async (req, res) => {
  try {
    res.json(await US.fetchUsFundamentals(req.params.symbol));
  } catch (e) {
    res.status(502).json({ error: e.message, hint: '야후 quoteSummary는 쿠키·크럼을 요구하며 401을 내는 일이 잦습니다. 적정주가만 빠지고 스크리너 자체는 동작합니다.' });
  }
});

/**
 * 미국 일봉 출처 탐색기.
 *
 * 야후·Stooq가 동시에 막히는 일이 실제로 벌어졌다(2026-09, Render IP 차단으로 추정).
 * 어느 경로가 살아 있는지 짐작으로 고치면 또 헛다리를 짚게 되므로,
 * 후보를 한 번에 찔러보고 상태 코드·응답 크기·앞부분을 그대로 보여준다.
 */
app.get('/api/us-probe/:symbol', checkStatsAuth, async (req, res) => {
  const sym = req.params.symbol.toUpperCase();
  const H = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' };

  const cands = [
    ['yahoo-q1', `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=1y&interval=1d`, H],
    ['yahoo-q2', `https://query2.finance.yahoo.com/v8/finance/chart/${sym}?range=1y&interval=1d`, H],
    ['stooq-com', `https://stooq.com/q/d/l/?s=${sym.toLowerCase()}.us&i=d`, H],
    ['stooq-pl', `https://stooq.pl/q/d/l/?s=${sym.toLowerCase()}.us&i=d`, H],
    ['naver-chart-O', `https://api.stock.naver.com/chart/foreign/item/${sym}.O/day?startDateTime=${US.ymdhm(-400)}&endDateTime=${US.ymdhm(0)}`, { ...H, Referer: 'https://m.stock.naver.com/' }],
    ['naver-chart-N', `https://api.stock.naver.com/chart/foreign/item/${sym}.N/day?startDateTime=${US.ymdhm(-400)}&endDateTime=${US.ymdhm(0)}`, { ...H, Referer: 'https://m.stock.naver.com/' }],
    ['naver-basic-O', `https://api.stock.naver.com/stock/${sym}.O/basic`, { ...H, Referer: 'https://m.stock.naver.com/' }],
    ['naver-worldstock', `https://api.stock.naver.com/stock/worldItem/${sym}.O/basic`, { ...H, Referer: 'https://m.stock.naver.com/' }],
  ];

  const results = await Promise.all(cands.map(async ([name, url, headers]) => {
    const t0 = Date.now();
    try {
      const r = await fetch(url, { headers });
      const text = await r.text();
      return {
        name, url, status: r.status, ok: r.ok, ms: Date.now() - t0, bytes: text.length,
        // 일봉이 몇 개나 들어 있는지 대충 센다. 날짜 패턴 개수로 본다.
        dateHits: (text.match(/\d{4}-\d{2}-\d{2}/g) || []).length
          + (text.match(/"timestamp"\s*:\s*\[/) ? 1000 : 0),
        head: text.slice(0, 200).replace(/\s+/g, ' '),
      };
    } catch (e) {
      return { name, url, error: e.message, ms: Date.now() - t0 };
    }
  }));

  res.json({ symbol: sym, hint: 'dateHits가 크거나 1000 이상이면 그 경로에 일봉이 들어 있습니다.', results });
});

app.get('/api/us-bars/:symbol', checkStatsAuth, async (req, res) => {
  try {
    const { bars, source, note } = await US.fetchUsBars(req.params.symbol);
    const ev = MC.evaluate(bars, loadMomentumConfig(), { barsAgo: Number(req.query.barsAgo) >= 1 ? 1 : 0 });
    res.json({ symbol: req.params.symbol, source, note: note || null, barCount: bars.length, last5: bars.slice(-5), evaluation: ev });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/momentum', checkStatsAuth, async (req, res) => {
  const numParam = (raw, def) => {
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? n : def;
  };

  let wCond = Math.max(0, numParam(req.query.weightCond, 40));
  let wSector = Math.max(0, numParam(req.query.weightSector, 30));
  let wVolume = Math.max(0, numParam(req.query.weightVolume, 20));
  let wKeyword = Math.max(0, numParam(req.query.weightKeyword, 10));
  const wSum = wCond + wSector + wVolume + wKeyword;
  if (wSum <= 0) { wCond = 0.4; wSector = 0.3; wVolume = 0.2; wKeyword = 0.1; }
  else { wCond /= wSum; wSector /= wSum; wVolume /= wSum; wKeyword /= wSum; }

  const opt = {
    universeN: Math.min(2000, Math.max(10, Math.round(numParam(req.query.n, 150)))),
    market: req.query.market === 'KOSPI' ? 'KOSPI' : req.query.market === 'KOSDAQ' ? 'KOSDAQ' : 'ALL',
    barsAgo: numParam(req.query.barsAgo, 0) >= 1 ? 1 : 0,
    minTurnoverEok: Math.max(0, numParam(req.query.minTurnover, 30)),
    minPassCount: Math.min(5, Math.max(0, Math.round(numParam(req.query.minPass, 3)))),
    topN: Math.min(10, Math.max(1, Math.round(numParam(req.query.topN, 3)))),
    keywords: String(req.query.keywords || '').split(/[,\s]+/).map(s => s.trim()).filter(Boolean).slice(0, 12),
    withFairValue: req.query.fairValue !== '0',
    regime: ['up', 'flat', 'down'].includes(req.query.regime) ? req.query.regime : 'up',
    kbasePct: (() => { const v = numParam(req.query.kbase, 4.64); return v > 0 ? v : 4.64; })(),
    weightCond: wCond, weightSector: wSector, weightVolume: wVolume, weightKeyword: wKeyword,
  };

  try {
    res.json(await runMomentum(opt));
  } catch (e) {
    res.status(502).json({ error: e.message, stack: (e.stack || '').split('\n').slice(0, 4) });
  }
});

/* ───────────────────────── 디버그 ───────────────────────── */

/**
 * 조건 정의를 화면에 뿌려주는 엔드포인트. 인증이 걸려 있으므로 소유자만 볼 수 있고,
 * 정의 자체는 저장소가 아니라 환경변수/로컬 파일에서 온다.
 */
app.get('/api/momentum/conditions', checkStatsAuth, (req, res) => {
  const c = loadMomentumConfig();
  res.json({
    configured: c.conditions.length > 0,
    source: c.source || 'none',
    label: c.label,
    conditions: c.conditions.map(x => ({
      key: x.key, desc: x.desc, indicator: x.indicator,
      params: x.params, type: x.type, level: x.level, bars: x.bars,
    })),
    availableIndicators: Object.keys(MC.INDICATORS),
    availableTypes: ['crossUp', 'crossDown', 'above', 'below', 'rising', 'falling'],
  });
});

app.get('/api/ohlcv/:code', checkStatsAuth, async (req, res) => {
  try {
    const { bars, source } = await fetchOhlcv(req.params.code);
    const ev = MC.evaluate(bars, loadMomentumConfig(), { barsAgo: Number(req.query.barsAgo) >= 1 ? 1 : 0 });
    res.json({ code: req.params.code, source, barCount: bars.length, last5: bars.slice(-5), evaluation: ev });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/**
 * 종목 하나에 대해 각 출처가 무엇을 돌려줬는지 나란히 보여준다.
 * "검토 0종목"처럼 전 종목이 탈락할 때, 어느 출처의 어느 항목이 비었는지 한눈에 본다.
 */
/**
 * 재무 항목(자기자본·ROE·발행주식수) 출처 탐색기.
 *
 * 2026-09 개편으로 네이버 종목 페이지의 표가 사라졌고 FnGuide 파싱도 값을 못 냈다.
 * 어떤 API가 무엇을 담고 있는지 확인해야 파서를 다시 맞출 수 있는데, 응답 전체를
 * 눈으로 보기엔 너무 커서 — 관심 있는 라벨만 골라 경로와 값을 보여준다.
 */
const FIN_LABEL = /roe|자본|주식수|shares|equity|bps|자기주식|자사주|발행/i;

/** JSON을 훑어 라벨이 관심 항목에 걸리는 자리만 경로와 함께 모은다. */
function findFinancialHits(node, path, out, depth) {
  if (node == null || (depth || 0) > 7 || out.length >= 60) return out;
  if (Array.isArray(node)) {
    node.slice(0, 40).forEach((v, i) => findFinancialHits(v, `${path}[${i}]`, out, (depth || 0) + 1));
    return out;
  }
  if (typeof node !== 'object') return out;

  for (const [k, v] of Object.entries(node)) {
    const p = path ? `${path}.${k}` : k;
    if (FIN_LABEL.test(k) && (typeof v === 'string' || typeof v === 'number')) {
      out.push({ path: p, value: String(v).slice(0, 40) });
    } else if (typeof v === 'string' && FIN_LABEL.test(v) && v.length < 30) {
      // { title: "ROE", ... } 처럼 라벨이 값 쪽에 있는 경우 — 형제 필드를 같이 보여준다.
      const siblings = {};
      Object.entries(node).slice(0, 12).forEach(([sk, sv]) => {
        if (typeof sv === 'string' || typeof sv === 'number') siblings[sk] = String(sv).slice(0, 30);
        else if (sv && typeof sv === 'object') siblings[sk] = '(' + (Array.isArray(sv) ? 'array' : 'object') + ')';
      });
      out.push({ path: p, labelValue: v, siblings });
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object') findFinancialHits(v, path ? `${path}.${k}` : k, out, (depth || 0) + 1);
  }
  return out;
}

app.get('/api/probe/:code', async (req, res) => {
  const code = req.params.code;
  const candidates = [
    ['naver-integration', `https://m.stock.naver.com/api/stock/${code}/integration`],
    ['naver-basic', `https://m.stock.naver.com/api/stock/${code}/basic`],
    ['naver-finance-annual', `https://m.stock.naver.com/api/stock/${code}/finance/annual`],
    ['naver-finance-quarter', `https://m.stock.naver.com/api/stock/${code}/finance/quarter`],
    ['naver-price-basic', `https://api.stock.naver.com/stock/${code}/basic`],
    ['naver-integration-alt', `https://api.stock.naver.com/stock/${code}/integration`],
    ['wisereport', `https://navercomp.wisereport.co.kr/v1/company/c1010001.aspx?cmp_cd=${code}&finGubun=MAIN&frq=0`],
  ];

  const results = await Promise.all(candidates.map(async ([name, url]) => {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: 'https://m.stock.naver.com/' },
      });
      const text = await r.text();
      if (!r.ok) return { name, url, status: r.status, head: text.slice(0, 150) };
      let j = null;
      try { j = JSON.parse(text); } catch { /* HTML일 수 있다 */ }
      if (!j) {
        // JSON이 아니면 본문에서 라벨 주변 텍스트만 잘라 보여준다.
        const flat = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        const snippets = [];
        for (const kw of ['ROE', '지배주주지분', '자본총계', '발행주식수', '자기주식']) {
          const idx = flat.indexOf(kw);
          if (idx >= 0) snippets.push(kw + ' → ' + flat.slice(idx, idx + 90));
        }
        return { name, url, status: r.status, type: 'html', bytes: text.length, snippets };
      }
      return {
        name, url, status: r.status, type: 'json', bytes: text.length,
        topKeys: Object.keys(j).slice(0, 20),
        hits: findFinancialHits(j, '', [], 0).slice(0, 25),
      };
    } catch (e) {
      return { name, url, error: e.message };
    }
  }));

  res.json({ code, results });
});

app.get('/api/fundamentals-raw/:code', async (req, res) => {
  const code = req.params.code;
  const [a, fin, n, f] = await Promise.allSettled([
    fromNaverApi(code), fromNaverFinance(code), fromNaver(code), fromFnGuide(code),
  ]);
  const val = (p) => p.status === 'fulfilled' ? p.value : { error: p.reason?.message || '실패' };
  let merged = null, mergedError = null;
  try { merged = await getFundamentals(code); }
  catch (e) { mergedError = e.message; }
  res.json({
    code,
    naverApi: val(a),
    naverFinance: val(fin),
    naverHtml: val(n),
    fnguide: val(f),
    merged, mergedError,
    // 스크리너가 요구하는 네 항목이 다 찼는지 — 하나라도 비면 그 종목은 제외된다.
    screenerReady: merged ? {
      price: merged.price ?? null,
      equityEok: merged.equityEok ?? null,
      shares: merged.shares ?? null,
      roe: merged.roe,
      ok: !!(merged.price && merged.equityEok && merged.shares && merged.roe.every(v => v != null)),
    } : null,
  });
});

/**
 * 업종 분류·해외 재무 출처 탐색기.
 *
 * 네이버가 시가총액 → 종목 페이지 → 업종 페이지 순으로 차례차례 재구축했다.
 * 짐작으로 고치면 또 빗나가므로 후보를 한 번에 찔러보고 응답을 그대로 보여준다.
 */
app.get('/api/sector-probe', checkStatsAuth, async (req, res) => {
  const H = { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: 'https://finance.naver.com/' };
  const HM = { ...H, Accept: 'application/json', Referer: 'https://m.stock.naver.com/' };

  const cands = [
    ['html-upjong', 'https://finance.naver.com/sise/sise_group.naver?type=upjong', H],
    ['html-theme', 'https://finance.naver.com/sise/theme.naver', H],
    ['api-industry', 'https://m.stock.naver.com/api/stocks/industry', HM],
    ['api-industry-list', 'https://api.stock.naver.com/industry/list', HM],
    ['api-upjong', 'https://m.stock.naver.com/api/stocks/upjong', HM],
    // 종목 하나의 업종 정보 — 종목별로 받아도 되는지 확인용
    ['api-integration-005930', 'https://m.stock.naver.com/api/stock/005930/integration', HM],
  ];

  const results = await Promise.all(cands.map(async ([name, url, headers]) => {
    try {
      const r = await fetch(url, { headers });
      const buf = Buffer.from(await r.arrayBuffer());
      let text = buf.toString('utf8');
      // 구버전 페이지는 EUC-KR이라 utf8로 읽으면 깨진다 — 깨졌으면 다시 디코딩한다.
      if (/\uFFFD/.test(text.slice(0, 500))) text = iconv.decode(buf, 'euc-kr');
      let parsed = null;
      try {
        const j = JSON.parse(text);
        parsed = { type: 'json', topKeys: Object.keys(j).slice(0, 15), sample: JSON.stringify(j).slice(0, 300) };
      } catch {
        parsed = {
          type: 'html',
          groupLinks: (text.match(/sise_group_detail/g) || []).length,
          industryHits: (text.match(/industry/gi) || []).length,
          head: text.slice(0, 250).replace(/\s+/g, ' '),
        };
      }
      return { name, url, status: r.status, bytes: buf.length, ...parsed };
    } catch (e) {
      return { name, url, error: e.message };
    }
  }));
  res.json({ hint: 'groupLinks가 0이 아니거나 json의 topKeys에 업종 목록이 보이는 경로를 씁니다.', results });
});

/** 해외 종목 재무·기본정보 후보 탐색 (네이버가 409를 내는 이유를 찾기 위함) */
app.get('/api/us-fin-probe/:symbol', checkStatsAuth, async (req, res) => {
  const sym = req.params.symbol.toUpperCase();
  const HM = { 'User-Agent': UA, Accept: 'application/json', Referer: `https://m.stock.naver.com/worldstock/stock/${sym}.O/total` };

  /* 화면(m.stock.naver.com/worldstock/stock/IBM.O/total)에 BPS·EPS·시총·업종이
   * 다 나오므로 데이터는 분명히 있다. 앞서 찍어본 주소가 전부 404였으므로,
   * 일봉이 실제로 동작하는 chart/foreign 계열을 기준으로 이웃 경로를 훑는다. */
  const cands = [
    // 먼저 심볼 형식을 확인한다. 일봉이 되는 경로에서 reutersCode를 확인하면
    // 재무 경로에 어떤 심볼을 써야 하는지 알 수 있다.
    ['chart-day(형식확인)', `https://api.stock.naver.com/chart/foreign/item/${sym}.O/day?startDateTime=${US.ymdhm(-10)}&endDateTime=${US.ymdhm(0)}`],
    ['search', `https://m.stock.naver.com/api/search/stock?query=${sym}`],
    ['stock-basic', `https://api.stock.naver.com/stock/${sym}.O/basic`],
    ['stock-integration', `https://api.stock.naver.com/stock/${sym}.O/integration`],
    ['stock-total', `https://api.stock.naver.com/stock/${sym}.O/total`],
    ['stock-finance', `https://api.stock.naver.com/stock/${sym}.O/finance/annual`],
    ['m-stock-basic', `https://m.stock.naver.com/api/stock/${sym}.O/basic`],
    ['m-stock-integration', `https://m.stock.naver.com/api/stock/${sym}.O/integration`],
    ['m-stock-finance', `https://m.stock.naver.com/api/stock/${sym}.O/finance/annual`],
    ['m-worldstock-total', `https://m.stock.naver.com/api/worldstock/stock/${sym}.O/total`],
    ['api-worldstock-basic', `https://api.stock.naver.com/worldstock/stock/${sym}.O/basic`],
    ['api-worldstock-integration', `https://api.stock.naver.com/worldstock/stock/${sym}.O/integration`],
    ['api-worldstock-finance', `https://api.stock.naver.com/worldstock/stock/${sym}.O/finance/annual`],
    ['chart-sibling-basic', `https://api.stock.naver.com/chart/foreign/item/${sym}.O/basic`],
  ];

  const results = await Promise.all(cands.map(async ([name, url]) => {
    try {
      const r = await fetch(url, { headers: HM });
      const text = await r.text();
      const hit = (re) => re.test(text);
      const out = { name, url, status: r.status, bytes: text.length };
      if (r.ok) {
        out.bpsHit = hit(/bps|주당순자산/i);
        out.roeHit = hit(/\broe\b/i);
        out.epsHit = hit(/\beps\b/i);
        try { out.topKeys = Object.keys(JSON.parse(text)).slice(0, 15); } catch { /* HTML */ }
        out.head = text.slice(0, 220).replace(/\s+/g, ' ');
      } else {
        out.head = text.slice(0, 120).replace(/\s+/g, ' ');
      }
      return out;
    } catch (e) {
      return { name, url, error: e.message };
    }
  }));

  res.json({
    symbol: sym,
    hint: 'status 200이면서 bpsHit 또는 epsHit가 true인 경로를 씁니다.',
    ok: results.filter(r => r.status === 200).map(r => r.name),
    results,
  });
});

app.get('/api/sectors-raw', checkStatsAuth, async (req, res) => {
  try {
    // 어느 단계에서 끊겼는지 같이 보여준다. source만으로는 원인을 알 수 없었다.
    let apiGroups = null, apiError = null, memberSample = null;
    try {
      const g = await fetchSectorListApi();
      apiGroups = g.length;
      if (g.length) memberSample = { no: g[0].no, name: g[0].name, members: (await fetchSectorMembersApi(g[0].no)).length };
    } catch (e) { apiError = e.message; }

    const m = await fetchSectorMap();
    res.json({
      sectorCount: m.sectors.length,
      mappedCodes: Object.keys(m.byCode).length,
      fetchedAt: m.fetchedAt,
      source: m.source || null,
      industryApi: { groups: apiGroups, error: apiError, memberSample },
      sectors: m.sectors,
      sample: Object.entries(m.byCode).slice(0, 10),
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/raw/:code', async (req, res) => {
  const code = String(req.params.code).replace(/\D/g, '');
  const src = req.query.src === 'naver' ? 'naver' : 'fnguide';
  try {
    const url = src === 'naver'
      ? `https://finance.naver.com/item/main.naver?code=${code}`
      : `https://comp.fnguide.com/SVO2/ASP/SVD_Main.asp?pGB=1&gicode=A${code}&cID=&MenuYn=Y&ReportGB=&NewMenuID=101&stkGb=701`;
    res.type('text/plain').send(await fetchHtml(url));
  } catch (e) {
    res.status(502).send(e.message);
  }
});

app.get('/api/history-raw/:code', async (req, res) => {
  const code = String(req.params.code).replace(/\D/g, '');
  // 기본은 차트 API(1순위 경로) 원문. &src=fchart, &src=html 로 대체 경로 원문도 확인할 수 있다.
  const src = req.query.src === 'fchart' ? 'fchart' : req.query.src === 'html' ? 'html' : 'chart';
  try {
    let url;
    if (src === 'fchart') {
      const count = Math.min(3000, Math.max(1, Number(req.query.count) || 30));
      url = `https://fchart.stock.naver.com/sise.nhn?symbol=${code}&timeframe=day&count=${count}&requestType=0`;
    } else if (src === 'html') {
      const page = Number(req.query.page) || 1;
      url = `https://finance.naver.com/item/sise_day.naver?code=${code}&page=${page}`;
    } else {
      const days = Math.min(3000, Math.max(1, Number(req.query.days) || 30));
      const end = kstDate().replace(/-/g, '');
      const start = kstDate(new Date(Date.now() - days * 86400000)).replace(/-/g, '');
      url = `https://api.finance.naver.com/siseJson.naver?symbol=${code}&requestType=1`
        + `&startTime=${start}&endTime=${end}&timeframe=day`;
    }
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: 'https://finance.naver.com/' } });
    const buf = Buffer.from(await r.arrayBuffer());
    res.type('text/plain').send((r.ok ? '' : `HTTP ${r.status}\n\n`) + buf.toString('utf8'));
  } catch (e) {
    res.status(502).send(e.message);
  }
});

/**
 * 데이터 소스 점검. "낮엔 되다가 밤에 안 된다"처럼 시간대에 따라 달라지는 문제는,
 * 어느 소스가 어떤 상태 코드로 막혔는지 봐야 원인을 알 수 있다.
 * 각 소스에 1건씩만 요청해서 상태·응답크기·파싱 결과를 그대로 보여준다.
 */
app.get('/api/diag', async (req, res) => {
  const UA_H = { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: 'https://finance.naver.com/' };
  const probe = async (name, url, check) => {
    const t0 = Date.now();
    try {
      const r = await fetch(url, { headers: UA_H, redirect: 'follow' });
      const buf = Buffer.from(await r.arrayBuffer());
      const text = buf.toString('utf8');
      return {
        source: name, ok: r.ok, status: r.status, ms: Date.now() - t0,
        bytes: buf.length,
        parsed: check ? check(text, buf) : null,
        contentType: r.headers.get('content-type') || null,
        // 차단 페이지는 보통 짧고 안내 문구가 들어 있다 — 앞부분을 그대로 보여준다.
        head: buf.length < 4000 ? text.slice(0, 300).replace(/\s+/g, ' ') : null,
      };
    } catch (e) {
      return { source: name, ok: false, status: null, ms: Date.now() - t0, error: e.message };
    }
  };

  // 시가총액 순위는 수집 경로가 여러 개라, 경로별로 몇 종목을 뽑아냈는지 각각 보여준다.
  const capProbes = [];
  for (const sosok of [0, 1]) {
    for (const src of marketCapSources(1, sosok, 50)) {
      capProbes.push(probe(`시가총액(${MARKET_NAME[sosok]}) ${src.name}`, src.url,
        t => { try { return src.parse(t).length + '종목'; } catch (e) { return '파싱 오류: ' + e.message; } }));
    }
  }

  const results = await Promise.all([
    ...capProbes,
    probe('기본정보API(삼성전자)', 'https://m.stock.naver.com/api/stock/005930/basic', t => {
      try { const p = findValueByKey(JSON.parse(t), PRICE_KEY, 0); return p ? '현재가 ' + p : '현재가 키 없음'; }
      catch { return 'JSON 아님'; }
    }),
    probe('통합API(삼성전자)', 'https://m.stock.naver.com/api/stock/005930/integration', t => {
      try {
        const j = JSON.parse(t);
        return '현재가 ' + (findValueByKey(j, PRICE_KEY, 0) ?? '없음')
          + ' / 상장주식수 ' + (findValueByKey(j, SHARES_KEY, 0) ?? '없음');
      } catch { return 'JSON 아님'; }
    }),
    probe('종목페이지HTML(삼성전자)', 'https://finance.naver.com/item/main.naver?code=005930', t => /no_today/.test(t) ? '현재가 영역 있음' : '현재가 영역 없음'),
    probe('수급(삼성전자)', 'https://m.stock.naver.com/api/stock/005930/trend?pageSize=5&page=1', t => { try { return JSON.parse(t).length + '행'; } catch { return 'JSON 아님'; } }),
    probe('일봉 차트API(삼성전자)', 'https://api.finance.naver.com/siseJson.naver?symbol=005930&requestType=1&timeframe=day&startTime=' + kstDate(new Date(Date.now() - 30 * 86400000)).replace(/-/g, '') + '&endTime=' + kstDate().replace(/-/g, ''), t => ((t.match(/\["?\d{8}/g) || []).length) + '봉'),
    probe('일봉 fchart(삼성전자)', 'https://fchart.stock.naver.com/sise.nhn?symbol=005930&timeframe=day&count=30&requestType=0', t => ((t.match(/<item\s+data=/g) || []).length) + '봉'),
    probe('일별시세HTML(삼성전자)', 'https://finance.naver.com/item/sise_day.naver?code=005930&page=1', t => ((t.match(/\d{4}\.\d{2}\.\d{2}/g) || []).length) + '개 날짜셀'),
    probe('업종목록', 'https://finance.naver.com/sise/sise_group.naver?type=upjong', t => ((t.match(/sise_group_detail/g) || []).length) + '개 업종링크'),
    probe('FnGuide(삼성전자)', 'https://comp.fnguide.com/SVO2/ASP/SVD_Main.asp?pGB=1&gicode=A005930', t => /highlight_D_A/.test(t) ? '재무표 있음' : '재무표 없음'),
  ]);

  res.json({
    at: new Date().toISOString(),
    kst: kstDate(),
    healthy: results.filter(r => r.ok).length + '/' + results.length,
    universeSourceInUse: LAST_UNIVERSE_SOURCE,
    lastGoodUniverse: [...LAST_GOOD_UNIVERSE.entries()].map(([k, v]) => ({
      key: k, count: v.list.length, ageHours: Math.round((Date.now() - v.at) / 3600000 * 10) / 10,
    })),
    results,
  });
});

app.get('/api/universe-raw', async (req, res) => {
  const page = Number(req.query.page) || 1;
  const sosok = req.query.market === 'KOSDAQ' ? 1 : 0;
  const sources = marketCapSources(page, sosok, 50);

  // ?raw=<경로이름> 이면 그 경로의 원문을 그대로 준다(파서를 고칠 때 필요).
  const rawWanted = String(req.query.raw || '');
  if (rawWanted) {
    const src = sources.find(x => x.name === rawWanted);
    if (!src) return res.status(400).send('경로 이름: ' + sources.map(x => x.name).join(', '));
    try { return res.type('text/plain').send(await fetchHtml(src.url)); }
    catch (e) { return res.status(502).send(e.message); }
  }

  // 기본은 경로별로 몇 종목을 뽑았는지 요약해서 보여준다 — 원문은 너무 길어서 읽기 어렵다.
  const out = [];
  for (const src of sources) {
    try {
      const text = await fetchHtml(src.url);
      const rows = src.parse(text);
      out.push({ source: src.name, url: src.url, bytes: text.length, count: rows.length, sample: rows.slice(0, 5) });
    } catch (e) {
      out.push({ source: src.name, url: src.url, error: e.message });
    }
  }
  res.json({ page, market: MARKET_NAME[sosok], sources: out, hint: '원문이 필요하면 ?raw=경로이름 을 붙이십시오.' });
});

app.get('/api/flow-raw/:code', async (req, res) => {
  const code = String(req.params.code).replace(/\D/g, '');
  try {
    const url = `https://m.stock.naver.com/api/stock/${code}/trend?pageSize=20&page=1`;
    const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://m.stock.naver.com/' } });
    res.type('text/plain').send(`HTTP ${r.status}\n\n` + await r.text());
  } catch (e) {
    res.status(502).send(e.message);
  }
});

/* ───────────────────────── 스크리너: 성과검증 ─────────────────────────
 *
 * 스캔이 실제로 TOP3를 냈으면(candidates.length>0), 그날의 추천 내역을
 * "reco:날짜" 키로 남겨둔다 — 나중에 "그날 샀으면 지금 몇 %냐"를 계산하려면
 * 그날 실제로 뭘 추천했는지가 남아있어야 하기 때문이다. 방문자 통계와 같은
 * Upstash Redis를 재사용한다(둘 다 redisCmd/hasRedis). Upstash가 없으면
 * 메모리에만 남는데, 이 경우 서버 재시작(Render 무료 플랜은 15분 무접속 시
 * 재시작)마다 과거 추천 이력이 사라진다 — 성과검증 기능은 이 저장이 있어야
 * 의미가 있으므로, 방문자 통계보다도 Upstash 설정이 더 중요하다.
 *
 * 하루에 스캔을 여러 번(조건을 바꿔가며) 돌릴 수도 있으니, 그날 마지막으로
 * TOP3가 나온 스캔 결과로 그날 기록을 덮어쓴다 — "그날의 공식 추천"은
 * 하나만 남기는 식이다.
 */

const RECO_MEM = new Map(); // Upstash 없을 때 쓰는 메모리 저장소: 'kind:date' -> {date, opt, candidates}

// 저평가 스크리너와 모멘텀 스크리너는 같은 날 각자 추천을 남긴다.
// 한쪽이 다른 쪽 기록을 덮어쓰지 않도록 키 앞에 종류를 붙인다.
// (기존 기록과의 호환을 위해 저평가 쪽 접두어는 예전 그대로 'reco'를 쓴다.)
function recoNs(kind) { return kind === 'momentum' ? 'mreco' : 'reco'; }

async function recordRecommendation(date, opt, candidates, kind) {
  if (!candidates || !candidates.length) return;
  const ns = recoNs(kind);
  const payload = {
    date, kind: kind || 'value', opt,
    candidates: candidates.map(c => ({
      code: c.code, name: c.name, market: c.market || null,
      price: c.price, fairPrice: c.fairPrice ?? null, gapPct: c.gapPct ?? null, score: c.score,
    })),
  };
  if (hasRedis()) {
    await redisSetBody(ns + ':' + date, JSON.stringify(payload));
    await redisCmd('SADD', ns + ':dates', date);
  } else {
    RECO_MEM.set(ns + ':' + date, payload);
  }
}

async function getRecommendation(date, kind) {
  const ns = recoNs(kind);
  if (hasRedis()) {
    const raw = await redisCmd('GET', ns + ':' + date);
    return raw ? JSON.parse(raw) : null;
  }
  return RECO_MEM.get(ns + ':' + date) || null;
}

async function listRecommendationDates(kind) {
  const ns = recoNs(kind);
  if (hasRedis()) {
    const dates = await redisCmd('SMEMBERS', ns + ':dates');
    return (dates || []).slice().sort().reverse();
  }
  return [...RECO_MEM.keys()]
    .filter(k => k.startsWith(ns + ':'))
    .map(k => k.slice(ns.length + 1))
    .sort().reverse();
}

/**
 * 종목 하나의 "조회일 기준 가격"을 구한다.
 * 조회일이 오늘이면 실시간 현재가(getFundamentals), 과거 날짜면 그 날짜
 * 이전 중 가장 가까운 거래일 종가(fetchNaverHistory)를 쓴다 — 조회일이
 * 주말·공휴일이면 그 앞의 마지막 거래일 값으로 대체된다는 뜻이다.
 */
async function priceAsOf(code, asOfDate) {
  const today = kstDate();
  if (asOfDate >= today) {
    const fund = await getFundamentals(code);
    return { price: fund.price, actualDate: today, isLive: true };
  }
  const series = await fetchNaverHistory(code, asOfDate.slice(0, 8) + '01'); // 여유 있게 그 달 초부터
  const upTo = series.filter(r => r.date <= asOfDate);
  if (!upTo.length) return { price: null, actualDate: null, isLive: false };
  const last = upTo[upTo.length - 1];
  return { price: last.close, actualDate: last.date, isLive: false };
}

async function computePerformance(recoDate, asOfDate, selectedCodes, kind) {
  const reco = await getRecommendation(recoDate, kind);
  if (!reco) {
    const e = new Error('그 날짜의 추천 기록이 없습니다. /api/performance/dates로 기록이 있는 날짜를 확인하십시오.');
    e.notFound = true;
    throw e;
  }
  const wantAll = !selectedCodes || !selectedCodes.length;
  const stocks = await Promise.all(reco.candidates.map(async (c) => {
    const selected = wantAll || selectedCodes.includes(c.code);
    const base = {
      code: c.code, name: c.name, market: c.market, score: c.score,
      recoPrice: c.price, gapPctAtReco: c.gapPct, selected,
    };
    if (!selected) return { ...base, asOfPrice: null, asOfActualDate: null, returnPct: null };
    try {
      const asOf = await priceAsOf(c.code, asOfDate);
      const returnPct = (asOf.price != null && c.price > 0)
        ? Math.round((asOf.price / c.price - 1) * 10000) / 100
        : null;
      return { ...base, asOfPrice: asOf.price, asOfActualDate: asOf.actualDate, returnPct };
    } catch (e) {
      return { ...base, asOfPrice: null, asOfActualDate: null, returnPct: null, error: e.message };
    }
  }));

  const withReturn = stocks.filter(s => s.selected && s.returnPct != null);
  const portfolioReturnPct = withReturn.length
    ? Math.round((withReturn.reduce((s, x) => s + x.returnPct, 0) / withReturn.length) * 100) / 100
    : null;

  return {
    recoDate, asOfDate,
    kind: kind || 'value',
    recoOpt: reco.opt,
    stocks,
    selectedCodes: wantAll ? stocks.map(s => s.code) : selectedCodes,
    portfolioReturnPct,
  };
}

app.get('/api/performance/dates', checkStatsAuth, async (req, res) => {
  try {
    const kind = req.query.kind === 'momentum' ? 'momentum' : 'value';
    res.json({ kind, dates: await listRecommendationDates(kind), persisted: hasRedis() });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/performance', checkStatsAuth, async (req, res) => {
  const recoDate = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(recoDate)) {
    return res.status(400).json({ error: '?date=YYYY-MM-DD 형식으로 추천일을 지정하십시오.' });
  }
  const asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf || '') ? req.query.asOf : kstDate();
  const selectedCodes = req.query.codes
    ? String(req.query.codes).split(',').map(s => s.trim()).filter(Boolean)
    : null;
  try {
    const kind = req.query.kind === 'momentum' ? 'momentum' : 'value';
    res.json(await computePerformance(recoDate, asOfDate, selectedCodes, kind));
  } catch (e) {
    res.status(e.notFound ? 404 : 502).json({ error: e.message });
  }
});

/* ───────────────────────── 스크리너 API (Basic Auth, 소유자 전용) ─────────────────────────
 *
 * 종목 하나당 3건(네이버·FnGuide·수급)의 요청이 나가고, 유니버스 크기(기본 100)만큼
 * 곱해진다 — 한 번 스캔에 수백 건. 방문자 아무나 반복 실행하면 안 되므로 /stats와
 * 같은 계정으로 막는다. 결과는 그날(KST) 하루 캐시되어, 같은 조건이면 재계산하지 않는다.
 */

app.get('/api/screen', checkStatsAuth, async (req, res) => {
  // "숫자 || 기본값" 패턴은 0을 "값 없음"으로 오인해 몰래 기본값으로 되돌린다
  // (예: 사용자가 최소 수급강도를 0으로 명시해도 결과적으로 3%가 적용됨).
  // 쿼리 파라미터가 실제로 없을 때만 기본값을 쓰도록 구분한다.
  const numParam = (raw, def) => {
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? n : def;
  };
  // 가중치 세 개가 합쳐서 1이 되게 정규화한다. 셋 다 0 이하면 기본 비중(저평가 50%)으로 되돌린다.
  const normWeights = (g, f, v) => {
    const sum = g + f + v;
    if (!(sum > 0)) return { g: 0.5, f: 0.3, v: 0.2 };
    return { g: g / sum, f: f / sum, v: v / sum };
  };
  const w = normWeights(
    Math.max(0, numParam(req.query.weightGap, 0.5)),
    Math.max(0, numParam(req.query.weightFlow, 0.3)),
    Math.max(0, numParam(req.query.weightVolume, 0.2)),
  );
  const opt = {
    universeN: Math.min(300, Math.max(10, numParam(req.query.n, 100))),
    market: ['KOSPI', 'KOSDAQ', 'ALL'].includes(req.query.market) ? req.query.market : 'KOSPI',
    regime: ['up', 'flat', 'down'].includes(req.query.regime) ? req.query.regime : 'up',
    kbasePct: numParam(req.query.kbase, 4.64), // 기본: AA등급 5년물 — 대형주 위주 유니버스 기준
    // 이 세 값은 이제 "필수 조건"이 아니라 선택적 사전 필터다. 기본값 0은 "필터 없음"을 뜻한다 —
    // 실제 순위는 아래 가중치로 합친 복합 점수로 매긴다.
    minGapPct: Math.max(0, numParam(req.query.minGap, 0)),
    // flowStrength는 순매도일 때 음수가 나올 수 있는 지표라, 0으로 바닥을 깔면
    // "필터 끔"이 아니라 "순매수인 종목만" 이 되어버린다. 기본값(-1 = -100%)은
    // 사실상 아무것도 거르지 않는 하한이고, 사용자가 원하면 0 이상 값을 넣어 필터로 쓴다.
    minFlowStrength: numParam(req.query.minFlow, -1),
    minVolumeRatio: Math.max(0, numParam(req.query.minVolRatio, 0)),
    flowDays: Math.min(20, Math.max(1, numParam(req.query.flowDays, 5))),
    weightGap: w.g,
    weightFlow: w.f,
    weightVolume: w.v,
  };
  try {
    const result = await runScreen(opt);
    res.json(result);
  } catch (e) {
    res.status(502).json({ error: e.message, stack: String(e.stack || '').split('\n').slice(0, 5) });
  }
});

// 스캔 전체를 안 돌리고, 종목 하나의 수급 계산값만 빠르게 확인하는 진단용 엔드포인트.
app.get('/api/flow/:code', checkStatsAuth, async (req, res) => {
  const code = String(req.params.code).replace(/\D/g, '').padStart(6, '0');
  const days = Number(req.query.days) || 5;
  try {
    const flow = await fetchInvestorFlow(code, days);
    res.json({
      code,
      hasData: flow.hasData,
      flowStrength: flow.flowStrength,
      flowStrengthPct: flow.flowStrength != null ? (flow.flowStrength * 100).toFixed(2) + '%' : null,
      volumeRatio: flow.volumeRatio,
      flowSum: flow.flowSum,
      volAvg20: flow.volAvg20,
      lastVol: flow.lastVol,
      recentRows: flow.rows.slice(-days),
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/* ───────────────────────── 관심종목·장중 신호 (공개, 보유주식 정보 없음) ─────────────────────────
 *
 * 토스증권 Open API로 장중 전 종목 현재가를 받는 작업은 Lightsail 크론(intraday-sync.js)이 맡고,
 * 그 결과(스냅샷·신호)를 PUT /api/intraday/signals(Basic Auth)로 이 서버에 밀어 넣는다.
 * 상태는 Upstash Redis(fairprice:intraday-state) → 메모리 → data/intraday-state.json 순으로 읽는다.
 * 관심종목 목록도 Redis(fairprice:watchlist) → 메모리 → watchlist.json 순.
 * 여기 담기는 것은 공개 시세·적정주가뿐이며 개인 계좌·보유주식 정보는 받지도 저장하지도 않는다.
 */

const WATCHLIST_REDIS_KEY = 'fairprice:watchlist';
const INTRADAY_REDIS_KEY = 'fairprice:intraday-state';
let watchlistMem = null;
let intradayStateMem = null;

function watchlistFilePath() { return process.env.WATCHLIST_FILE || path.join(__dirname, 'watchlist.json'); }
function intradayStateFilePath() { return process.env.INTRADAY_STATE_FILE || path.join(__dirname, 'data', 'intraday-state.json'); }

function readJsonFileSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function writeJsonFileSafe(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

/** 종목의 세부 분류(sub/subs) 정리. sub는 대표 분류 1개, subs는 여러 세부 분류에 걸친 종목의 전체 목록. */
function normalizeWatchlistSubs(s) {
  if (!s || typeof s !== 'object') return { sub: '', subs: [] };
  const clean = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, 24);
  const list = [];
  if (Array.isArray(s.subs)) for (const x of s.subs) { const t = clean(x); if (t && !list.includes(t)) list.push(t); }
  const sub = clean(s.sub) || (list[0] || '');
  if (sub && !list.includes(sub)) list.unshift(sub);
  return { sub, subs: list.slice(0, 4) };
}

/** 관심종목 카테고리를 번갈아(라운드로빈) 돌며 앞 종목부터 펼친다. 카테고리가 많아도 특정 섹터가 몰리지 않게 한다. */
function watchlistPickOrder(watchSource) {
  const cats = ((watchSource && watchSource.categories) || [])
    .map(c => (Array.isArray(c && c.stocks) ? c.stocks : []))
    .filter(a => a.length);
  const out = [];
  const maxLen = cats.reduce((m, a) => Math.max(m, a.length), 0);
  for (let r = 0; r < maxLen; r++) {
    for (const arr of cats) if (arr[r]) out.push(arr[r]);
  }
  return out;
}

/** PUT /api/watchlist 본문 검증·정규화. 관심종목은 6자리 종목코드와 이름, 선택적 세부 분류(sub/subs)를 받는다. */
function normalizeWatchlistPayload(body) {
  const src = body && typeof body === 'object'
    ? (Array.isArray(body.categories) ? body : (body.watchlist && Array.isArray(body.watchlist.categories) ? body.watchlist : null))
    : null;
  if (!src) return { error: 'categories 배열이 필요합니다.' };
  if (!src.categories.length) return { error: '카테고리가 최소 1개 필요합니다.' };
  if (src.categories.length > 30) return { error: '카테고리는 최대 30개까지입니다.' };

  const out = [];
  const usedNames = new Set();
  const usedIds = new Set();
  for (let i = 0; i < src.categories.length; i++) {
    const c = src.categories[i] || {};
    const name = String(c.name ?? '').trim();
    if (!name) return { error: `카테고리 ${i + 1} 이름이 비어 있습니다.` };
    if (name.length > 40) return { error: `카테고리 이름이 너무 깁니다(40자 이하): ${name.slice(0, 20)}…` };
    if (usedNames.has(name)) return { error: `카테고리 이름이 중복됩니다: ${name}` };
    usedNames.add(name);

    let id = String(c.id ?? '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    if (!id) id = 'cat-' + (i + 1);
    while (usedIds.has(id)) id += '-' + (i + 1);
    usedIds.add(id);

    const stocksIn = Array.isArray(c.stocks) ? c.stocks : [];
    if (stocksIn.length > 100) return { error: `«${name}»에 종목이 너무 많습니다(최대 100개).` };
    const seen = new Set();
    const stocks = [];
    for (const s of stocksIn) {
      const rawCode = typeof s === 'object' && s ? (s.code ?? s.symbol ?? '') : (s ?? '');
      const digits = String(rawCode).trim();
      if (!/^\d{1,6}$/.test(digits)) {
        return { error: `«${name}»에 잘못된 종목코드가 있습니다: ${String(rawCode).slice(0, 20) || '(빈 값)'}` };
      }
      const code = digits.padStart(6, '0');
      if (seen.has(code)) continue;
      seen.add(code);
      const sname = (typeof s === 'object' && s && s.name != null) ? String(s.name).trim().slice(0, 60) : '';
      const item = sname ? { code, name: sname } : { code };
      const subInfo = normalizeWatchlistSubs(s);
      if (subInfo.sub) item.sub = subInfo.sub;
      if (subInfo.subs.length > 1) item.subs = subInfo.subs;
      stocks.push(item);
    }
    out.push({ id, name, stocks });
  }
  return { categories: out };
}

async function getWatchlistSource() {
  if (hasRedis()) {
    try {
      const raw = await redisCmd('GET', WATCHLIST_REDIS_KEY);
      if (raw) {
        const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (j && Array.isArray(j.categories)) return j;
      }
    } catch { /* Redis 장애 시 파일로 폴백 */ }
  }
  if (watchlistMem) return watchlistMem;
  const file = readJsonFileSafe(watchlistFilePath());
  if (file && Array.isArray(file.categories)) return file;
  return { updatedAt: null, categories: [] };
}

async function getIntradayState() {
  if (hasRedis()) {
    try {
      const raw = await redisCmd('GET', INTRADAY_REDIS_KEY);
      if (raw) {
        const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (j && typeof j === 'object') return j;
      }
    } catch { /* Redis 장애 시 메모리·파일로 폴백 */ }
  }
  if (intradayStateMem) return intradayStateMem;
  const file = readJsonFileSafe(intradayStateFilePath());
  return file && typeof file === 'object' ? file : null;
}

function statusForGap(gap, entryGapPct, reachBandPct) {
  if (gap == null) return 'nodata';
  if (gap >= reachBandPct) return 'reached';
  if (gap < -entryGapPct) return 'undervalued';
  return 'fair';
}

/** 관심종목 원본 + 최신 장중 스냅샷 → 화면/API용 결합 데이터. */
function buildWatchlistView(source, state) {
  const opts = (state && state.options) || {};
  const entryGapPct = Number.isFinite(Number(opts.entryGapPct)) ? Number(opts.entryGapPct) : 0;
  const reachBandPct = Number.isFinite(Number(opts.reachBandPct)) ? Number(opts.reachBandPct) : 0;
  const snapshot = (state && state.snapshot) || {};
  const categories = ((source && source.categories) || []).map(cat => ({
    id: cat.id || null,
    name: cat.name || '관심종목',
    stocks: (cat.stocks || []).map(s => {
      const code = String(s.code || '').padStart(6, '0');
      const snap = snapshot[code] || null;
      const price = snap && snap.price != null && Number.isFinite(Number(snap.price)) && Number(snap.price) > 0 ? Number(snap.price) : null;
      const fairPrice = snap && snap.fairPrice != null && Number.isFinite(Number(snap.fairPrice)) && Number(snap.fairPrice) > 0 ? Number(snap.fairPrice) : null;
      const g = gapPct(price, fairPrice);
      const gap = g == null ? null : Math.round(g * 100) / 100;
      const status = statusForGap(gap, entryGapPct, reachBandPct);
      const row = {
        code,
        name: s.name || (snap && snap.name) || code,
        price,
        fairPrice,
        gapPct: gap,
        status,
        undervalued: status === 'undervalued',
        reached: status === 'reached',
      };
      const subInfo = normalizeWatchlistSubs(s);
      if (subInfo.sub) row.sub = subInfo.sub;
      if (subInfo.subs.length) row.subs = subInfo.subs;
      if (snap && snap.eligible === false && fairPrice != null) row.note = 'ROE가 요구수익률 이하 — 초과이익 없음';
      return row;
    }),
  }));
  return {
    updatedAt: (source && source.updatedAt) || null,
    regime: opts.regime || 'up',
    kbasePct: Number.isFinite(Number(opts.kbasePct)) ? Number(opts.kbasePct) : 4.64,
    entryGapPct,
    reachBandPct,
    lastScanAt: (state && state.updatedAt) || null,
    categories,
  };
}

/** 공개용 신호 응답 — 내부 스냅샷(전 종목 시세 맵)은 빼고 신호·요약만 보낸다. */
function publicSignalsPayload(state) {
  const opts = (state && state.options) || {};
  const sig = (state && state.signals) || {};
  return {
    available: !!state,
    updatedAt: (state && state.updatedAt) || null,
    options: {
      regime: opts.regime || 'up',
      kbasePct: Number.isFinite(Number(opts.kbasePct)) ? Number(opts.kbasePct) : 4.64,
      entryGapPct: Number.isFinite(Number(opts.entryGapPct)) ? Number(opts.entryGapPct) : 0,
      reachBandPct: Number.isFinite(Number(opts.reachBandPct)) ? Number(opts.reachBandPct) : 0,
    },
    baseline: state && state.baseline != null ? !!state.baseline : null,
    summary: (state && state.summary) || null,
    signals: {
      undervalued: Array.isArray(sig.undervalued) ? sig.undervalued : [],
      newlyEntered: Array.isArray(sig.newlyEntered) ? sig.newlyEntered : [],
      reachedFair: Array.isArray(sig.reachedFair) ? sig.reachedFair : [],
    },
  };
}

app.get('/api/watchlist', async (req, res) => {
  try {
    const source = await getWatchlistSource();
    if (String(req.query.raw || '') === '1') {
      return res.json({ updatedAt: source.updatedAt || null, categories: source.categories || [] });
    }
    const state = await getIntradayState();
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.json(buildWatchlistView(source, state));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/watchlist', checkStatsAuth, async (req, res) => {
  try {
    const norm = normalizeWatchlistPayload(req.body);
    if (norm.error) return res.status(400).json({ error: norm.error });
    const source = { updatedAt: new Date().toISOString(), categories: norm.categories };
    watchlistMem = source;
    let persisted = 'memory';
    if (hasRedis()) {
      try { await redisSetBody(WATCHLIST_REDIS_KEY, JSON.stringify(source)); persisted = 'redis'; }
      catch { /* 아래에서 파일 저장 시도 */ }
    }
    if (persisted !== 'redis') {
      try { writeJsonFileSafe(watchlistFilePath(), source); persisted = 'file'; } catch { /* 메모리만 유지 */ }
    }
    res.json({ ok: true, persisted, ...source });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/intraday/signals', async (req, res) => {
  try {
    const state = await getIntradayState();
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.json(publicSignalsPayload(state));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Lightsail 크론(intraday-sync.js)이 장중 스캔 결과를 밀어 넣는 곳. 개인 보유·계좌 키는 거부한다.
app.put('/api/intraday/signals', checkStatsAuth, async (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || !body.snapshot || typeof body.snapshot !== 'object' || !body.signals || typeof body.signals !== 'object') {
      return res.status(400).json({ error: 'state 형식이 올바르지 않습니다(snapshot·signals 필요).' });
    }
    const raw = JSON.stringify(body);
    if (/"(holdings|accounts|accountNumber|avgPrice|profitLoss|quantity)"/i.test(raw)) {
      return res.status(400).json({ error: '개인 보유·계좌 정보는 저장할 수 없습니다.' });
    }
    if (raw.length > 2 * 1024 * 1024) return res.status(413).json({ error: '상태 데이터가 너무 큽니다(2MB 초과).' });
    const state = { ...body, updatedAt: body.updatedAt || new Date().toISOString() };
    intradayStateMem = state;
    let persisted = 'memory';
    if (hasRedis()) {
      try { await redisSetBody(INTRADAY_REDIS_KEY, JSON.stringify(state)); persisted = 'redis'; }
      catch { /* 아래에서 파일 저장 시도 */ }
    }
    if (persisted !== 'redis') {
      try { writeJsonFileSafe(intradayStateFilePath(), state); persisted = 'file'; } catch { /* 메모리만 유지 */ }
    }
    res.json({ ok: true, persisted, updatedAt: state.updatedAt, summary: state.summary || null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ───────────────────────── 터미널 공개 읽기 API ─────────────────────────
 *
 * /terminal.html(고밀도 다크 금융 터미널)이 쓰는 가벼운 읽기 전용 공개 API.
 *   GET /api/chart/:code?days=120   일봉 OHLCV (차트용, 10분 캐시)
 *   GET /api/market-strip           KOSPI·KOSDAQ 지수 스트립 (5분 캐시)
 *   GET /api/terminal/flow/:code    종목 하나의 기관·외국인 수급 (기존 fetchInvestorFlow 재사용, 5분 캐시)
 *
 * 소유자 전용 스크리너(/api/screen·/api/ohlcv·/api/flow)는 종목 수십~수백 개를
 * 한 번에 긁는 무거운 요청이라 그대로 Basic Auth를 유지한다. 여기 있는 것들은
 * 종목 하나(또는 지수 2개)만 조회하고 캐시가 걸려 있어 공개로 열어도 요청량이 가볍다.
 */

const CHART_CACHE_MS = 10 * 60 * 1000;
const chartCache = new Map();
function chartCacheGet(key) {
  const hit = chartCache.get(key);
  if (hit && Date.now() - hit.t < CHART_CACHE_MS) return hit.v;
  chartCache.delete(key);
  return null;
}
function chartCacheSet(key, v) {
  chartCache.set(key, { t: Date.now(), v });
  if (chartCache.size > 200) chartCache.delete(chartCache.keys().next().value);
}

const CHART_DAYS_DEFAULT = 120;
const CHART_DAYS_MAX = 1500; // 약 6년치 일봉 — 차트 과거 스크롤용

/** 2순위: fchart 주가 차트 XML. 최근 count봉(최대 3000)을 한 번에 준다. */
async function fetchOhlcvFchart(code, count) {
  const n = Math.max(30, Math.min(3000, Math.floor(count || 300)));
  const url = `https://fchart.stock.naver.com/sise.nhn?symbol=${code}&timeframe=day&count=${n}&requestType=0`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://finance.naver.com/' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} — fchart`);
  const rows = parseFchartDaily(await res.text());
  if (rows.length < 30) throw new Error('fchart 응답에서 일봉을 충분히 읽지 못함 (' + rows.length + '개)');
  return rows;
}

/** 캔들 차트용 일봉. 네이버 차트 API → fchart XML → 일별시세 HTML 순으로 시도하고 10분만 캐시한다. */
async function getTerminalChart(code, daysWanted) {
  const n = Number(daysWanted);
  const days = Math.max(20, Math.min(CHART_DAYS_MAX, Number.isFinite(n) && n > 0 ? Math.floor(n) : CHART_DAYS_DEFAULT));
  const key = code + ':' + days;
  const hit = chartCacheGet(key);
  if (hit) return { ...hit, cached: true };

  // 거래일 → 달력일: 주말·휴장일을 넉넉히 더한다. 1500거래일이면 약 6.4년.
  const calendarDays = Math.ceil(days * 1.55) + 20;
  let bars, source = 'chart-api';
  try {
    bars = await fetchOhlcvChartApi(code, calendarDays);
  } catch (e1) {
    try {
      // 차트 API가 실패하거나 응답이 모자라면 fchart XML(최대 3000봉)로 이어 받는다.
      source = 'fchart';
      bars = await fetchOhlcvFchart(code, Math.ceil(calendarDays * 0.72) + 30);
    } catch (e2) {
      source = 'html-fallback';
      bars = await fetchOhlcvHtml(code, Math.min(days + 5, 180));
    }
  }
  const out = {
    code, days, source,
    bars: (bars || []).slice(-days),
    fetchedAt: new Date().toISOString(),
  };
  if (out.bars.length) chartCacheSet(key, out);
  return out;
}

/* ───────────────────────── 분봉 차트 (1·3·5·10·15·30·45·60분) ─────────────────────────
 * Render 서버 IP에서는 토스 API가 허용 IP 제한에 걸리므로, 인증·IP 제한이 없는
 * 네이버 모바일 분봉 공개 API를 쓴다.
 *
 *   GET https://m.stock.naver.com/api/chart/domestic/item/{code}/minute?startDateTime=YYYYMMDDHHmm&endDateTime=YYYYMMDDHHmm
 *     → [{ localDateTime:'20261218090000', currentPrice(종가), openPrice, highPrice, lowPrice, accumulatedTradingVolume(1분 거래량) }, ...]
 *   · startDateTime/endDateTime 을 주면 그 범위(최대 3755봉 ≈ 6거래일)를 돌려준다. 생략하면 최근 1거래일(약 620봉)만 온다.
 *   · fchart minute XML 은 종가·누적거래량만 있어 OHLCV 집계에 쓸 수 없다(대체 경로로 부적합).
 */
const MINUTE_TF = { '1m': 1, '3m': 3, '5m': 5, '10m': 10, '15m': 15, '30m': 30, '45m': 45, '60m': 60 };
const MINUTE_CACHE_MS = 45 * 1000;   // 분봉 짧은 캐시(45초) — 반복 조회 부하 완화
const minuteCache = new Map();
function minuteCacheGet(key) {
  const hit = minuteCache.get(key);
  if (hit && Date.now() - hit.t < MINUTE_CACHE_MS) return hit.v;
  minuteCache.delete(key);
  return null;
}
function minuteCacheSet(key, v) {
  minuteCache.set(key, { t: Date.now(), v });
  if (minuteCache.size > 120) minuteCache.delete(minuteCache.keys().next().value);
}

/** 네이버 모바일 분봉 JSON 배열을 정규화 봉 { date:'YYYY-MM-DD HH:mm', open, high, low, close, volume }로 바꾼다. */
function parseNaverMinuteBars(json) {
  if (!Array.isArray(json)) return [];
  const out = [];
  for (const row of json) {
    if (!row || typeof row !== 'object') continue;
    const dt = String(row.localDateTime || row.dateTime || row.date || '').replace(/[^0-9]/g, '');
    if (dt.length < 12) continue;
    const date = dt.slice(0, 4) + '-' + dt.slice(4, 6) + '-' + dt.slice(6, 8) + ' ' + dt.slice(8, 10) + ':' + dt.slice(10, 12);
    const open = toNum(row.openPrice !== undefined ? row.openPrice : row.open);
    const high = toNum(row.highPrice !== undefined ? row.highPrice : row.high);
    const low = toNum(row.lowPrice !== undefined ? row.lowPrice : row.low);
    const close = toNum(row.currentPrice !== undefined ? row.currentPrice : (row.closePrice !== undefined ? row.closePrice : row.close));
    if (open === null || high === null || low === null || close === null) continue;
    const volRaw = row.accumulatedTradingVolume !== undefined ? row.accumulatedTradingVolume : row.volume;
    const volume = toNum(volRaw);
    out.push({ date, open, high, low, close, volume: volume === null ? 0 : volume });
  }
  // 시간 오름차순 정렬, 같은 시각 중복은 나중 값으로 합친다
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const dedup = [];
  for (const b of out) {
    if (dedup.length && dedup[dedup.length - 1].date === b.date) dedup[dedup.length - 1] = b;
    else dedup.push(b);
  }
  return dedup;
}

/**
 * 1분봉을 N분봉(OHLCV)으로 정확히 집계한다.
 *   open=버킷 첫 봉 시가, high=최고가, low=최저가, close=마지막 봉 종가, volume=거래량 합,
 *   date=버킷 시작시각 'YYYY-MM-DD HH:mm' (자정 기준 minutes 배수로 내림 — 정규장 09:00 시작은 1·3·5·10·15·30·45·60분 모두에 정렬된다).
 */
function resampleMinuteBars(bars, minutes) {
  const m = Math.floor(Number(minutes));
  const list = Array.isArray(bars) ? bars : [];
  if (!(m > 0) || !list.length) return [];
  const sorted = list.filter(b => b && typeof b.date === 'string').slice()
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const out = [];
  let cur = null, curKey = '';
  for (const b of sorted) {
    const tm = String(b.date).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/);
    if (!tm) continue;
    const open = toNum(b.open), high = toNum(b.high), low = toNum(b.low), close = toNum(b.close);
    if (open === null || high === null || low === null || close === null) continue;
    const vol = toNum(b.volume);
    const hh = Number(tm[2]), mm = Number(tm[3]);
    const bucketMin = Math.floor((hh * 60 + mm) / m) * m;
    const bh = String(Math.floor(bucketMin / 60)).padStart(2, '0');
    const bm = String(bucketMin % 60).padStart(2, '0');
    const key = tm[1] + ' ' + bh + ':' + bm;
    if (!cur || curKey !== key) {
      cur = { date: key, open, high, low, close, volume: vol === null ? 0 : vol };
      curKey = key;
      out.push(cur);
    } else {
      if (high > cur.high) cur.high = high;
      if (low < cur.low) cur.low = low;
      cur.close = close;
      if (vol !== null) cur.volume += vol;
    }
  }
  return out;
}

/** 네이버 모바일 분봉 API(공개·인증 불필요). 최근 약 2주 범위를 요청하면 API 상한(3755봉 ≈ 6거래일)까지 돌려준다. */
async function fetchNaverMinuteBars(code) {
  const ymd = d => kstDate(d).replace(/-/g, '');
  const start = ymd(new Date(Date.now() - 13 * 86400000)) + '0900';
  const end = ymd(new Date()) + '2359';
  const qs = `startDateTime=${start}&endDateTime=${end}`;
  const urls = [
    `https://m.stock.naver.com/api/chart/domestic/item/${code}/minute?${qs}`,
    `https://api.stock.naver.com/chart/domestic/item/${code}/minute?${qs}`,
  ];
  let lastErr = null;
  for (const url of urls) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://m.stock.naver.com/', Accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status} — naver minute`);
      const txt = await r.text();
      let j;
      try { j = JSON.parse(txt); } catch { throw new Error('분봉 JSON 파싱 실패: ' + txt.slice(0, 80)); }
      const bars = parseNaverMinuteBars(j);
      if (!bars.length) throw new Error('네이버 분봉 응답이 비어 있음');
      return bars;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('분봉 데이터를 가져오지 못했습니다.');
}

/* 분봉 누적 아카이브 — data/minute-archive/{code}.json(또는 Upstash)을 5분 메모리 캐시해 읽는다. */
const minuteArchiveCache = new Map();
const MINUTE_ARCHIVE_CACHE_MS = 5 * 60 * 1000;
async function getMinuteArchiveForServer(code) {
  const hit = minuteArchiveCache.get(code);
  if (hit && Date.now() - hit.t < MINUTE_ARCHIVE_CACHE_MS) return hit.v;
  let v = { code, updatedAt: null, bars: [], source: 'none' };
  try {
    const loaded = await MinuteArchive.readArchiveAny(code);
    if (loaded && Array.isArray(loaded.bars)) v = loaded;
  } catch { /* 아카이브 없음/장애 시 최신 분봉만 사용 */ }
  minuteArchiveCache.set(code, { t: Date.now(), v });
  if (minuteArchiveCache.size > 120) minuteArchiveCache.delete(minuteArchiveCache.keys().next().value);
  return v;
}

/**
 * 분봉 차트 — 1분봉 원본(누적 아카이브가 있으면 병합)을 짧게 캐시하고 tf별로 resampleMinuteBars 로 집계한다(캐시 45초).
 * 응답에 archivedBars / archiveFrom 메타데이터를 함께 담는다(아카이브가 없으면 0 / null).
 */
async function getTerminalMinuteChart(code, tf) {
  const minutes = MINUTE_TF[tf];
  if (!minutes) throw new Error('지원하지 않는 분봉 주기: ' + tf);
  const key = 'min:' + code + ':' + tf;
  const hit = minuteCacheGet(key);
  if (hit) return { ...hit, cached: true };
  const rawKey = 'min:' + code + ':raw';
  let raw = minuteCacheGet(rawKey);
  if (!raw) {
    let archiveBars = [];
    try {
      const arch = await getMinuteArchiveForServer(code);
      archiveBars = arch && Array.isArray(arch.bars) ? arch.bars : [];
    } catch { archiveBars = []; }
    let latestBars = [];
    let latestErr = null;
    try { latestBars = await fetchNaverMinuteBars(code); } catch (e) { latestErr = e; }
    if (!latestBars.length && !archiveBars.length) throw latestErr || new Error('분봉 데이터를 가져오지 못했습니다.');
    const merged = MinuteArchive.mergeMinuteBars(archiveBars, latestBars);
    raw = {
      bars: merged,
      archivedBars: archiveBars.length,
      archiveFrom: archiveBars.length ? archiveBars[0].date : null,
    };
    if (raw.bars.length) minuteCacheSet(rawKey, raw);
  }
  const bars = minutes === 1 ? raw.bars.map(b => ({ ...b })) : resampleMinuteBars(raw.bars, minutes);
  const out = {
    code, timeframe: tf, minutes, isIntraday: true, source: 'naver-minute',
    bars,
    archivedBars: raw.archivedBars || 0,
    archiveFrom: raw.archiveFrom || null,
    lastDate: bars.length ? bars[bars.length - 1].date : null,
    fetchedAt: new Date().toISOString(),
  };
  if (bars.length) minuteCacheSet(key, out);
  return out;
}

app.get('/api/chart/:code', async (req, res) => {
  const raw = String(req.params.code || '').trim();
  const code = normalizeStockCode(raw);
  if (!code) return res.status(400).json({ error: '종목코드는 6자리 숫자(또는 영문·숫자 6자리)입니다.' });
  const tf = String(req.query.tf || '1d').trim().toLowerCase() || '1d';
  if (tf !== '1d') {
    if (!Object.prototype.hasOwnProperty.call(MINUTE_TF, tf)) {
      return res.status(400).json({ error: 'tf는 1d 또는 1m·3m·5m·10m·15m·30m·45m·60m 중 하나입니다.' });
    }
    try {
      const out = await getTerminalMinuteChart(code, tf);
      if (!out.bars.length) return res.status(502).json({ error: '분봉 데이터를 가져오지 못했습니다.' });
      res.set('Cache-Control', 'no-store, must-revalidate');
      return res.json(out);
    } catch (e) {
      return res.status(502).json({ error: e.message });
    }
  }
  try {
    const out = await getTerminalChart(code, req.query.days);
    if (!out.bars.length) return res.status(502).json({ error: '일봉 데이터를 가져오지 못했습니다.' });
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.json(out);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/** 지수 하나(KOSPI·KOSDAQ)의 현재 지수와 등락. 네이버 모바일 증권 지수 API. */
async function fetchIndexBasic(indexCode) {
  const url = `https://m.stock.naver.com/api/index/${indexCode}/basic`;
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', Referer: 'https://m.stock.naver.com/' },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('JSON 파싱 실패: ' + text.slice(0, 120)); }
  const value = toNum(j.closePrice);
  if (value == null) throw new Error('지수 현재가 없음');
  return {
    ok: true,
    code: j.itemCode || indexCode,
    name: j.stockName || indexCode,
    value,
    change: toNum(j.compareToPreviousClosePrice),
    changePct: toNum(j.fluctuationsRatio),
    direction: (j.compareToPreviousPrice && j.compareToPreviousPrice.name) || null,
    marketStatus: j.marketStatus || null,
    tradedAt: j.localTradedAt || null,
  };
}

app.get('/api/market-strip', async (req, res) => {
  const cached = cacheGet('strip:v1');
  if (cached) { res.set('Cache-Control', 'no-store, must-revalidate'); return res.json({ ...cached, cached: true }); }
  const indices = await Promise.all(['KOSPI', 'KOSDAQ'].map(async name => {
    try { return await fetchIndexBasic(name); }
    catch (e) { return { ok: false, code: name, name, error: e.message }; }
  }));
  const payload = { indices, fetchedAt: new Date().toISOString() };
  // 둘 다 성공했을 때만 5분 캐시한다. 한쪽이라도 실패하면 다음 요청에서 다시 시도해
  // 일시 장애가 5분짜리 "데이터 없음"으로 굳지 않게 한다.
  if (indices.every(x => x.ok)) cacheSet('strip:v1', payload);
  res.set('Cache-Control', 'no-store, must-revalidate');
  res.json(payload);
});

/* ───────────────────────── 실시간 시세 (네이버 폴링 · 공개) ─────────────────────────
 *
 * 증권플러스 관심종목처럼 3초 간격으로 바뀌는 현재가를 보여주기 위한 배치 시세 API.
 * Render는 토스증권 Open API 허용 IP(13.237.41.53)가 아니라서 토스를 직접 못 부르므로,
 * 공개 네이버 폴링 API를 서버에서 대신 호출한다. 주식·ETF·ETN(6자리 영숫자)과
 * KOSPI·KOSDAQ 지수를 한 번에 받아 오고, 동시 접속자가 매 3초 몰려도 네이버를 두드리지
 * 않도록 짧은 인메모리 마이크로 캐시(1.5초)를 둔다.
 *
 *   GET /api/realtime?codes=005930,000660,KOSPI,KOSDAQ
 *   → { asOf, marketStatus, pollMs: 3000, items: { "005930": { code, name, price, change, changePct, volume, direction, assetType }, ... } }
 */
const REALTIME_POLL_MS = 3000;
const REALTIME_CACHE_MS = 1500;
const REALTIME_MAX_CODES = 50;
const REALTIME_INDEX_CODES = new Set(['KOSPI', 'KOSDAQ']);
const REALTIME_KNOWN_ETFS = new Set([
  ...SEARCH_SEED_ETFS.map(x => String(x[0]).toUpperCase()),
  '0162Z0', '069500', '102110', '133690', '411060',
]);
const realtimeCache = new Map();
const REALTIME_HEADERS = {
  'User-Agent': UA,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'ko-KR,ko;q=0.9',
  Referer: 'https://finance.naver.com/',
};

function realtimeCacheGet(key) {
  const hit = realtimeCache.get(key);
  if (hit && Date.now() - hit.t < REALTIME_CACHE_MS) return hit.v;
  realtimeCache.delete(key);
  return null;
}
function realtimeCacheSet(key, v) {
  realtimeCache.set(key, { t: Date.now(), v });
  if (realtimeCache.size > 200) realtimeCache.delete(realtimeCache.keys().next().value);
}

/** codes 파라미터(문자열·배열) → 검증된 코드 목록. 1~6자리 숫자는 0을 채우고, 영문 포함 6자리는 대문자로. */
function normalizeRealtimeCodes(raw) {
  const parts = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(',');
  const out = [];
  const invalid = [];
  const seen = new Set();
  for (const part of parts) {
    const s = String(part == null ? '' : part).trim().toUpperCase();
    if (!s) continue;
    let code = null;
    if (REALTIME_INDEX_CODES.has(s)) code = s;
    else if (/^\d{1,6}$/.test(s)) code = s.padStart(6, '0');
    else if (/^[0-9A-Z]{6}$/.test(s) && /\d/.test(s)) code = s;
    if (!code) { if (invalid.length < 50) invalid.push(s); continue; }
    if (seen.has(code)) continue;
    seen.add(code);
    if (out.length < REALTIME_MAX_CODES) out.push(code);
    else if (!invalid.includes('__truncated__')) invalid.push('__truncated__');
  }
  const truncated = invalid.includes('__truncated__');
  return { codes: out, invalid: invalid.filter(x => x !== '__truncated__'), truncated };
}

/** ETF/ETN 구분은 검색 카탈로그가 있으면 그걸 쓰고, 없으면 주요 ETF 목록·영숫자 코드 규칙으로 추정한다. */
function realtimeAssetType(code) {
  const c = String(code || '').toUpperCase();
  if (REALTIME_INDEX_CODES.has(c)) return 'index';
  try {
    if (searchCatalogue && searchCatalogue.byCode && searchCatalogue.byCode.has(c)) {
      const item = searchCatalogue.byCode.get(c);
      if (item && item.assetType) return item.assetType;
    }
  } catch { /* 카탈로그 미빌드 무시 */ }
  if (REALTIME_KNOWN_ETFS.has(c)) return 'etf';
  if (/[A-Z]/.test(c)) return 'etf';   // 신형 영숫자 ETF 코드(0162Z0 등)
  return 'stock';
}

/** 네이버 폴링 응답(time "20261221132713" KST)을 ISO 8601로 바꾼다. */
function naverPollingTimeToIso(t) {
  const s = String(t == null ? '' : t).trim();
  if (!/^\d{14}$/.test(s)) return null;
  return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) + 'T' +
    s.slice(8, 10) + ':' + s.slice(10, 12) + ':' + s.slice(12, 14) + '+09:00';
}

/* NXT(넥스트레이드) 프리마켓(08:00~08:50)·애프터마켓(15:40~20:00) 통합시세.
 * 네이버 폴링 응답의 overMarketPriceInfo(개별 종목)와 integratedPriceInfo(통합 OHLCV)를
 * 정리한다. KRX 정규장이 OPEN일 때는 KRX 체결가를 그대로 쓰고, KRX가 PREOPEN/CLOSE 등
 * 정규장 밖일 때 NXT overMarketStatus가 OPEN이고 overPrice가 있으면 NXT 체결가를
 * 활성 표시가(isNxtActive)로 올린다. KRX 값은 krx* 필드에 그대로 보존한다. */
/** 거래대금 원시값(원) → 숫자. 원시값이 없으면 "1,144억"·"1조 4,796억" 같은 한글 단위 문자열을 원으로 환산한다. */
function toWonAmount(raw, text) {
  if (raw != null && String(raw).trim() !== '') {
    const n = toNum(raw);
    if (n != null) return n;
  }
  if (text == null) return null;
  let s = String(text).replace(/\s|,|\u00a0/g, '');
  if (!s) return null;
  let sign = 1;
  if (s[0] === '-') { sign = -1; s = s.slice(1); }
  s = s.replace(/원$/, '');
  if (!s) return null;
  // "1조4,796억"처럼 단위가 여러 개 붙은 문자열도 각 구간을 합산한다(네이버 실시간 시세 표시값 형식).
  const MULT = { '조': 1e12, '억': 1e8, '만': 1e4 };
  const re = /(\d+(?:\.\d+)?)(조|억|만)?/g;
  let total = 0, matched = 0, consumed = '';
  let m;
  while ((m = re.exec(s)) !== null) {
    total += parseFloat(m[1]) * (m[2] ? MULT[m[2]] : 1);
    matched++;
    consumed += m[0];
  }
  if (!matched || consumed !== s) return null;
  return sign * total;
}

function parseNaverOverMarket(d) {
  const om = d && d.overMarketPriceInfo && typeof d.overMarketPriceInfo === 'object' ? d.overMarketPriceInfo : null;
  if (!om) return null;
  const overPrice = toNum(om.overPrice);
  let overChange = toNum(om.compareToPreviousClosePrice);
  if (overChange == null) overChange = 0;
  let overChangePct = toNum(om.fluctuationsRatio);
  if (overChangePct == null && overPrice != null) {
    const prev = overPrice - overChange;
    overChangePct = prev > 0 ? (overChange / prev) * 100 : 0;
  }
  const overVolume = toNum(om.accumulatedTradingVolumeRaw != null ? om.accumulatedTradingVolumeRaw : om.accumulatedTradingVolume);
  const overTradingValue = toWonAmount(om.accumulatedTradingValueRaw, om.accumulatedTradingValue);
  return {
    tradingSessionType: om.tradingSessionType ? String(om.tradingSessionType).toUpperCase() : null,
    overMarketStatus: om.overMarketStatus ? String(om.overMarketStatus).toUpperCase() : null,
    overPrice,
    overChange,
    overChangePct: overChangePct == null ? 0 : overChangePct,
    overVolume: overVolume == null ? null : overVolume,
    overTradingValue: overTradingValue == null ? null : overTradingValue,
    overOpen: toNum(om.openPrice),
    overHigh: toNum(om.highPrice),
    overLow: toNum(om.lowPrice),
    overTradedAt: om.localTradedAt || null,
  };
}

function parseNaverIntegratedPrice(d) {
  const it = d && d.integratedPriceInfo && typeof d.integratedPriceInfo === 'object' ? d.integratedPriceInfo : null;
  if (!it) return null;
  return {
    open: toNum(it.openPrice),
    high: toNum(it.highPrice),
    low: toNum(it.lowPrice),
    volume: toNum(it.accumulatedTradingVolumeRaw != null ? it.accumulatedTradingVolumeRaw : it.accumulatedTradingVolume),
    tradingValue: toWonAmount(it.accumulatedTradingValueRaw, it.accumulatedTradingValue),
  };
}

/** NXT 활성 세션(tradingSessionType)을 정한다. 없으면 KRX 상태로 프리/애프터를 추정한다. */
function resolveNxtSession(over, krxStatus) {
  const t = over && over.tradingSessionType;
  if (t === 'PRE_MARKET' || t === 'AFTER_MARKET') return t;
  if (t === 'REGULAR') return 'REGULAR';
  return krxStatus === 'PREOPEN' ? 'PRE_MARKET' : 'AFTER_MARKET';
}

/** 표시 세션 라벨 — 프리마켓 · 정규장 · 애프터마켓 · 장전 · 시간외 · 장마감. */
function sessionLabelFor(session) {
  if (session === 'PRE_MARKET') return '프리마켓';
  if (session === 'AFTER_MARKET') return '애프터마켓';
  if (session === 'REGULAR' || session === 'OPEN') return '정규장';
  if (session === 'PREOPEN') return '장전';
  if (session === 'AFTER') return '시간외';
  if (session === 'CLOSE' || session === 'CLOSED') return '장마감';
  return null;
}

/** 활성 NXT 표시가를 items에서 모아 최상위 요약(nxtActive · nxtSession)을 만든다. */
function summarizeNxtSession(items) {
  let active = false;
  let session = null;
  for (const k of Object.keys(items || {})) {
    const it = items[k];
    if (!it || !it.isNxtActive || !it.session) continue;
    if (!active || it.session === 'PRE_MARKET') { active = true; session = it.session; }
  }
  return { nxtActive: active, nxtSession: active ? session : null };
}

function parseNaverRealtimeItems(json, kind) {
  const datas = json && Array.isArray(json.datas) ? json.datas : [];
  const items = {};
  let latestTradedAt = null;
  for (const d of datas) {
    if (!d || typeof d !== 'object') continue;
    const code = String(d.symbolCode || d.itemCode || '').trim().toUpperCase();
    if (!code) continue;
    const isIndex = kind === 'index' || REALTIME_INDEX_CODES.has(code);
    const krxPrice = toNum(d.closePriceRaw != null ? d.closePriceRaw : d.closePrice);
    if (krxPrice == null) continue;
    let krxChange = toNum(d.compareToPreviousClosePriceRaw != null ? d.compareToPreviousClosePriceRaw : d.compareToPreviousClosePrice);
    if (krxChange == null) krxChange = 0;
    let krxChangePct = toNum(d.fluctuationsRatioRaw != null ? d.fluctuationsRatioRaw : d.fluctuationsRatio);
    if (krxChangePct == null) {
      const prev = krxPrice - krxChange;
      krxChangePct = prev > 0 ? (krxChange / prev) * 100 : 0;
    }
    const krxVolume = toNum(d.accumulatedTradingVolumeRaw != null ? d.accumulatedTradingVolumeRaw : d.accumulatedTradingVolume);
    // KRX 정규장 누적 거래대금(원) — 네이버 실시간 폴링 최상위 accumulatedTradingValueRaw(실값). 없으면 null.
    const krxTradingValue = toWonAmount(d.accumulatedTradingValueRaw, d.accumulatedTradingValue);
    const krxStatus = d.marketStatus ? String(d.marketStatus).toUpperCase() : null;
    const krxTradedAt = d.localTradedAt || null;
    const over = isIndex ? null : parseNaverOverMarket(d);
    const integrated = isIndex ? null : parseNaverIntegratedPrice(d);
    const overReady = !!(over && over.overMarketStatus === 'OPEN' && over.overPrice != null && over.overPrice > 0);
    // KRX 정규장이 OPEN이면 KRX 체결가가 활성가. 정규장 밖(PREOPEN·CLOSE 등)에서 NXT가 열려 있으면 NXT 체결가를 활성가로.
    const isNxtActive = !!(!isIndex && overReady && krxStatus !== 'OPEN');
    let session = null;
    if (krxStatus === 'OPEN') session = 'REGULAR';
    else if (isNxtActive) session = resolveNxtSession(over, krxStatus);
    else if (krxStatus) session = krxStatus;
    const marketLabel = sessionLabelFor(session);

    const price = isNxtActive ? over.overPrice : krxPrice;
    const change = isNxtActive ? over.overChange : krxChange;
    const changePct = isNxtActive ? over.overChangePct : krxChangePct;
    const vol = isNxtActive ? over.overVolume : krxVolume;
    const direction = change > 0 ? 'up' : (change < 0 ? 'down' : 'flat');
    const open = isNxtActive ? over.overOpen : toNum(d.openPrice);
    const high = isNxtActive ? over.overHigh : toNum(d.highPrice);
    const low = isNxtActive ? over.overLow : toNum(d.lowPrice);
    const tradedAt = isNxtActive ? (over.overTradedAt || krxTradedAt) : krxTradedAt;
    items[code] = {
      code,
      name: String(d.stockName || d.name || code).trim(),
      price,
      change,
      changePct,
      volume: vol == null ? null : vol,
      // 오늘 거래대금(원) — KRX 정규장 누적 거래대금 실값(네이버 최상위 accumulatedTradingValueRaw).
      // NXT 통합 거래대금은 integrated.tradingValue, NXT 단독은 overTradingValue를 쓴다.
      krxTradingValue: krxTradingValue == null ? null : krxTradingValue,
      direction,
      open: open == null ? null : open,
      high: high == null ? null : high,
      low: low == null ? null : low,
      assetType: isIndex ? 'index' : realtimeAssetType(code),
      marketStatus: krxStatus,
      tradedAt,
      // 활성 표시 세션
      session,
      sessionLabel: marketLabel,
      marketLabel,
      // NXT 통합시세 상태
      isNxtActive,
      isOverMarket: overReady,
      overMarketStatus: over ? over.overMarketStatus : null,
      tradingSessionType: over ? over.tradingSessionType : null,
      overPrice: over ? over.overPrice : null,
      overChange: over ? over.overChange : null,
      overChangePct: over ? over.overChangePct : null,
      overVolume: over ? over.overVolume : null,
      overTradingValue: over ? over.overTradingValue : null,
      overOpen: over ? over.overOpen : null,
      overHigh: over ? over.overHigh : null,
      overLow: over ? over.overLow : null,
      overTradedAt: over ? over.overTradedAt : null,
      integrated,
      integratedPrice: isNxtActive ? over.overPrice : krxPrice,
      // KRX 정규장 원본 보존
      krxPrice,
      krxChange,
      krxChangePct,
      krxVolume: krxVolume == null ? null : krxVolume,
      krxMarketStatus: krxStatus,
      krxTradedAt,
    };
    const ts = tradedAt || krxTradedAt;
    if (ts && (!latestTradedAt || String(ts) > latestTradedAt)) latestTradedAt = String(ts);
  }
  return { items, time: naverPollingTimeToIso(json && json.time), latestTradedAt };
}

async function fetchNaverRealtimeGroup(kind, codes) {
  const url = 'https://polling.finance.naver.com/api/realtime/domestic/' + kind + '/' + codes.map(encodeURIComponent).join(',');
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch { /* 무시 */ } }, 6000) : null;
  try {
    const r = await fetch(url, { headers: REALTIME_HEADERS, signal: ctrl ? ctrl.signal : undefined });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    let j;
    try { j = JSON.parse(text); } catch { throw new Error('JSON 아님: ' + text.slice(0, 80)); }
    return j;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pickMarketStatus(items) {
  const vals = Object.keys(items).map(k => items[k] && items[k].marketStatus).filter(Boolean);
  if (!vals.length) return null;
  if (vals.includes('OPEN')) return 'OPEN';
  if (vals.includes('PREOPEN')) return 'PREOPEN';
  if (vals.includes('AFTER')) return 'AFTER';
  return vals[0];
}

async function getRealtimeQuotes(codes) {
  const key = codes.slice().sort().join(',');
  const hit = realtimeCacheGet(key);
  if (hit) return { ...hit, cached: true };

  const stockCodes = codes.filter(c => !REALTIME_INDEX_CODES.has(c));
  const indexCodes = codes.filter(c => REALTIME_INDEX_CODES.has(c));
  const jobs = [];
  if (stockCodes.length) jobs.push({ kind: 'stock', codes: stockCodes, p: fetchNaverRealtimeGroup('stock', stockCodes) });
  if (indexCodes.length) jobs.push({ kind: 'index', codes: indexCodes, p: fetchNaverRealtimeGroup('index', indexCodes) });

  const settled = await Promise.allSettled(jobs.map(j => j.p));
  const items = {};
  const errors = [];
  const times = [];
  let latestTradedAt = null;
  settled.forEach((r, i) => {
    const job = jobs[i];
    if (r.status === 'rejected') {
      errors.push({ kind: job.kind, codes: job.codes, error: (r.reason && r.reason.message) || String(r.reason) });
      return;
    }
    const parsed = parseNaverRealtimeItems(r.value, job.kind);
    Object.assign(items, parsed.items);
    if (parsed.time) times.push(parsed.time);
    if (parsed.latestTradedAt && (!latestTradedAt || parsed.latestTradedAt > latestTradedAt)) latestTradedAt = parsed.latestTradedAt;
  });

  if (!Object.keys(items).length && errors.length) {
    const err = new Error('실시간 시세를 가져오지 못했습니다: ' + errors.map(e => e.kind + ' ' + e.error).join(' / '));
    err.errors = errors;
    throw err;
  }

  const asOf = times.sort().pop() || latestTradedAt || new Date().toISOString();
  const missing = codes.filter(c => !items[c] && !errors.some(e => e.codes.includes(c)));
  const nxt = summarizeNxtSession(items);
  const payload = {
    asOf,
    marketStatus: pickMarketStatus(items),
    nxtActive: nxt.nxtActive,
    nxtSession: nxt.nxtSession,
    pollMs: REALTIME_POLL_MS,
    items,
    missing,
    errors,
    cached: false,
  };
  // 하나라도 실제 시세가 있으면 1.5초 마이크로 캐시. 전체 실패는 캐시하지 않는다.
  if (Object.keys(items).length) realtimeCacheSet(key, payload);
  return payload;
}

app.get('/api/realtime', async (req, res) => {
  res.set('Cache-Control', 'no-store, must-revalidate');
  const raw = req.query.codes;
  if (raw == null || String(Array.isArray(raw) ? raw.join(',') : raw).trim() === '') {
    return res.status(400).json({ error: 'codes 파라미터가 필요합니다. 예: /api/realtime?codes=005930,000660,KOSPI,KOSDAQ' });
  }
  const norm = normalizeRealtimeCodes(raw);
  if (!norm.codes.length) {
    return res.json({
      asOf: new Date().toISOString(), marketStatus: null, pollMs: REALTIME_POLL_MS,
      items: {}, missing: [], invalid: norm.invalid, truncated: false,
      error: '유효한 종목코드·지수 코드가 없습니다.',
    });
  }
  try {
    const out = await getRealtimeQuotes(norm.codes);
    const payload = {
      asOf: out.asOf,
      marketStatus: out.marketStatus,
      nxtActive: !!out.nxtActive,
      nxtSession: out.nxtSession || null,
      pollMs: out.pollMs,
      items: out.items,
    };
    if (out.missing && out.missing.length) payload.missing = out.missing;
    if (norm.invalid.length) payload.invalid = norm.invalid;
    if (out.errors && out.errors.length) payload.errors = out.errors;
    if (out.cached) payload.cached = true;
    if (norm.truncated) payload.truncated = true;
    res.json(payload);
  } catch (e) {
    res.status(502).json({ error: e.message, errors: e.errors || undefined });
  }
});

app.get('/api/terminal/flow/:code', async (req, res) => {
  const raw = String(req.params.code || '').trim();
  const code = normalizeStockCode(raw);
  if (!code) return res.status(400).json({ error: '종목코드는 6자리 숫자(또는 영문·숫자 6자리)입니다.' });
  const n = Number(req.query.days);
  const days = Math.max(5, Math.min(20, Number.isFinite(n) && n > 0 ? Math.floor(n) : 10));
  try {
    const flow = await fetchInvestorFlow(code, days);
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.json({
      code, days,
      hasData: !!flow.hasData,
      flowStrength: flow.flowStrength,
      flowStrengthPct: flow.flowStrength != null ? Math.round(flow.flowStrength * 10000) / 100 : null,
      volumeRatio: flow.volumeRatio,
      flowSum: flow.flowSum,
      volAvg20: flow.volAvg20,
      lastVol: flow.lastVol,
      rows: (flow.rows || []).slice(-days).map(r => ({ date: r.date, volume: r.volume, instNet: r.instNet, foreignNet: r.foreignNet })),
      sourceUrl: flow.url,
      fetchedAt: new Date().toISOString(),
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/* ───────────────────────── 종합 최적화 모델 (/api/optimal-signals) ─────────────────────────
 *
 * GET /api/optimal-signals — 공개 스냅샷(intraday-state) + 관심종목(watchlist) + 저평가 후보 상위 종목
 * (최대 30개)에 대해 일봉 180봉과 수급을 조회·계산해 종합 점수(0~100) 내림차순으로 돌려준다.
 *  · 15분 메모리 캐시로 Render 메모리·응답시간을 보호하고, 종목 조회 병렬 동시성은 4로 제한한다.
 *  · ?refresh=1 은 소유자(Basic/세션)이거나 마지막 빌드 후 3분 쿨다운이 지났을 때만 허용한다.
 */
const OPTIMAL_CACHE_MS = 15 * 60 * 1000;
const OPTIMAL_REFRESH_COOLDOWN_MS = 3 * 60 * 1000;
const OPTIMAL_MAX_STOCKS = 30;
const OPTIMAL_WATCHLIST_MAX = 12;   // 종합 스캔에 넣는 관심종목 몫 상한(섹터별 라운드로빈)
const OPTIMAL_BARS = 180;
const OPTIMAL_TURNOVER_DAYS = 20;   // 평균 거래대금 기준 거래일 수(최근 완료된 최대 20거래일)
const OPTIMAL_CONCURRENCY = 4;
let optimalCache = null;
let optimalBuiltAt = 0;
let optimalInFlight = null;

function isOwnerRequest(req) {
  const { user, pass } = statsCreds();
  const hdr = req.headers.authorization || '';
  const [scheme, encoded] = hdr.split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep >= 0 && safeEqualStr(decoded.slice(0, sep), user) && safeEqualStr(decoded.slice(sep + 1), pass)) return true;
  }
  const cookie = parseCookies(req)[FP_SESSION_COOKIE];
  if (cookie && verifySessionToken(cookie, Math.floor(Date.now() / 1000))) return true;
  return false;
}

/** 동시 실행 수를 limit으로 제한하는 비동기 map. */
async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const out = new Array(list.length);
  const maxWorkers = Math.max(1, Math.min(list.length || 1, Math.floor(Number(limit) || 1)));
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= list.length) return;
      try { out[i] = await fn(list[i], i); }
      catch (e) { out[i] = null; }
    }
  }
  await Promise.all(Array.from({ length: maxWorkers }, worker));
  return out;
}

function normalizeOptimalCode(raw) {
  const s = String(raw == null ? '' : raw).trim();
  return /^\d{1,6}$/.test(s) ? s.padStart(6, '0') : s;
}

/**
 * 종합 스캔 대상 선택: 관심종목 → 저평가 신호(괴리율 큰 순) → 스냅샷 저평가 종목(괴리율 큰 순), 최대 max개.
 * 공개 스냅샷에 없는 종목도 관심종목 코드면 포함하되, 적정가를 못 구하면 가치 항목만 실패 처리된다.
 */
function pickOptimalUniverse(watchSource, state, max) {
  const cap = Math.max(1, Math.floor(Number(max) || OPTIMAL_MAX_STOCKS));
  const out = [];
  const seen = new Set();
  const names = new Map();
  const sig = (state && state.signals) || {};
  for (const key of ['undervalued', 'newlyEntered', 'reachedFair']) {
    for (const s of (Array.isArray(sig[key]) ? sig[key] : [])) {
      if (!s || !s.code) continue;
      const c = normalizeOptimalCode(s.code);
      if (/^\d{6}$/.test(c) && s.name && !names.has(c)) names.set(c, String(s.name));
    }
  }
  const add = (rawCode, rawName, origin) => {
    const code = normalizeOptimalCode(rawCode);
    if (!/^\d{6}$/.test(code) || seen.has(code) || out.length >= cap) return false;
    seen.add(code);
    out.push({ code, name: rawName ? String(rawName) : (names.get(code) || code), origin });
    return true;
  };
  // 관심종목이 9개 섹터·110여 종목으로 늘어도 종합 스캔 30개를 관심종목만 채우지 않도록,
  // 카테고리를 번갈아 고르게 앞쪽에서 최대 OPTIMAL_WATCHLIST_MAX개만 넣고 나머지는 저평가 신호·스냅샷에 맡긴다.
  let wlPicked = 0;
  for (const s of watchlistPickOrder(watchSource)) {
    if (wlPicked >= OPTIMAL_WATCHLIST_MAX) break;
    if (add(s && s.code, s && s.name, 'watchlist')) wlPicked++;
  }
  const undervalued = (Array.isArray(sig.undervalued) ? sig.undervalued : []).slice().sort((a, b) => {
    const ga = Number(a && a.gapPct), gb = Number(b && b.gapPct);
    const va = Number.isFinite(ga) ? ga : 999, vb = Number.isFinite(gb) ? gb : 999;
    return (va - vb) || String((a && a.code) || '').localeCompare(String((b && b.code) || ''));
  });
  for (const s of undervalued) add(s && s.code, s && s.name, 'undervalued');
  const snapEntries = Object.entries((state && state.snapshot) || {}).map(([code, v]) => {
    const price = v && Number(v.price), fair = v && Number(v.fairPrice);
    const g = (price > 0 && fair > 0) ? gapPct(price, fair) : null;
    return { code, gap: g };
  }).filter(x => x.gap != null && x.gap < 0)
    .sort((a, b) => (a.gap - b.gap) || String(a.code).localeCompare(String(b.code)));
  for (const e of snapEntries) add(e.code, names.get(normalizeOptimalCode(e.code)), 'snapshot');
  return out;
}

/**
 * 일봉(오름차순)에서 최근 완료된 최대 days거래일의 일평균 거래대금(원)을 계산한다.
 *  · 일봉 API(네이버 차트)는 날짜·OHLC·거래량만 주고 일별 거래대금 필드가 없으므로
 *    일별 거래대금 = 종가 × 거래량 (근사, basis 'close_x_volume')으로 계산한다.
 *  · 오늘(KST) 날짜 봉은 장중 미완성 봉일 수 있어 제외하고, 그 이전에 완료된 봉만 쓴다.
 *  · 종가·거래량이 유효하지 않은 봉(0·null)은 건너뛴다. 쓸 봉이 없으면 null.
 */
function avgTradingValueFromBars(bars, opts) {
  const maxDays = Math.max(1, Math.floor(Number(opts && opts.days) || OPTIMAL_TURNOVER_DAYS));
  const today = (opts && opts.today) || kstDate();
  const list = Array.isArray(bars) ? bars : [];
  const picked = [];
  for (let i = list.length - 1; i >= 0 && picked.length < maxDays; i--) {
    const b = list[i];
    if (!b) continue;
    const date = String(b.date || '');
    if (!date || date >= today) continue;   // 오늘(장중) 봉·미래 날짜 제외
    const close = finitePosNum(b.close);
    const vol = finitePosNum(b.volume);
    if (close === null || vol === null) continue;
    picked.push({ date, value: close * vol });
  }
  if (!picked.length) return null;
  const sum = picked.reduce((a, x) => a + x.value, 0);
  return {
    avg: sum / picked.length,
    days: picked.length,
    requestedDays: maxDays,
    fromDate: picked[picked.length - 1].date,
    toDate: picked[0].date,
    basis: 'close_x_volume',
  };
}

/** 종합 결과·추적 항목에 붙일 평균 거래대금 필드(하위 호환 — 필드 추가만 한다). */
function attachAvgTradingValue(target, bars, opts) {
  const tv = avgTradingValueFromBars(bars, opts);
  target.avgTradingValue20d = tv ? Math.round(tv.avg) : null;
  target.avgTradingValueDays = tv ? tv.days : 0;
  target.avgTradingValueBasis = tv ? tv.basis : null;
  target.avgTradingValueFrom = tv ? tv.fromDate : null;
  target.avgTradingValueTo = tv ? tv.toDate : null;
  return target;
}

async function buildOptimalSignals() {
  const [watchSource, state] = await Promise.all([getWatchlistSource(), getIntradayState()]);
  const universe = pickOptimalUniverse(watchSource, state);
  const opts = (state && state.options) || {};
  const regime = ['up', 'flat', 'down'].includes(opts.regime) ? opts.regime : 'up';
  const kbasePct = Number.isFinite(Number(opts.kbasePct)) ? Number(opts.kbasePct) : 4.64;
  const snapshot = (state && state.snapshot) || {};

  const scanned = await mapLimit(universe, OPTIMAL_CONCURRENCY, async (item) => {
    const snap = snapshot[item.code] && typeof snapshot[item.code] === 'object' ? snapshot[item.code] : null;
    const [chartR, flowR] = await Promise.allSettled([
      getTerminalChart(item.code, OPTIMAL_BARS),
      fetchInvestorFlow(item.code, 5),
    ]);
    const chart = chartR.status === 'fulfilled' ? chartR.value : null;
    const bars = chart && Array.isArray(chart.bars) ? chart.bars : [];
    const flowRaw = flowR.status === 'fulfilled' ? flowR.value : null;
    const flow = flowRaw && flowRaw.hasData
      ? { flowStrength: flowRaw.flowStrength, volumeRatio: flowRaw.volumeRatio }
      : null;
    const lastClose = bars.length ? Number(bars[bars.length - 1].close) : null;
    const snapPrice = snap ? Number(snap.price) : NaN;
    const snapFair = snap ? Number(snap.fairPrice) : NaN;
    const price = Number.isFinite(snapPrice) && snapPrice > 0 ? snapPrice : (Number.isFinite(lastClose) && lastClose > 0 ? lastClose : null);
    const fairPrice = Number.isFinite(snapFair) && snapFair > 0 ? snapFair : null;
    const res = CompositeSignal.evaluateSignal({
      code: item.code,
      name: snap && snap.name ? String(snap.name) : item.name,
      price, fairPrice, flow, bars,
    });
    res.origin = item.origin;
    attachAvgTradingValue(res, bars);   // 최근 완료 20거래일 평균 거래대금(종가×거래량 근사)
    if (chartR.status === 'rejected') {
      res.note = '일봉 조회 실패: ' + (chartR.reason && chartR.reason.message ? chartR.reason.message : String(chartR.reason));
    }
    return res;
  });

  const results = scanned.filter(Boolean).sort((a, b) =>
    (b.totalScore - a.totalScore) || (b.matchCount - a.matchCount) || String(a.code).localeCompare(String(b.code))
  );
  optimalBuiltAt = Date.now();
  const payload = {
    ok: true,
    updatedAt: new Date().toISOString(),
    sourceStateAt: (state && state.updatedAt) || null,
    options: {
      regime, kbasePct,
      entryGapPct: Number.isFinite(Number(opts.entryGapPct)) ? Number(opts.entryGapPct) : 0,
      reachBandPct: Number.isFinite(Number(opts.reachBandPct)) ? Number(opts.reachBandPct) : 0,
    },
    summary: {
      universe: universe.length,
      scanned: results.length,
      matched5: results.filter(r => r.matchCount >= 5).length,
      matched4: results.filter(r => r.matchCount >= 4).length,
      matched3: results.filter(r => r.matchCount >= 3).length,
    },
    disclaimer: CompositeSignal.DISCLAIMER,
    results,
  };
  optimalCache = { at: Date.now(), payload };
  // 4/5 이상 신호는 실전 성과 추적(포워드 테스트) 기록에 자동 편입 — 실패해도 메인 스캔 응답은 유지
  try { await syncOptimalTrackFromSignals(payload); }
  catch (e) { console.warn('[optimal-track] sync 실패:', e && e.message ? e.message : e); }
  return payload;
}

app.get('/api/optimal-signals', async (req, res) => {
  try {
    const now = Date.now();
    const refreshReq = String(req.query.refresh || '') === '1';
    const owner = isOwnerRequest(req);
    const cacheAge = optimalCache ? now - optimalCache.at : Infinity;
    const cooldownRemainMs = Math.max(0, OPTIMAL_REFRESH_COOLDOWN_MS - (now - optimalBuiltAt));
    const refreshAllowed = refreshReq && (owner || !optimalBuiltAt || cooldownRemainMs <= 0);
    if (optimalCache && cacheAge < OPTIMAL_CACHE_MS && !refreshAllowed) {
      res.set('Cache-Control', 'no-store, must-revalidate');
      const body = { ...optimalCache.payload, cached: true, cacheAgeSec: Math.round(cacheAge / 1000) };
      if (refreshReq && !owner && cooldownRemainMs > 0) {
        body.refreshSkipped = 'cooldown';
        body.cooldownRemainSec = Math.ceil(cooldownRemainMs / 1000);
      }
      return res.json(body);
    }
    if (optimalInFlight) {
      const shared = await optimalInFlight;
      res.set('Cache-Control', 'no-store, must-revalidate');
      return res.json({ ...shared, cached: true, shared: true });
    }
    optimalInFlight = buildOptimalSignals().finally(() => { optimalInFlight = null; });
    const payload = await optimalInFlight;
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.json({ ...payload, cached: false });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/* ───────────────────────── 종합 4/5+ 실전 성과 추적 (/api/optimal-track) ─────────────────────────
 *
 * 과거 재무·수급 데이터가 없어 10년 백테스트에서 빠졌던 '종합 최적화 모델'의 4/5 이상 신호를
 * 오늘부터 포착 기록(forward test)으로 누적해 실제 성과를 검증한다.
 *  · 저장: Upstash Redis(fairprice:optimal-track-log) → 메모리 → 로컬 JSON(data/optimal-track-log.json) 폴백
 *  · /api/optimal-signals 스캔이 실행될 때마다 4/5 이상 종목을 자동 편입(중복은 최근 포착일만 갱신)
 *  · 1개월(20거래일)·3개월(60거래일) 도달 시점 수익률과 같은 기간 KODEX 200(069500)·나스닥100(133690) 수익률을 함께 기록
 *  · 수익률은 공개 일봉 종가 실값만 사용하며, 값이 없으면 null로 남기고 가짜 숫자로 채우지 않는다.
 */
const OPTIMAL_TRACK_REDIS_KEY = 'fairprice:optimal-track-log';
const OPTIMAL_TRACK_FILE = 'optimal-track-log.json';
const OPTIMAL_TRACK_MIN_MATCHES = 4;
const OPTIMAL_TRACK_MILESTONES = [
  { key: 'm1', label: '1개월', days: 20 },
  { key: 'm3', label: '3개월', days: 60 },
];
const OPTIMAL_TRACK_BENCHMARKS = [
  { key: 'kodex200', code: '069500', name: 'KODEX 200' },
  { key: 'nasdaq100', code: '133690', name: '나스닥100' },
];
const OPTIMAL_TRACK_BARS = 900;   // 3개월(60거래일) + 오래된 포착일까지 여유(약 3.6년) — 일봉 10분 캐시 공유
const OPTIMAL_TRACK_AXES = ['value', 'flow', 'wave', 'squeeze', 'trend'];
let optimalTrackMem = null;

function optimalTrackFilePath() {
  if (process.env.OPTIMAL_TRACK_FILE) return process.env.OPTIMAL_TRACK_FILE;
  const dir = process.env.FAIRPRICE_DATA_DIR || path.join(__dirname, 'data');
  return path.join(dir, OPTIMAL_TRACK_FILE);
}
function emptyOptimalTrackLog() {
  return { version: 1, createdAt: null, updatedAt: null, entries: [] };
}
function normalizeOptimalTrackLog(raw) {
  const src = raw && typeof raw === 'object' ? raw : null;
  const entries = src && Array.isArray(src.entries)
    ? src.entries.filter(e => e && /^\d{6}$/.test(String(e.code || '')))
    : [];
  return {
    version: 1,
    createdAt: (src && src.createdAt) || null,
    updatedAt: (src && src.updatedAt) || null,
    entries: entries.map(e => ({
      ...e,
      code: String(e.code),
      milestones: (e.milestones && typeof e.milestones === 'object') ? e.milestones : {},
    })),
  };
}
async function readOptimalTrackLog() {
  if (hasRedis()) {
    try {
      const raw = await redisCmd('GET', OPTIMAL_TRACK_REDIS_KEY);
      if (raw) {
        const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (j && Array.isArray(j.entries)) { optimalTrackMem = normalizeOptimalTrackLog(j); return optimalTrackMem; }
      }
    } catch { /* Redis 장애 시 메모리·파일로 폴백 */ }
  }
  if (optimalTrackMem) return optimalTrackMem;
  const file = readJsonFileSafe(optimalTrackFilePath());
  if (file && Array.isArray(file.entries)) return normalizeOptimalTrackLog(file);
  return emptyOptimalTrackLog();
}
async function writeOptimalTrackLog(log) {
  const norm = normalizeOptimalTrackLog(log);
  const nowIso = new Date().toISOString();
  norm.updatedAt = nowIso;
  if (!norm.createdAt) norm.createdAt = nowIso;
  optimalTrackMem = norm;
  let persisted = 'memory';
  if (hasRedis()) {
    try { await redisSetBody(OPTIMAL_TRACK_REDIS_KEY, JSON.stringify(norm)); persisted = 'redis'; }
    catch { /* 아래 파일 저장 시도 */ }
  }
  if (persisted !== 'redis') {
    try { writeJsonFileSafe(optimalTrackFilePath(), norm); persisted = 'file'; }
    catch { /* 메모리만 유지 */ }
  }
  return { log: norm, persisted };
}

function finitePosNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function finiteNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function round2(v) {
  const n = finiteNum(v);
  return n === null ? null : Math.round(n * 100) / 100;
}
function pctChange(cur, base) {
  const c = finitePosNum(cur), b = finitePosNum(base);
  if (c === null || b === null) return null;
  return round2((c / b - 1) * 100);
}
function avgFinite(list) {
  const arr = (Array.isArray(list) ? list : []).map(finiteNum).filter(v => v !== null);
  if (!arr.length) return null;
  return round2(arr.reduce((a, b) => a + b, 0) / arr.length);
}
function kstDateSafe(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? kstDate(new Date(t)) : kstDate(new Date());
}
function optimalAxisFromResult(r) {
  const out = {};
  const items = (r && r.items) || {};
  for (const k of OPTIMAL_TRACK_AXES) {
    const it = items[k] || {};
    out[k] = { pass: !!it.pass, label: String(it.label || '') };
  }
  return out;
}
function makeOptimalTrackEntry(r, payload) {
  const basisIso = (payload && (payload.sourceStateAt || payload.updatedAt)) || new Date().toISOString();
  const basisDate = kstDateSafe(basisIso);
  return {
    code: String(r.code),
    name: String(r.name || r.code),
    capturedDate: basisDate,                    // 포착일 = 신호 기준일(KST)
    capturedAt: basisIso,
    capturePrice: finitePosNum(r.price),        // 포착가
    captureScore: round2(r.totalScore),
    captureMatchCount: finiteNum(r.matchCount) || 0,
    axis: optimalAxisFromResult(r),             // 5축 충족 배지
    lastCapturedDate: basisDate,                // 최근 포착일 (연속 포착 시 갱신)
    lastCapturedAt: (payload && payload.updatedAt) || basisIso,
    lastScore: round2(r.totalScore),
    lastMatchCount: finiteNum(r.matchCount) || 0,
    signalCount: 1,                             // 포착일 기준 누적 포착 횟수
    milestones: {},
  };
}

/** /api/optimal-signals 결과에서 4/5 이상 종목을 추적 로그에 편입한다(중복 방지·최근 포착일만 갱신). */
async function syncOptimalTrackFromSignals(payload) {
  const results = payload && Array.isArray(payload.results) ? payload.results : [];
  const hits = results.filter(r =>
    r && /^\d{6}$/.test(String(r.code || '')) && (finiteNum(r.matchCount) || 0) >= OPTIMAL_TRACK_MIN_MATCHES
  );
  if (!hits.length) return { added: 0, updated: 0, total: null };
  const log = await readOptimalTrackLog();
  let added = 0, updated = 0;
  for (const r of hits) {
    const code = String(r.code);
    const existing = log.entries.find(e => e.code === code);
    const fresh = makeOptimalTrackEntry(r, payload);
    if (existing) {
      let changed = false;
      if (!existing.lastCapturedDate || fresh.lastCapturedDate > existing.lastCapturedDate) {
        existing.lastCapturedDate = fresh.lastCapturedDate;
        existing.lastCapturedAt = fresh.lastCapturedAt;
        existing.signalCount = (finiteNum(existing.signalCount) || 1) + 1;
        existing.lastScore = fresh.lastScore;
        existing.lastMatchCount = fresh.lastMatchCount;
        changed = true;
      }
      if (changed) updated++;
    } else {
      log.entries.push(fresh);
      added++;
    }
  }
  if (added || updated) await writeOptimalTrackLog(log);
  return { added, updated, total: log.entries.length };
}

/** 오름차순 일봉에서 date 이하 마지막 봉의 인덱스(없으면 -1). */
function findBarIndexOnOrBefore(bars, dateStr) {
  if (!Array.isArray(bars) || !bars.length || !dateStr) return -1;
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (String(bars[mid].date) <= String(dateStr)) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}
function barCloseOnOrBefore(bars, dateStr) {
  const i = findBarIndexOnOrBefore(bars, dateStr);
  return i >= 0 ? finitePosNum(bars[i].close) : null;
}
function latestBar(bars) {
  return Array.isArray(bars) && bars.length ? bars[bars.length - 1] : null;
}

/** 추적 로그 → 현재 수익률·경과 거래일·벤치마크 대비·1M/3M 도달 기록 계산. */
async function computeOptimalTrackView(log, opts) {
  const now = (opts && opts.now) || new Date();
  const nowIso = now.toISOString();
  const entries = (log && Array.isArray(log.entries)) ? log.entries : [];
  let logChanged = false;

  const benchCharts = {};
  const benchResults = await Promise.allSettled(
    OPTIMAL_TRACK_BENCHMARKS.map(b => getTerminalChart(b.code, OPTIMAL_TRACK_BARS))
  );
  OPTIMAL_TRACK_BENCHMARKS.forEach((b, i) => {
    const r = benchResults[i];
    const bars = r.status === 'fulfilled' && r.value && Array.isArray(r.value.bars) ? r.value.bars : null;
    benchCharts[b.key] = bars && bars.length ? bars : null;
  });

  const stockCharts = await mapLimit(entries, OPTIMAL_CONCURRENCY, async (entry) => {
    try {
      const ch = await getTerminalChart(entry.code, OPTIMAL_TRACK_BARS);
      return ch && Array.isArray(ch.bars) ? ch.bars : null;
    } catch (e) { return null; }
  });

  const views = entries.map((entry, idx) => {
    const stockBars = stockCharts[idx] || [];
    const calBars = benchCharts.kodex200 || benchCharts.nasdaq100 || (stockBars.length ? stockBars : null);
    const capturedDate = String(entry.capturedDate || '');
    const stockLatest = latestBar(stockBars);
    const currentPrice = stockLatest ? finitePosNum(stockLatest.close) : null;
    const capturePrice = finitePosNum(entry.capturePrice) || barCloseOnOrBefore(stockBars, capturedDate);
    const elapsedDays = calBars ? calBars.filter(b => String(b.date) > capturedDate).length : null;
    const returnPct = pctChange(currentPrice, capturePrice);

    const benchPeriod = {};
    for (const b of OPTIMAL_TRACK_BENCHMARKS) {
      const bb = benchCharts[b.key];
      const last = latestBar(bb);
      const capClose = bb ? barCloseOnOrBefore(bb, capturedDate) : null;
      benchPeriod[b.key] = {
        captureClose: capClose,
        currentClose: last ? finitePosNum(last.close) : null,
        currentDate: last ? last.date : null,
        returnPct: pctChange(last ? last.close : null, capClose),
      };
    }
    const kodexRet = benchPeriod.kodex200.returnPct;
    const nasdaqRet = benchPeriod.nasdaq100.returnPct;

    if (!entry.milestones || typeof entry.milestones !== 'object') entry.milestones = {};
    const milestones = {};
    for (const m of OPTIMAL_TRACK_MILESTONES) {
      const prev = (entry.milestones[m.key] && typeof entry.milestones[m.key] === 'object') ? entry.milestones[m.key] : null;
      let ms = prev;
      if (!ms || ms.returnPct == null) {
        if (calBars && capturedDate) {
          const capIdx = findBarIndexOnOrBefore(calBars, capturedDate);
          const targetIdx = capIdx >= 0 ? capIdx + m.days : -1;
          if (targetIdx >= 0 && targetIdx < calBars.length) {
            const targetDate = calBars[targetIdx].date;
            const targetPrice = barCloseOnOrBefore(stockBars, targetDate);
            const msRet = pctChange(targetPrice, capturePrice);
            if (msRet !== null) {
              const benchMs = {};
              for (const b of OPTIMAL_TRACK_BENCHMARKS) {
                const bb = benchCharts[b.key];
                const capClose = bb ? barCloseOnOrBefore(bb, capturedDate) : null;
                const tgtClose = bb ? barCloseOnOrBefore(bb, targetDate) : null;
                benchMs[b.key] = pctChange(tgtClose, capClose);
              }
              const kMs = benchMs.kodex200;
              const nMs = benchMs.nasdaq100;
              ms = {
                key: m.key, label: m.label, days: m.days,
                reachedDate: targetDate,
                price: targetPrice,
                returnPct: msRet,
                kodex200ReturnPct: kMs,
                nasdaq100ReturnPct: nMs,
                excessKodex200Pct: (kMs !== null) ? round2(msRet - kMs) : null,
                excessNasdaq100Pct: (nMs !== null) ? round2(msRet - nMs) : null,
                recordedAt: (prev && prev.recordedAt) || nowIso,
              };
              entry.milestones[m.key] = ms;
              logChanged = true;
            }
          }
        }
      }
      milestones[m.key] = ms || null;
    }

    const view = {
      code: entry.code,
      name: entry.name || entry.code,
      capturedDate,
      capturedAt: entry.capturedAt || null,
      capturePrice,
      currentPrice,
      currentDate: stockLatest ? stockLatest.date : null,
      elapsedDays,
      returnPct,
      kodex200ReturnPct: kodexRet,
      nasdaq100ReturnPct: nasdaqRet,
      excessKodex200Pct: (returnPct !== null && kodexRet !== null) ? round2(returnPct - kodexRet) : null,
      excessNasdaq100Pct: (returnPct !== null && nasdaqRet !== null) ? round2(returnPct - nasdaqRet) : null,
      matchCount: finiteNum(entry.captureMatchCount) || 0,
      totalScore: finiteNum(entry.captureScore),
      lastCapturedDate: entry.lastCapturedDate || capturedDate,
      lastCapturedAt: entry.lastCapturedAt || null,
      lastScore: finiteNum(entry.lastScore),
      lastMatchCount: finiteNum(entry.lastMatchCount),
      signalCount: finiteNum(entry.signalCount) || 1,
      axis: entry.axis || {},
      milestones,
      status: 'tracking',
      note: !stockBars.length ? '일봉 데이터 없음' : null,
    };
    attachAvgTradingValue(view, stockBars);   // 최근 완료 20거래일 평균 거래대금(종가×거래량 근사)
    return view;
  });

  const graded = views.filter(v => v.returnPct !== null);
  const summary = {
    count: views.length,
    openCount: views.length,
    graded: graded.length,
    avgReturnPct: avgFinite(graded.map(v => v.returnPct)),
    winRatePct: graded.length ? round2(graded.filter(v => v.returnPct > 0).length / graded.length * 100) : null,
    wins: graded.filter(v => v.returnPct > 0).length,
    losses: graded.filter(v => v.returnPct < 0).length,
    flat: graded.filter(v => v.returnPct === 0).length,
    avgKodex200ReturnPct: avgFinite(graded.map(v => v.kodex200ReturnPct)),
    avgNasdaq100ReturnPct: avgFinite(graded.map(v => v.nasdaq100ReturnPct)),
    avgExcessKodex200Pct: avgFinite(graded.map(v => v.excessKodex200Pct)),
    avgExcessNasdaq100Pct: avgFinite(graded.map(v => v.excessNasdaq100Pct)),
    m1Reached: views.filter(v => v.milestones && v.milestones.m1).length,
    m3Reached: views.filter(v => v.milestones && v.milestones.m3).length,
    avgElapsedDays: avgFinite(views.map(v => v.elapsedDays)),
  };

  const earliest = views.map(v => v.capturedDate).filter(Boolean).sort()[0] || null;
  const benchmarks = OPTIMAL_TRACK_BENCHMARKS.map(b => {
    const bb = benchCharts[b.key];
    const last = latestBar(bb);
    const capClose = bb && earliest ? barCloseOnOrBefore(bb, earliest) : null;
    const curClose = last ? finitePosNum(last.close) : null;
    return {
      key: b.key, code: b.code, name: b.name,
      currentClose: curClose, currentDate: last ? last.date : null,
      fromDate: earliest, captureClose: capClose,
      returnPct: pctChange(curClose, capClose),
    };
  });

  views.sort((a, b) => {
    if (a.returnPct === null && b.returnPct === null) {
      return String(b.capturedDate).localeCompare(String(a.capturedDate)) || a.code.localeCompare(b.code);
    }
    if (a.returnPct === null) return 1;
    if (b.returnPct === null) return -1;
    return (b.returnPct - a.returnPct) || String(b.capturedDate).localeCompare(String(a.capturedDate)) || a.code.localeCompare(b.code);
  });

  const payload = {
    ok: true,
    updatedAt: nowIso,
    minMatches: OPTIMAL_TRACK_MIN_MATCHES,
    milestones: OPTIMAL_TRACK_MILESTONES.map(m => ({ key: m.key, label: m.label, days: m.days })),
    disclaimer: CompositeSignal.DISCLAIMER,
    summary,
    benchmarks,
    entries: views,
  };
  return { payload, log, logChanged };
}

/** /api/optimal-track 첫 호출 시 추적 로그가 비어 있으면 현재 스캔 결과로 초기 시드한다. */
async function getOrBuildOptimalSignalsPayload() {
  if (optimalCache && Date.now() - optimalCache.at < OPTIMAL_CACHE_MS) return optimalCache.payload;
  if (optimalInFlight) return await optimalInFlight;
  optimalInFlight = buildOptimalSignals().finally(() => { optimalInFlight = null; });
  return await optimalInFlight;
}

app.get('/api/optimal-track', async (req, res) => {
  try {
    let log = await readOptimalTrackLog();
    if (!log.entries.length) {
      try {
        const payload = await getOrBuildOptimalSignalsPayload();
        if (payload) await syncOptimalTrackFromSignals(payload);
        log = await readOptimalTrackLog();
      } catch (e) { /* 초기 시드 실패해도 빈 추적 목록은 정상 응답 */ }
    }
    const view = await computeOptimalTrackView(log);
    if (view.logChanged) {
      try { await writeOptimalTrackLog(view.log); } catch (e) { /* 메모리 계산값은 그대로 응답 */ }
    }
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.json(view.payload);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/* ───────────────────────── 젤리 100만 원 전략 (/api/jelly-plan) ─────────────────────────
 *
 * GET /api/jelly-plan?period=recent1y|prev1y|2y — 공개 읽기 전용 · 20분 메모리 캐시 · 일봉 조회 동시성 4.
 *  · 관심종목(watchlist.json) + 시총 상위 대표 종목(20만 원 이하 위주 15개 + 고가주 6개) + KODEX 200(069500)
 *    의 일봉(720거래일 = 직전 1년 250 + 최근 1년 250 + SMA120 워밍업 220)을 한 번 받아
 *    최근 1년(period=recent1y, 기본) · 직전 1년(period=prev1y) · 전체 2년(period=2y) 세 구간을 같은 원본에서 잘라
 *    젤리 전략 백테스트(자산 곡선·총수익률·MDD·승률·손익비·매매 일지)와
 *    다음 거래일 장전 가상 주문 후보·제외 고가주 목록을 돌려준다(직전 1년은 과거 구간이라 다음날 주문표 없음).
 *  · 실제 주문 API는 절대 호출하지 않는다. 모든 숫자는 공개 일봉 실데이터 계산값이다.
 */
const JELLY_CACHE_MS = 20 * 60 * 1000;
const JELLY_REFRESH_COOLDOWN_MS = 3 * 60 * 1000;
const JELLY_CONCURRENCY = 4;
const JELLY_FETCH_BARS = 720;          // 직전 1년 250 + 최근 1년 250 + SMA120 워밍업 220거래일 여유 (3개 기간이 같은 원본에서 잘라 계산)
const JELLY_BACKTEST_DAYS = 250;       // 최근 약 1년
const JELLY_BENCHMARK = { code: '069500', name: 'KODEX 200' };
// 관심종목이 여러 섹터로 늘어나도 일봉 조회 대상을 불리지 않도록, 관심종목 추가분은 섹터별로 번갈아 최대 12개까지만 넣는다.
const JELLY_WATCHLIST_MAX = 12;
// 전체 10년 — 무거워서 20분 캐시(jellyCache)와 분리된 전용 캐시(jelly10yCache, 6시간)를 쓴다.
const JELLY_10Y_CACHE_MS = 6 * 60 * 60 * 1000;
const JELLY_10Y_REFRESH_COOLDOWN_MS = 10 * 60 * 1000;
const JELLY_FETCH_BARS_10Y = 2700;     // 최근 10년 약 2,500거래일 + SMA120 워밍업 여유 (네이버 일봉 약 2,700봉)
const JELLY_10Y_DAYS = 2500;           // 전체 10년 백테스트 거래일 (최신 2,500거래일 = 약 2016-10 ~ 2026-12)
const JELLY_CURVE_SAMPLE_STEP = 10;    // 10년 곡선 응답은 격주(10거래일 간격 · 251점) 샘플 — MDD·최종 평가액·연도별 수익률은 일봉 전체 기준
// v3 8전략 비교 — 전체 10년 전용 추가 ETF 3종(한국 KODEX 200은 벤치마크로 이미 조회). 실조회 2,710봉(2015-12-01~) 확인.
const JELLY_10Y_ETFS = [
  { code: '133690', name: 'TIGER 미국나스닥100', role: 'us', etf: true },
  { code: '132030', name: 'KODEX 골드선물(H)', role: 'gold', etf: true },
  { code: '153130', name: 'KODEX 단기채권', role: 'bond', etf: true },
];
const JELLY_10Y_STRATEGY_KEYS = ['dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx'];
const JELLY_10Y_LISTING_NOTE = '현재 대표 유니버스(관심종목 포함) 기준으로 과거 10년을 되돌려 본 결과입니다. 과거 상장 전 종목은 데이터가 없어 상장 후 SMA120 워밍업이 끝난 뒤부터 진입 대상에 포함되며(생존편향·상장 시점 차이 있음), 하락장·횡보장의 손실도 파라미터 보정 없이 그대로 표시합니다.';
// 기간 토글 — 최근 1년 / 직전 1년 / 전체 2년. 한 번 받은 720봉 원본 캐시에서 잘라 쓰므로 업스트림을 추가 호출하지 않는다.
// 10y는 별도 2,700봉 조회 + 전용 6시간 캐시(jelly10yCache)로 따로 계산한다.
const JELLY_PERIOD_DEFS = {
  recent1y: { key: 'recent1y', label: '최근 1년', days: 250, offset: 0, latest: true },
  prev1y: { key: 'prev1y', label: '직전 1년', days: 250, offset: 250, latest: false },
  '2y': { key: '2y', label: '전체 2년', days: 500, offset: 0, latest: true },
  '10y': { key: '10y', label: '전체 10년', days: JELLY_10Y_DAYS, offset: 0, latest: false, long: true },
};
const JELLY_PERIOD_KEYS = ['recent1y', 'prev1y', '2y'];
const JELLY_ALL_PERIOD_KEYS = ['recent1y', 'prev1y', '2y', '10y'];
const JELLY_DEFAULT_PERIOD = 'recent1y';
// 20만 원 이하 대표 종목 15개 + 20만 원 초과 고가주 6개(필터 제외 사유 표시용).
// 관심종목(watchlist.json)에 다른 종목이 있으면 뒤에 자동으로 합친다.
const JELLY_UNIVERSE = [
  { code: '005930', name: '삼성전자' },
  { code: '015760', name: '한국전력' },
  { code: '017670', name: 'SK텔레콤' },
  { code: '034020', name: '두산에너빌리티' },
  { code: '042660', name: '한화오션' },
  { code: '055550', name: '신한지주' },
  { code: '064350', name: '현대로템' },
  { code: '086790', name: '하나금융지주' },
  { code: '105560', name: 'KB금융' },
  { code: '000990', name: 'DB하이텍' },
  { code: '000950', name: '전방' },
  { code: '033780', name: 'KT&G' },
  { code: '042700', name: '한미반도체' },
  { code: '010120', name: 'LS ELECTRIC' },
  { code: '052690', name: '한전기술' },
  { code: '000660', name: 'SK하이닉스' },
  { code: '329180', name: 'HD현대중공업' },
  { code: '012450', name: '한화에어로스페이스' },
  { code: '079550', name: 'LIG디펜스앤에어로스페이스' },
  { code: '267260', name: 'HD현대일렉트릭' },
  { code: '000810', name: '삼성화재' },
];
let jellyCache = null;
let jellyBuiltAt = 0;
let jellyInFlight = null;
let jelly10yCache = null;      // { at, payload } — 전체 10년 전용 6시간 캐시
let jelly10yBuiltAt = 0;
let jelly10yInFlight = null;

/** 젤리 전략에 넣을 종목 목록 — 대표 종목 먼저, 이어서 관심종목 중 겹치지 않는 종목. */
function pickJellyUniverse(watchSource) {
  const out = [];
  const seen = new Set();
  const add = (rawCode, rawName) => {
    const code = normalizeOptimalCode(rawCode);
    if (!/^\d{6}$/.test(code) || seen.has(code)) return;
    if (code === JELLY_BENCHMARK.code) return;
    seen.add(code);
    out.push({ code, name: rawName ? String(rawName) : code });
  };
  for (const it of JELLY_UNIVERSE) add(it.code, it.name);
  let extra = 0;
  for (const s of watchlistPickOrder(watchSource)) {
    if (extra >= JELLY_WATCHLIST_MAX) break;
    const before = out.length;
    add(s && s.code, s && s.name);
    if (out.length > before) extra++;
  }
  return out;
}

/** 젤리 전략 요약·곡선·일지·포지션·다음날 계획을 프런트 공통 형식으로 정리한다(하위 호환용 기존 필드는 그대로 유지). */
function jellyStrategyPayload(key, label, bt, plan) {
  if (!bt || bt.ok !== true) return null;
  const feesTax = Math.round(((bt.totalFees || 0) + (bt.totalTax || 0)) * 100) / 100;
  const ruleText = (JellyStrategy.RULE_TEXT && JellyStrategy.RULE_TEXT[key]) ? JellyStrategy.RULE_TEXT[key].slice() : [];
  // 연평균 복리 수익률(CAGR) — 거래일 252일/년 기준으로 환산: (최종/초기)^(252/거래일) − 1
  const days = Number(bt.tradingDays) || 0;
  const cagrPct = (days > 0 && bt.initialCapital > 0 && bt.finalEquity > 0)
    ? Math.round((Math.pow(bt.finalEquity / bt.initialCapital, 252 / days) - 1) * 10000) / 100
    : null;
  return {
    key, label,
    summary: {
      key, label,
      initialCapital: bt.initialCapital,
      startDate: bt.startDate, endDate: bt.endDate, tradingDays: bt.tradingDays,
      finalEquity: bt.finalEquity,
      totalReturn: bt.totalReturn, totalReturnPct: bt.totalReturnPct,
      cagrPct,
      mddPct: bt.mddPct,
      trades: bt.trades, wins: bt.wins, losses: bt.losses, flat: bt.flat,
      winRatePct: bt.winRatePct, profitFactor: bt.profitFactor, profitFactorInfinite: !!bt.profitFactorInfinite,
      avgWinPct: bt.avgWinPct, avgLossPct: bt.avgLossPct,
      bestTradePct: bt.bestTradePct, worstTradePct: bt.worstTradePct,
      totalFees: bt.totalFees, totalTax: bt.totalTax, feesTax,
      exitEvents: bt.exitEvents,
      benchmarkDiffPct: bt.benchmarkDiffPct,
      ...(bt.rebalances != null ? { rebalances: bt.rebalances, rebalanceCostTotal: bt.rebalanceCostTotal } : {}),
    },
    curve: (bt.equityCurve || []).map(p => ({ date: p.date, equity: p.equity, drawdownPct: p.drawdownPct })),
    trades: Array.isArray(bt.tradeLog) ? bt.tradeLog : [],
    positions: (plan && plan.portfolio && plan.portfolio.positions) || [],
    nextDay: plan || null,
    ruleText,
  };
}

function jellyStrategyError(key, label, err) {
  return {
    key, label,
    error: (err && err.message) || String(err || '계산하지 못했습니다'),
    summary: null, curve: [], trades: [], positions: [], nextDay: null,
    ruleText: (JellyStrategy.RULE_TEXT && JellyStrategy.RULE_TEXT[key]) ? JellyStrategy.RULE_TEXT[key].slice() : [],
  };
}

/** 한 기간(최근 1년 / 직전 1년 / 전체 2년)의 4전략 결과를 같은 원본 일봉에서 잘라 계산한다. */
function buildJellyPeriodPayload(seriesByCode, periodKey, ctx) {
  const def = JELLY_PERIOD_DEFS[periodKey];
  const opts = { benchmarkCode: JELLY_BENCHMARK.code, backtestDays: def.days, periodOffset: def.offset };
  // 전체 10년에서 v3 신규 전략용으로 추가 조회한 ETF 3종(미국·금·단기채)은
  // 기존 v1·trendSwing의 종목 유니버스에 넣지 않는다 — 기존 4개 수치를 1원도 바꾸지 않기 위해 원본 23종목만 따로 돌린다.
  // (indexSwitch·coreSatellite의 위성/핵심 구성도 기존 23종목 결과와 정확히 같아야 하므로 legacySeries를 쓴다.)
  let legacySeries = seriesByCode;
  if (def.long) {
    const extraEtfCodes = new Set(JELLY_10Y_ETFS.map(x => x.code));
    legacySeries = {};
    for (const code of Object.keys(seriesByCode)) {
      if (!extraEtfCodes.has(code)) legacySeries[code] = seriesByCode[code];
    }
  }
  const backtest = JellyStrategy.backtestJellyPortfolio(legacySeries, opts);
  if (!backtest || backtest.ok !== true) {
    throw new Error(def.label + ' 젤리 백테스트를 계산하지 못했습니다: ' + ((backtest && backtest.error) || '일봉 데이터 없음'));
  }
  // 다음 거래일 가상 주문 계획은 최신 봉이 포함된 최근 1년·전체 2년에만 만든다.
  // 직전 1년은 이미 지난 과거 검증 구간이므로 다음날 주문표 대신 안내 문구를 남긴다.
  const plan = def.latest ? JellyStrategy.buildNextDayPlan(legacySeries, backtest, opts) : null;

  // v2 ① 저회전 추세추종 · v2 ② 지수(KODEX 200)+현금 스위칭 — 같은 1,000,000원·같은 구간·실데이터
  let trendBacktest = null, trendPlan = null, indexBacktest = null, indexPlan = null;
  try {
    trendBacktest = JellyStrategy.backtestTrendSwing(legacySeries, opts);
    if (trendBacktest && trendBacktest.ok && def.latest) trendPlan = JellyStrategy.buildNextDayTrendSwingPlan(legacySeries, trendBacktest, opts);
  } catch (e) { trendBacktest = { ok: false, error: e && e.message ? e.message : String(e) }; }
  try {
    indexBacktest = JellyStrategy.backtestIndexSwitch(legacySeries, opts);
    if (indexBacktest && indexBacktest.ok && def.latest) indexPlan = JellyStrategy.buildNextDayIndexSwitchPlan(legacySeries, indexBacktest, opts);
  } catch (e) { indexBacktest = { ok: false, error: e && e.message ? e.message : String(e) }; }

  // v3 신규 4전략(듀얼 모멘텀·핵심+위성 70:30·볼린저/RSI/ADX 역추세·터틀/ADX 추세추종) — 전체 10년에서만 계산한다.
  // 기존 최근 1년·직전 1년·전체 2년 응답의 수치·업스트림 조회·캐시는 건드리지 않는다(10y 전용).
  let dualBacktest = null, coreBacktest = null, meanBacktest = null, turtleBacktest = null;
  if (def.long) {
    try { dualBacktest = JellyStrategy.backtestDualMomentum(seriesByCode, opts); } catch (e) { dualBacktest = { ok: false, error: e && e.message ? e.message : String(e) }; }
    try { coreBacktest = JellyStrategy.backtestCoreSatellite(legacySeries, opts); } catch (e) { coreBacktest = { ok: false, error: e && e.message ? e.message : String(e) }; }
    try { meanBacktest = JellyStrategy.backtestMeanReversion(seriesByCode, opts); } catch (e) { meanBacktest = { ok: false, error: e && e.message ? e.message : String(e) }; }
    try { turtleBacktest = JellyStrategy.backtestTurtleAdx(seriesByCode, opts); } catch (e) { turtleBacktest = { ok: false, error: e && e.message ? e.message : String(e) }; }
  }
  const strategies = {
    v1: jellyStrategyPayload('v1', 'v1 스윙', backtest, plan),
    trendSwing: jellyStrategyPayload('trendSwing', 'v2 ① 저회전 추세추종', trendBacktest, trendPlan) || jellyStrategyError('trendSwing', 'v2 ① 저회전 추세추종', trendBacktest && trendBacktest.error),
    indexSwitch: jellyStrategyPayload('indexSwitch', 'v2 ② 지수+현금 스위칭', indexBacktest, indexPlan) || jellyStrategyError('indexSwitch', 'v2 ② 지수+현금 스위칭', indexBacktest && indexBacktest.error),
  };
  if (def.long) {
    strategies.dualMomentum = jellyStrategyPayload('dualMomentum', '글로벌 듀얼 모멘텀', dualBacktest, null) || jellyStrategyError('dualMomentum', '글로벌 듀얼 모멘텀', dualBacktest && dualBacktest.error);
    strategies.coreSatellite = jellyStrategyPayload('coreSatellite', '핵심+위성 70:30', coreBacktest, null) || jellyStrategyError('coreSatellite', '핵심+위성 70:30', coreBacktest && coreBacktest.error);
    strategies.meanReversion = jellyStrategyPayload('meanReversion', '볼린저·RSI 역추세', meanBacktest, null) || jellyStrategyError('meanReversion', '볼린저·RSI 역추세', meanBacktest && meanBacktest.error);
    strategies.turtleAdx = jellyStrategyPayload('turtleAdx', '터틀+ADX 추세추종', turtleBacktest, null) || jellyStrategyError('turtleAdx', '터틀+ADX 추세추종', turtleBacktest && turtleBacktest.error);
  }
  const startYear = String(backtest.startDate || '').slice(0, 4);
  const endYear = String(backtest.endDate || '').slice(0, 4);
  const nextDayNote = def.long
    ? '전체 10년 검증 구간 — 다음 거래일 주문표는 최근 1년 탭에서 확인'
    : (def.latest ? null : ('과거 검증 구간(' + startYear + '~' + endYear + ') — 다음 거래일 주문표는 최근 1년 기준'));

  // 전체 10년 — 연도별 수익률은 다운샘플링 전 일봉 전체 곡선에서 계산한다.
  let yearly = null;
  if (def.long) {
    const v1CurveFull = (backtest && Array.isArray(backtest.equityCurve)) ? backtest.equityCurve : [];
    const datesFull = v1CurveFull.map(p => p.date);
    yearly = JellyStrategy.computeYearlyReturns(datesFull, {
      v1: v1CurveFull,
      trendSwing: (trendBacktest && trendBacktest.ok && Array.isArray(trendBacktest.equityCurve)) ? trendBacktest.equityCurve : [],
      indexSwitch: (indexBacktest && indexBacktest.ok && Array.isArray(indexBacktest.equityCurve)) ? indexBacktest.equityCurve : [],
      dualMomentum: (dualBacktest && dualBacktest.ok && Array.isArray(dualBacktest.equityCurve)) ? dualBacktest.equityCurve : [],
      coreSatellite: (coreBacktest && coreBacktest.ok && Array.isArray(coreBacktest.equityCurve)) ? coreBacktest.equityCurve : [],
      meanReversion: (meanBacktest && meanBacktest.ok && Array.isArray(meanBacktest.equityCurve)) ? meanBacktest.equityCurve : [],
      turtleAdx: (turtleBacktest && turtleBacktest.ok && Array.isArray(turtleBacktest.equityCurve)) ? turtleBacktest.equityCurve : [],
      benchmark: (backtest && backtest.benchmark && Array.isArray(backtest.benchmark.curve)) ? backtest.benchmark.curve : [],
    }, backtest.initialCapital);
  }

  const payload = {
    ok: true,
    period: periodKey,
    periodLabel: def.label,
    periodRange: { startDate: backtest.startDate, endDate: backtest.endDate, tradingDays: backtest.tradingDays },
    updatedAt: ctx.updatedAt,
    asOf: backtest.endDate,
    cached: false,
    nextDayAvailable: !!def.latest,
    nextDayNote,
    disclaimer: JellyStrategy.DISCLAIMER,
    ...(def.long ? { yearly, listingNote: JELLY_10Y_LISTING_NOTE } : {}),
    strategy: {
      name: '젤리 100만 원 전략',
      initialCapital: JellyStrategy.INITIAL_CAPITAL,
      fees: JellyStrategy.FEES,
      roundTripCostPct: JellyStrategy.roundTripCostPct(),
      rules: JellyStrategy.RULES,
      v2Fees: JellyStrategy.V2_FEES,
      v2Rules: JellyStrategy.V2_RULES,
    },
    backtest,
    plan,
    strategies,
    meta: {
      period: periodKey,
      periodLabel: def.label,
      periodOffset: def.offset,
      periodDays: def.days,
      universe: ctx.fetchList.length,
      fetched: Object.keys(seriesByCode).length,
      failed: ctx.failed,
      benchmark: { code: JELLY_BENCHMARK.code, name: JELLY_BENCHMARK.name, ok: ctx.benchmarkOk },
      concurrency: JELLY_CONCURRENCY,
      fetchBars: def.long ? JELLY_FETCH_BARS_10Y : JELLY_FETCH_BARS,
      backtestDays: def.days,
      warmupBars: backtest.warmupBars != null ? backtest.warmupBars : null,
      sources: ctx.sources,
      ...(def.long ? {
        requestedBars: ctx.requestedBars || JELLY_FETCH_BARS_10Y,
        barsFetched: ctx.barsSummary || null,
        firstBarDate: ctx.firstBarDate || null,
        lastBarDate: ctx.lastBarDate || null,
        benchmarkBars: ctx.benchmarkBars || null,
        barsByCode: ctx.barsByCode || null,
        strategyEtfs: ctx.strategyEtfs || null,
        cacheTtlMs: JELLY_10Y_CACHE_MS,
        listingNote: JELLY_10Y_LISTING_NOTE,
      } : {}),
    },
  };

  // 전체 10년 — 응답 곡선은 격주(10거래일 · 251점)로 다운샘플링하고, 매매 일지는 최근 30건만 남긴다(응답 300KB 이하 목표).
  // summary·MDD·최종 평가액·연도별 수익률은 위에서 일봉 전체로 이미 계산됐다(1원도 바뀌지 않음).
  if (def.long) {
    const fullLen = (payload.backtest.equityCurve || []).length;
    const idxs = jellyCurveSampleIndices(fullLen, JELLY_CURVE_SAMPLE_STEP);
    const fullV1 = payload.backtest.equityCurve || [];
    payload.backtest.equityCurve = idxs.map(i => fullV1[i]);
    for (const k of ['v1', 'trendSwing', 'indexSwitch', ...JELLY_10Y_STRATEGY_KEYS]) {
      const sc = payload.strategies[k];
      if (sc && Array.isArray(sc.curve) && sc.curve.length === fullLen) sc.curve = idxs.map(i => sc.curve[i]);
    }
    const bm = payload.backtest.benchmark;
    if (bm && Array.isArray(bm.curve) && bm.curve.length === fullLen) bm.curve = idxs.map(i => bm.curve[i]);
    const closedAll = Array.isArray(payload.backtest.closedTrades) ? payload.backtest.closedTrades : [];
    payload.backtest.closedTradesTotal = closedAll.length;
    payload.backtest.closedTrades = closedAll.slice(0, 30);
    if (Array.isArray(payload.backtest.tradeLog) && payload.backtest.tradeLog.length > 30) payload.backtest.tradeLog = payload.backtest.tradeLog.slice(0, 30);
    payload.meta.curveSampling = {
      step: JELLY_CURVE_SAMPLE_STEP, method: 'biweekly(10거래일 간격) + 마지막 날',
      points: idxs.length, fullPoints: fullLen,
      note: '응답 곡선만 격주(10거래일) 샘플로 다운샘플링 — 최종 평가액·MDD·연도별 수익률은 일봉 전체 기준',
    };
    payload.meta.lite = {
      curveStep: JELLY_CURVE_SAMPLE_STEP, curvePoints: idxs.length, fullPoints: fullLen,
      closedTradesIncluded: payload.backtest.closedTrades.length, closedTradesTotal: payload.backtest.closedTradesTotal,
      tradeLogIncluded: Array.isArray(payload.backtest.tradeLog) ? payload.backtest.tradeLog.length : 0,
      note: '10년 응답 경량화 — 곡선 격주 샘플 · 매매 일지는 최근 30건만 포함(전체 수치·MDD·연도별 수익률은 일봉 2,500거래일 전체 기준 그대로)',
    };
  }
  return payload;
}

/** 10년 곡선 다운샘플 인덱스 — step 간격 + 마지막 봉 포함 */
function jellyCurveSampleIndices(n, step) {
  const total = Math.max(0, Math.floor(Number(n) || 0));
  const s = Math.max(1, Math.floor(Number(step) || JELLY_CURVE_SAMPLE_STEP));
  if (!total) return [];
  const idx = [];
  for (let i = 0; i < total; i += s) idx.push(i);
  if (idx[idx.length - 1] !== total - 1) idx.push(total - 1);
  return idx;
}

function jellyPeriodErrorPayload(periodKey, err) {
  const def = JELLY_PERIOD_DEFS[periodKey];
  return {
    ok: false,
    period: periodKey,
    periodLabel: def.label,
    error: (err && err.message) || String(err || '계산하지 못했습니다'),
    updatedAt: new Date().toISOString(),
    asOf: null,
    cached: false,
    nextDayAvailable: !!def.latest,
    nextDayNote: def.latest ? null : '과거 검증 구간 — 다음 거래일 주문표는 최근 1년 기준',
    periodRange: { startDate: null, endDate: null, tradingDays: 0 },
  };
}

/** 전체 10년 일봉 — getTerminalChart 상한(1500봉)과 분리해 최대 3000봉까지 받는다(자체 차트 캐시 없이 jelly10yCache 6시간 캐시에 담김). */
async function getJellyLongChart(code, barsWanted) {
  const days = Math.max(1500, Math.min(3000, Math.floor(Number(barsWanted) || JELLY_FETCH_BARS_10Y)));
  const calendarDays = Math.ceil(days * 1.55) + 20;
  let bars, source = 'chart-api';
  try {
    bars = await fetchOhlcvChartApi(code, calendarDays);
  } catch (e1) {
    source = 'fchart';
    bars = await fetchOhlcvFchart(code, Math.min(3000, Math.ceil(calendarDays * 0.72) + 30));
  }
  const list = Array.isArray(bars) ? bars : [];
  if (list.length < 30) throw new Error('10년 일봉을 읽지 못함 (' + list.length + '개)');
  return { code, days, source, bars: list.slice(-days), fetchedAt: new Date().toISOString() };
}

/** 전체 10년 젤리 계획 — 2,700봉 별도 조회 · jellyCache(20분)와 분리된 jelly10yCache(6시간)에 저장. */
async function buildJelly10yPlan() {
  let watchSource = { categories: [] };
  try { watchSource = await getWatchlistSource(); } catch { /* 파일 없음 → 대표 종목만 */ }
  const universe = pickJellyUniverse(watchSource);
  const baseFetchList = universe.concat([{ code: JELLY_BENCHMARK.code, name: JELLY_BENCHMARK.name, benchmark: true }]);
  // v3 8전략 비교용 ETF 3종(미국 주식·금·단기채)을 전체 10년 조회에만 추가한다(이미 069500은 벤치마크로 포함).
  const seen10y = new Set(baseFetchList.map(x => x.code));
  const etfExtra = JELLY_10Y_ETFS.filter(x => !seen10y.has(x.code));
  const fetchList = baseFetchList.concat(etfExtra);

  const fetched = await mapLimit(fetchList, JELLY_CONCURRENCY, async (item) => {
    try {
      const chart = await getJellyLongChart(item.code, JELLY_FETCH_BARS_10Y);
      const bars = chart && Array.isArray(chart.bars) ? chart.bars : [];
      if (bars.length < 30) return { ok: false, item, error: '일봉 부족 (' + bars.length + '개)' };
      return { ok: true, item, bars, source: chart.source || null };
    } catch (e) {
      return { ok: false, item, error: e && e.message ? e.message : String(e) };
    }
  });

  const seriesByCode = {};
  const sources = {};
  const failed = [];
  const barsByCode = {};
  let benchmarkOk = false;
  for (const r of fetched) {
    if (!r) continue;
    if (!r.ok) { failed.push({ code: r.item.code, name: r.item.name, error: r.error }); continue; }
    seriesByCode[r.item.code] = { code: r.item.code, name: r.item.name, bars: r.bars };
    sources[r.item.code] = r.source;
    barsByCode[r.item.code] = {
      name: r.item.name, bars: r.bars.length,
      startDate: r.bars[0].date, endDate: r.bars[r.bars.length - 1].date, source: r.source,
    };
    if (r.item.benchmark) benchmarkOk = true;
  }
  if (!Object.keys(seriesByCode).length) throw new Error('전체 10년 일봉을 조회한 종목이 없습니다');

  const counts = Object.values(barsByCode).map(x => x.bars).sort((a, b) => a - b);
  const firsts = Object.values(barsByCode).map(x => x.startDate).sort();
  const lasts = Object.values(barsByCode).map(x => x.endDate).sort();
  const bench = barsByCode[JELLY_BENCHMARK.code] || null;
  const ctx = {
    updatedAt: new Date().toISOString(), fetchList, failed, sources, benchmarkOk,
    requestedBars: JELLY_FETCH_BARS_10Y,
    barsSummary: counts.length ? {
      requested: JELLY_FETCH_BARS_10Y, min: counts[0], max: counts[counts.length - 1],
      median: counts[Math.floor(counts.length / 2)],
      total: counts.reduce((s, v) => s + v, 0), stocks: counts.length,
    } : null,
    firstBarDate: firsts[0] || null,
    lastBarDate: lasts[lasts.length - 1] || null,
    benchmarkBars: bench ? { count: bench.bars, startDate: bench.startDate, endDate: bench.endDate } : null,
    barsByCode,
    strategyEtfs: JELLY_10Y_ETFS.concat([{ code: JELLY_BENCHMARK.code, name: JELLY_BENCHMARK.name, role: 'korea' }]).map(x => ({
      role: x.role, code: x.code, name: x.name,
      bars: barsByCode[x.code] ? barsByCode[x.code].bars : 0,
      startDate: barsByCode[x.code] ? barsByCode[x.code].startDate : null,
      endDate: barsByCode[x.code] ? barsByCode[x.code].endDate : null,
      source: barsByCode[x.code] ? barsByCode[x.code].source : null,
    })),
  };
  const payload = buildJellyPeriodPayload(seriesByCode, '10y', ctx);

  // 10y 응답의 availablePeriods — 최근 1년/직전 1년/전체 2년은 기존 720봉 캐시에서, 전체 10년은 이 응답의 기간 정보
  const availablePeriods = JELLY_PERIOD_KEYS.map(k => {
    const sp = jellyCache && jellyCache.payloads && jellyCache.payloads[k];
    const r = (sp && sp.periodRange) || {};
    return {
      key: k, label: JELLY_PERIOD_DEFS[k].label, ok: !!(sp && sp.ok === true),
      startDate: r.startDate || null, endDate: r.endDate || null, tradingDays: r.tradingDays || 0,
    };
  });
  availablePeriods.push({
    key: '10y', label: JELLY_PERIOD_DEFS['10y'].label, ok: true,
    startDate: payload.periodRange.startDate, endDate: payload.periodRange.endDate, tradingDays: payload.periodRange.tradingDays,
  });
  payload.availablePeriods = availablePeriods;

  jelly10yBuiltAt = Date.now();
  jelly10yCache = { at: Date.now(), payload };
  return payload;
}

/** GET /api/jelly-plan?period=10y — 전용 6시간 캐시(jelly10yCache)로 응답한다. 기존 20분 캐시(jellyCache)와 완전히 분리. */
async function handleJellyPlan10y(req, res) {
  const now = Date.now();
  const refreshReq = String(req.query.refresh || '') === '1';
  const owner = isOwnerRequest(req);
  const cacheAge = jelly10yCache ? now - jelly10yCache.at : Infinity;
  const cooldownRemainMs = Math.max(0, JELLY_10Y_REFRESH_COOLDOWN_MS - (now - jelly10yBuiltAt));
  const refreshAllowed = refreshReq && (owner || !jelly10yBuiltAt || cooldownRemainMs <= 0);
  res.set('Cache-Control', 'no-store, must-revalidate');
  if (jelly10yCache && jelly10yCache.payload && cacheAge < JELLY_10Y_CACHE_MS && !refreshAllowed) {
    const body = { ...jelly10yCache.payload, cached: true, cacheAgeSec: Math.round(cacheAge / 1000) };
    if (refreshReq && !owner && cooldownRemainMs > 0) {
      body.refreshSkipped = 'cooldown';
      body.cooldownRemainSec = Math.ceil(cooldownRemainMs / 1000);
    }
    return res.json(body);
  }
  if (jelly10yInFlight) {
    await jelly10yInFlight;
    const shared = jelly10yCache && jelly10yCache.payload;
    if (!shared) throw new Error('젤리 10y 데이터를 계산하지 못했습니다');
    return res.json({ ...shared, cached: true, shared: true });
  }
  jelly10yInFlight = buildJelly10yPlan().finally(() => { jelly10yInFlight = null; });
  await jelly10yInFlight;
  const payload = jelly10yCache && jelly10yCache.payload;
  if (!payload) throw new Error('젤리 10y 데이터를 계산하지 못했습니다');
  res.json({ ...payload, cached: false });
}

async function buildJellyPlan() {
  let watchSource = { categories: [] };
  try { watchSource = await getWatchlistSource(); } catch { /* 파일 없음 → 대표 종목만 */ }
  const universe = pickJellyUniverse(watchSource);
  const fetchList = universe.concat([{ code: JELLY_BENCHMARK.code, name: JELLY_BENCHMARK.name, benchmark: true }]);

  // 720봉 원본을 한 번만 받는다 — 최근 1년·직전 1년·전체 2년이 모두 이 캐시에서 잘려 나간다.
  const fetched = await mapLimit(fetchList, JELLY_CONCURRENCY, async (item) => {
    try {
      const chart = await getTerminalChart(item.code, JELLY_FETCH_BARS);
      const bars = chart && Array.isArray(chart.bars) ? chart.bars : [];
      if (bars.length < 30) return { ok: false, item, error: '일봉 부족 (' + bars.length + '개)' };
      return { ok: true, item, bars, source: chart.source || null };
    } catch (e) {
      return { ok: false, item, error: e && e.message ? e.message : String(e) };
    }
  });

  const seriesByCode = {};
  const sources = {};
  const failed = [];
  let benchmarkOk = false;
  for (const r of fetched) {
    if (!r) continue;
    if (!r.ok) { failed.push({ code: r.item.code, name: r.item.name, error: r.error }); continue; }
    seriesByCode[r.item.code] = { code: r.item.code, name: r.item.name, bars: r.bars };
    sources[r.item.code] = r.source;
    if (r.item.benchmark) benchmarkOk = true;
  }

  const ctx = { updatedAt: new Date().toISOString(), fetchList, failed, sources, benchmarkOk };
  const payloads = {};
  for (const key of JELLY_PERIOD_KEYS) {
    try {
      payloads[key] = buildJellyPeriodPayload(seriesByCode, key, ctx);
    } catch (e) {
      if (key === JELLY_DEFAULT_PERIOD) throw e;
      payloads[key] = jellyPeriodErrorPayload(key, e);
    }
  }
  const availablePeriods = JELLY_PERIOD_KEYS.map(key => {
    const p = payloads[key] || {};
    const r = p.periodRange || {};
    return {
      key,
      label: JELLY_PERIOD_DEFS[key].label,
      ok: p.ok === true,
      startDate: r.startDate || null,
      endDate: r.endDate || null,
      tradingDays: r.tradingDays || 0,
    };
  });
  for (const key of JELLY_PERIOD_KEYS) payloads[key].availablePeriods = availablePeriods;

  jellyBuiltAt = Date.now();
  jellyCache = { at: Date.now(), payloads };
  return payloads[JELLY_DEFAULT_PERIOD];
}

app.get('/api/jelly-plan', async (req, res) => {
  try {
    const periodRaw = (req.query.period == null ? JELLY_DEFAULT_PERIOD : String(req.query.period)).trim() || JELLY_DEFAULT_PERIOD;
    const period = periodRaw;
    if (!JELLY_PERIOD_DEFS[period]) {
      res.set('Cache-Control', 'no-store, must-revalidate');
      return res.status(400).json({
        ok: false,
        error: '지원하지 않는 period입니다: ' + periodRaw,
        period,
        availablePeriods: JELLY_ALL_PERIOD_KEYS.map(k => ({ key: k, label: JELLY_PERIOD_DEFS[k].label })),
      });
    }
    if (period === '10y') {
      await handleJellyPlan10y(req, res);
      return;
    }
    const now = Date.now();
    const refreshReq = String(req.query.refresh || '') === '1';
    const owner = isOwnerRequest(req);
    const cacheAge = jellyCache ? now - jellyCache.at : Infinity;
    const cooldownRemainMs = Math.max(0, JELLY_REFRESH_COOLDOWN_MS - (now - jellyBuiltAt));
    const refreshAllowed = refreshReq && (owner || !jellyBuiltAt || cooldownRemainMs <= 0);
    if (jellyCache && jellyCache.payloads && jellyCache.payloads[period] && cacheAge < JELLY_CACHE_MS && !refreshAllowed) {
      res.set('Cache-Control', 'no-store, must-revalidate');
      const body = { ...jellyCache.payloads[period], cached: true, cacheAgeSec: Math.round(cacheAge / 1000) };
      if (refreshReq && !owner && cooldownRemainMs > 0) {
        body.refreshSkipped = 'cooldown';
        body.cooldownRemainSec = Math.ceil(cooldownRemainMs / 1000);
      }
      return res.json(body);
    }
    if (jellyInFlight) {
      await jellyInFlight;
      const shared = jellyCache && jellyCache.payloads && jellyCache.payloads[period];
      if (!shared) throw new Error('젤리 ' + period + ' 데이터를 계산하지 못했습니다');
      res.set('Cache-Control', 'no-store, must-revalidate');
      return res.json({ ...shared, cached: true, shared: true });
    }
    jellyInFlight = buildJellyPlan().finally(() => { jellyInFlight = null; });
    await jellyInFlight;
    const payload = jellyCache && jellyCache.payloads && jellyCache.payloads[period];
    if (!payload) throw new Error('젤리 ' + period + ' 데이터를 계산하지 못했습니다');
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.json({ ...payload, cached: false });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/* ───────────────────────── 듀얼모멘텀 적립식 (/api/dual-momentum) ─────────────────────────
 *
 * GET /api/dual-momentum?initial=10000000&monthly=500000&gold=411060|132030  — 공개 읽기 전용 · 원본 10년 일봉 전용 6시간 캐시.
 *  · 6개 ETF(069500 KODEX 200 · 133690 TIGER 미국나스닥100 · 132030 KODEX 골드선물(H) · 411060 ACE KRX금현물 ·
 *    360750 TIGER 미국S&P500 · 153130 KODEX 단기채권)의 2,950봉(약 10년+워밍업)을
 *    dualMomentumCache(TTL 6시간)에 한 번만 받아 initial/monthly/gold 를 바꾼 모든 요청이 같은 원본을 재사용한다(업스트림 추가 호출 0).
 *  · 411060(ACE KRX금현물, 2021-12-15 상장)과 360750(TIGER 미국S&P500, 2020-08-07 상장)의 상장 전 구간은
 *    data/gold-411060-prelisting.json(GC=F×USD/KRW 배율 연속) · data/sp500-360750-prelisting.json(143850 배율 연속)으로 메운다.
 *  · 응답: 3전략 탭(① 나스닥100 100% 적립 · ② 글로벌 듀얼 모멘텀 최신 · ③ 세계 지수 혼합 50/30/20 연 1회 리밸런싱)
 *    + 참고 KODEX 200 단순 적립식 + todayGuide(월말 공식 신호 vs 오늘 종가 기준 실시간 126거래일 모멘텀) + goldComparison.
 *  · GET /api/dual-momentum/csv?initial=...&monthly=...&gold=... — UTF-8(BOM) 전체 매매 일지 CSV.
 *  · 실제 주문 API는 절대 호출하지 않는다. 모든 숫자는 공개 일봉 실데이터 계산값이다.
 */
const DM_CACHE_MS = 6 * 60 * 60 * 1000;
const DM_RF_CACHE_MS = 60 * 60 * 1000;       // ^IRX 금리 인용 1시간 캐시
const DM_RF_FAIL_CACHE_MS = 10 * 60 * 1000;  // 조회 실패 시 10분만 쉬었다 재시도
const DM_FETCH_BARS = DualMomentum.FETCH_BARS;   // 2,950봉 — 2,500거래일 + 126거래일 워밍업 여유
const DM_ETFS = [
  { code: '069500', name: 'KODEX 200' },
  { code: '133690', name: 'TIGER 미국나스닥100' },
  { code: '132030', name: 'KODEX 골드선물(H)' },
  { code: '411060', name: 'ACE KRX금현물' },
  { code: '360750', name: 'TIGER 미국S&P500' },
  { code: '153130', name: 'KODEX 단기채권' },
];
const DM_PRELISTING = {
  '411060': path.join(__dirname, 'data', 'gold-411060-prelisting.json'),
  '360750': path.join(__dirname, 'data', 'sp500-360750-prelisting.json'),
};
const DM_CONCURRENCY = 2;
let dualMomentumCache = null;      // { at, data } — 원본 10년 일봉 전용 6시간 캐시
let dualMomentumInFlight = null;
let dmPrelistingCache = null;
let dmRfCache = null;              // { at, quote } — ^IRX 금리 인용 1시간 캐시(실패는 10분)
let dmRfInFlight = null;

/** 상장 전 대체 데이터(정적 JSON) 로드 — 411060(GC=F×USD/KRW) · 360750(143850) 배율 연속 맞춤. */
function loadDmPrelisting() {
  if (dmPrelistingCache) return dmPrelistingCache;
  const out = {};
  for (const code of Object.keys(DM_PRELISTING)) {
    try {
      const j = JSON.parse(fs.readFileSync(DM_PRELISTING[code], 'utf8'));
      out[code] = Array.isArray(j.barsData) ? j.barsData : [];
    } catch (e) { out[code] = []; }
  }
  dmPrelistingCache = out;
  return out;
}
function mergeDmPrelisting(code, bars) {
  const pre = loadDmPrelisting()[code];
  if (!pre || !pre.length || !bars.length) return { bars, proxyBars: 0, proxyStart: null, proxyEnd: null };
  const firstReal = bars[0].date;
  const preBars = pre.filter(b => b.date < firstReal).map(b => ({
    date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0, proxy: true,
  }));
  return {
    bars: preBars.concat(bars),
    proxyBars: preBars.length,
    proxyStart: preBars.length ? preBars[0].date : null,
    proxyEnd: preBars.length ? preBars[preBars.length - 1].date : null,
  };
}

async function buildDualMomentumData() {
  const fetched = await mapLimit(DM_ETFS, DM_CONCURRENCY, async (item) => {
    try {
      const chart = await getJellyLongChart(item.code, DM_FETCH_BARS);
      const bars = chart && Array.isArray(chart.bars) ? chart.bars : [];
      if (bars.length < 300) return { ok: false, item, error: '일봉 부족 (' + bars.length + '개)' };
      return { ok: true, item, bars, source: chart.source || null };
    } catch (e) {
      return { ok: false, item, error: e && e.message ? e.message : String(e) };
    }
  });
  const seriesByCode = {};
  const barsByCode = {};
  const sources = {};
  const failed = [];
  for (const r of fetched) {
    if (!r) continue;
    if (!r.ok) { failed.push({ code: r.item.code, name: r.item.name, error: r.error }); continue; }
    const merged = DM_PRELISTING[r.item.code] ? mergeDmPrelisting(r.item.code, r.bars) : { bars: r.bars, proxyBars: 0, proxyStart: null, proxyEnd: null };
    const bars = merged.bars;
    seriesByCode[r.item.code] = { code: r.item.code, name: r.item.name, bars };
    sources[r.item.code] = r.source;
    barsByCode[r.item.code] = {
      name: r.item.name, bars: bars.length,
      startDate: bars[0] ? bars[0].date : null,
      endDate: bars[bars.length - 1] ? bars[bars.length - 1].date : null,
      source: r.source,
      proxyBars: merged.proxyBars, proxyStart: merged.proxyStart, proxyEnd: merged.proxyEnd,
    };
  }
  const missing = DM_ETFS.filter(x => !seriesByCode[x.code]);
  if (missing.length) {
    throw new Error('듀얼 모멘텀 ETF 일봉을 조회하지 못했습니다: ' + missing.map(x => x.code + ' ' + x.name).join(', ') +
      (failed.length ? ' (' + failed.map(f => f.error).join('; ') + ')' : ''));
  }
  const data = {
    seriesByCode, barsByCode, sources, failed,
    fetchedAt: new Date().toISOString(),
    requestedBars: DM_FETCH_BARS,
  };
  dualMomentumCache = { at: Date.now(), data };
  return data;
}

/** 원본 10년 일봉 — 6시간 캐시. 캐시가 있으면 업스트림 추가 호출 0. */
async function getDualMomentumData() {
  const now = Date.now();
  if (dualMomentumCache && (now - dualMomentumCache.at) < DM_CACHE_MS) {
    return { data: dualMomentumCache.data, cached: true, shared: false, cacheAgeSec: Math.round((now - dualMomentumCache.at) / 1000) };
  }
  if (dualMomentumInFlight) {
    const data = await dualMomentumInFlight;
    const age = dualMomentumCache ? Math.round((Date.now() - dualMomentumCache.at) / 1000) : 0;
    return { data, cached: true, shared: true, cacheAgeSec: age };
  }
  dualMomentumInFlight = buildDualMomentumData().finally(() => { dualMomentumInFlight = null; });
  const data = await dualMomentumInFlight;
  return { data, cached: false, shared: false, cacheAgeSec: 0 };
}

function dualMomentumDataMeta(hit) {
  return {
    fetchedAt: hit.data.fetchedAt,
    requestedBars: hit.data.requestedBars,
    cacheTtlMs: DM_CACHE_MS,
    cacheAgeSec: hit.cacheAgeSec,
    cached: hit.cached,
    shared: !!hit.shared,
    concurrency: DM_CONCURRENCY,
    barsByCode: hit.data.barsByCode,
    sources: hit.data.sources,
    failed: hit.data.failed,
  };
}

/* ── 보조 방어 신호용 ^IRX(미국 13주 국채 수익률) 조회 ──
 * primary: Yahoo Finance 공개 차트 API(^IRX) — query1 → query2.
 * fallback: 미국 재무부(Treasury.gov) 일별 국채(T-bill) 금리 CSV의 13주 할인율(BANK DISCOUNT).
 * 실패해도 /api/dual-momentum 은 죽지 않는다 — 금리인용 null 을 돌려주고 buildPayload 가 0% 기준으로 폴백한다.
 */
function parseCsvRow(line) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

async function fetchIrxYahoo() {
  const errors = [];
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    try {
      const url = 'https://' + host + '/v8/finance/chart/%5EIRX?range=1mo&interval=1d';
      const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
      if (res.status === 429) throw new Error('429 한도 초과');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = JSON.parse(await res.text());
      const r = j && j.chart && j.chart.result && j.chart.result[0];
      const ts = r && r.timestamp;
      const closes = r && r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close;
      if (!Array.isArray(ts) || !Array.isArray(closes) || !ts.length) throw new Error('^IRX 응답에 일봉 없음');
      for (let i = ts.length - 1; i >= 0; i--) {
        const c = Number(closes[i]);
        if (Number.isFinite(c) && c > 0 && c < 100) {
          return {
            irxAnnualPct: c,
            fetchedDate: new Date(ts[i] * 1000).toISOString().slice(0, 10),
            source: 'Yahoo Finance ^IRX (' + host.split('.')[0] + ')',
          };
        }
      }
      throw new Error('^IRX 종가 없음');
    } catch (e) { errors.push(e && e.message ? e.message : String(e)); }
  }
  throw new Error('yahoo: ' + errors.join(' | '));
}

async function fetchIrxTreasury() {
  const yr = new Date().getUTCFullYear();
  const errors = [];
  for (const y of [yr, yr - 1]) {
    try {
      const url = 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/' + y +
        '/all?type=daily_treasury_bill_rates&field_tdr_date_value=' + y + '&page&_format=csv';
      const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'text/csv, text/plain, */*' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      const lines = text.trim().split(/\r?\n/);
      if (lines.length < 2) throw new Error('CSV 비어 있음');
      const header = parseCsvRow(lines[0]);
      let col = header.findIndex(h => /13\s*WEEKS?\s*BANK\s*DISCOUNT/i.test(h));
      if (col < 0) col = header.findIndex(h => /13\s*WEEKS?\s*COUPON/i.test(h));
      if (col < 0) throw new Error('13주 열 없음');
      let best = null;
      for (let i = 1; i < lines.length; i++) {
        const cells = parseCsvRow(lines[i]);
        if (cells.length <= col) continue;
        const ds = String(cells[0] || '').trim();
        const v = Number(cells[col]);
        if (!ds || !Number.isFinite(v) || v <= 0 || v >= 100) continue;
        const m = ds.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        const iso = m ? (m[3] + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0')) : ds;
        if (!best || iso > best.fetchedDate) best = { irxAnnualPct: v, fetchedDate: iso };
      }
      if (best) {
        return {
          irxAnnualPct: best.irxAnnualPct,
          fetchedDate: best.fetchedDate,
          source: 'US Treasury 13주 할인율 (daily_treasury_bill_rates)',
        };
      }
      throw new Error('13주 값 없음');
    } catch (e) { errors.push(y + ': ' + (e && e.message ? e.message : String(e))); }
  }
  throw new Error('treasury: ' + errors.join(' | '));
}

/** ^IRX 금리 인용 — 1시간 캐시(실패는 10분) · 실패해도 예외를 던지지 않고 null. */
async function getDualMomentumRf() {
  const now = Date.now();
  if (dmRfCache) {
    const ttl = dmRfCache.quote ? DM_RF_CACHE_MS : DM_RF_FAIL_CACHE_MS;
    if ((now - dmRfCache.at) < ttl) return dmRfCache.quote;
  }
  if (dmRfInFlight) return dmRfInFlight;
  dmRfInFlight = (async () => {
    let quote = null;
    const errs = [];
    try { quote = await fetchIrxYahoo(); } catch (e1) { errs.push(e1 && e1.message ? e1.message : String(e1)); }
    if (!quote) {
      try { quote = await fetchIrxTreasury(); } catch (e2) { errs.push(e2 && e2.message ? e2.message : String(e2)); }
    }
    dmRfCache = { at: Date.now(), quote: quote || null };
    return quote || null;
  })().finally(() => { dmRfInFlight = null; });
  return dmRfInFlight;
}

app.get('/api/dual-momentum', async (req, res) => {
  try {
    const hit = await getDualMomentumData();
    const rfQuote = await getDualMomentumRf().catch(() => null);
    const payload = DualMomentum.buildPayload(hit.data.seriesByCode, {
      initial: req.query.initial,
      monthly: req.query.monthly,
      gold: req.query.gold,
      rf: rfQuote,
    });
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.json({ ...payload, cached: hit.cached, cacheAgeSec: hit.cacheAgeSec, rfQuote: rfQuote || null, data: dualMomentumDataMeta(hit) });
  } catch (e) {
    res.status(502).json({ ok: false, error: e && e.message ? e.message : String(e) });
  }
});

app.get('/api/dual-momentum/csv', async (req, res) => {
  try {
    const hit = await getDualMomentumData();
    const out = DualMomentum.buildCsv(hit.data.seriesByCode, {
      initial: req.query.initial,
      monthly: req.query.monthly,
      gold: req.query.gold,
    });
    res.set('Cache-Control', 'no-store, must-revalidate');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="' + out.filename + '"');
    res.send(out.csv);
  } catch (e) {
    res.status(502).json({ ok: false, error: e && e.message ? e.message : String(e) });
  }
});

/**
 * 배포 확인용 표식.
 * "고쳤는데 왜 그대로냐"의 원인이 대부분 "아직 예전 코드가 돌고 있다"였다.
 * BUILD를 올려두면 /api/health만 열어봐도 지금 무엇이 떠 있는지 바로 알 수 있다.
 */
const BUILD = '2026-12-29a 듀얼모멘텀 이번 달 신호 성과·손실 회피 카드(/api/dual-momentum monthAttribution: 신호 진입 시가→최근 종가, 95%+현금5% 동일 규칙 비교·기회비용 함께 표시) + 2026-12-22a NXT 프리·애프터마켓 통합시세 연동(08:00~08:50 프리마켓 · 15:40~20:00 애프터마켓 · 터미널·관심종목 자동 전환) + 2026-12-21d 전체 사이트 로그인 잠금(모든 화면·API 소유자 인증 · /login 30일 쿠키 · /api/health만 공개) + 2026-12-21c 실시간 시세(/api/realtime · 네이버 폴링 3초) + 증권플러스 스타일 관심그룹 화면(/watchlist.html) + 터미널 ☆ 즐겨찾기·실시간 현재가 → 2026-12-21a 듀얼모멘텀 보조 방어 신호(금리기준 ^IRX×0.5 · 추적손절 −15%) + 2026-12-20h → 2026-12-21b 듀얼모멘텀 3전략 탭·KRX금현물(411060) 토글·나스닥100 비교군 + 젤리 10년 v2 8전략 경량화·v1 기각 표시 (기간 유지) + 종합 실전 성과 추적(포워드 테스트) + 전역 상단 탭 순서·숨기기(⚙ 탭)';

app.get('/api/health', (_, res) => res.json({
  ok: true,
  build: BUILD,
  features: {
    momentumTab: true,              // 모멘텀·섹터 스크리너
    conditionsExternalized: true,   // 조건식을 환경변수/로컬파일에서 로드
    conditionsConfigured: loadMomentumConfig().conditions.length > 0,
    conditionSource: loadMomentumConfig().source || 'none',
    universeMultiSource: true,      // 시가총액 수집 3경로
    stockBasicViaApi: true,         // 현재가·종목명을 JSON API에서 우선 수집
    financeViaApi: true,            // ROE·자기자본을 네이버 재무 API에서도 수집
    momentumFairValue: true,        // 모멘텀 최종 후보에 적정주가 표시
    usMomentumTab: true,            // 미국장 모멘텀 스크리너
    backtest: true,                 // 과거 데이터 되돌림 검증
    probeEndpoint: true,            // /api/probe/:code
    universeMax: 2000,
    diagEndpoint: true,             // /api/diag
    tossWatchlist: true,            // /api/watchlist (공개), PUT은 소유자 전용
    intradaySignals: true,          // /api/intraday/signals (토스 API 장중 전 종목 스캔 결과)
    terminal: true,                 // /terminal.html 고밀도 다크 터미널 (공개)
    chartApi: true,                 // /api/chart/:code 일봉 차트 (공개, 10분 캐시)
    chartDaysMax: CHART_DAYS_MAX,   // /api/chart/:code?days= 최대 허용 봉 수 (1500)
    chartMinute: true,              // /api/chart/:code?tf=1m|3m|5m|10m|15m|30m|45m|60m 분봉 (공개, 45초 캐시)
    chartMinuteTimeframes: Object.keys(MINUTE_TF),
    minuteArchive: true,            // data/minute-archive 누적 분봉 병합(archivedBars/archiveFrom 메타)
    marketStrip: true,              // /api/market-strip KOSPI·KOSDAQ 지수 (공개, 5분 캐시)
    terminalFlow: true,             // /api/terminal/flow/:code 종목별 수급 (공개, 5분 캐시)
    optimalTab: true,               // /optimal.html '종합' 탭 (공개)
    optimalSignals: true,           // /api/optimal-signals 종합 점수(15분 캐시, 동시성 4, refresh 쿨다운 3분)
    optimalTrack: true,             // /api/optimal-track 4/5 이상 실전 성과 추적(포워드 테스트 · Redis/로컬 폴백)
    navTabSettings: true,           // 전역 상단 탭 순서·숨기기(localStorage fp_nav_prefs)
    jellyTab: true,                 // /jelly.html '젤리' 탭 (공개 · 가상 100만 원 전략)
    jellyPlan: true,                // /api/jelly-plan 실데이터 일봉 백테스트 + 다음 거래일 후보(20분 캐시, 동시성 4)
    jellyV2: true,                  // 젤리 v2 3전략 비교(v1 스윙 · v2 ① 저회전 추세추종 · v2 ② 지수+현금 스위칭) + 4곡선
    jellyPeriods: true,             // 젤리 기간 토글 ?period=recent1y|prev1y|2y (720봉 원본 캐시에서 잘라 계산)
    jelly10y: true,                 // 젤리 전체 10년 ?period=10y (2,700봉 별도 조회 · 6시간 전용 캐시 · 연도별 수익률)
    jelly8strat: true,              // 젤리 전체 10년 8전략 비교(기존 v1·v2 2전략 + KODEX 200 · 신규 4전략 + CAGR)
    dualMomentumTab: true,          // /dual-momentum.html '듀얼모멘텀' 탭 (공개 · 적립식 10년 + 오늘의 매수 가이드)
    dualMomentumDca: true,          // /api/dual-momentum 적립식 시뮬레이션 + todayGuide(월말 신호 vs 실시간 126일 모멘텀)
    dualMomentumCsv: true,          // /api/dual-momentum/csv 전체 매매 일지 CSV(UTF-8 BOM)
    dualMomentumTabs3: true,        // 3전략 탭(나스닥100 · 듀얼 모멘텀 최신 · 세계 지수 혼합 50/30/20 연 1회 리밸런싱)
    dualMomentumGoldToggle: true,   // 금 ETF 411060(환노출 기본) ↔ 132030(환헤지) 토글 · 상장 전 대체 데이터 배지
    dualMomentumNasdaqBenchmark: true, // 나스닥100(133690) 주 비교군 · KODEX 200(069500) 참고 비교군
    dualMomentumDefense: true,      // 보조 방어 신호(rfFilter 금리기준 ^IRX×0.5 · trailStop15 추적손절 −15%)
    dualMomentumMonthAttribution: true, // 이번 달 신호 성과·손실 회피 카드(/api/dual-momentum monthAttribution)
    jelly10yLite: true,             // 젤리 10년 응답 경량화(곡선 격주 251점 · 매매 일지 최근 30건 · 목표 300KB 이하)
    realtime: true,                 // /api/realtime 실시간 배치 시세(네이버 폴링 · 1.5초 마이크로 캐시 · 최대 50코드)
    nxtOverMarket: true,            // NXT 프리마켓(08:00~08:50)·애프터마켓(15:40~20:00) 통합시세(overMarketPriceInfo) 활성 표시
    watchlistGroups: true,          // /watchlist.html 증권플러스 스타일 관심그룹(로컬 저장 fp_fav_groups_v1)
    liveQuotePolling: true,         // 관심종목·터미널 3초 실시간 폴링 · 가격 변동 플래시
  },
  universeSourceInUse: LAST_UNIVERSE_SOURCE,
  cache: cache.size,
  at: new Date().toISOString(),
}));

/* ───────────────────────── 방문자 통계 ─────────────────────────
 *
 * 방문자 IP는 저장하지 않는다. IP + salt를 해시한 값만 남기고,
 * 그 해시를 HyperLogLog(PFADD/PFCOUNT)에 넣어 "대략 몇 명"만 센다.
 * 정확한 명단이 필요한 게 아니라 추세만 보면 되기 때문.
 *
 * 영구 저장은 Upstash Redis REST API를 그대로 fetch로 호출한다(별도 SDK 불필요).
 * UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN 이 없으면
 * (UPSTASH_URL / UPSTASH_TOKEN 이름으로만 설정돼 있어도 읽는다)
 * 메모리에만 세는데, 이 경우 서버가 재시작되면(Render 무료 플랜은
 * 15분 무접속 시 잠들었다 재시작) 숫자가 0으로 돌아간다.
 * rain-proxy에서 쓰던 것과 같은 Upstash 무료 DB를 재사용해도 되고,
 * 새로 하나 더 만들어도 된다 — 키 이름이 겹치지 않아 서로 방해하지 않는다.
 */

// 콘솔 화면 값을 따옴표째로 복사해 붙여넣는 실수가 흔해서(예: "https://x.upstash.io"),
// 앞뒤 공백과 감싸는 따옴표(' 또는 ")를 자동으로 벗겨낸다.
function cleanEnv(raw) {
  if (!raw) return raw;
  let v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}
// Render 환경변수에는 UPSTASH_REDIS_REST_* 대신 UPSTASH_URL / UPSTASH_TOKEN 이름으로
// 설정돼 있을 수 있어, 앞 이름이 비어 있으면 뒤 이름을 fallback으로 읽는다.
const UPSTASH_URL = (cleanEnv((process.env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_URL || '').trim()) || '').trim();
const UPSTASH_TOKEN = (cleanEnv((process.env.UPSTASH_REDIS_REST_TOKEN || process.env.UPSTASH_TOKEN || '').trim()) || '').trim();
const BOOT_SALT = crypto.randomBytes(16).toString('hex'); // VISIT_SALT 미설정 시 임시로 씀 (재시작마다 바뀜)

async function redisCmd(...args) {
  const path = args.map(a => encodeURIComponent(String(a))).join('/');
  const r = await fetch(`${UPSTASH_URL}/${path}`, { headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` } });
  if (!r.ok) throw new Error(`Upstash ${r.status}`);
  const j = await r.json();
  return j.result;
}

/**
 * SET처럼 값 자체가 복잡한(JSON 문자열 등, 중괄호·따옴표·콜론이 잔뜩 든) 경우 쓴다.
 * 값을 URL 경로에 욱여넣으면(redisCmd처럼) 인코딩이 왕복하면서 깨지는 경우가 있었다
 * (실제로 겪음 — 저장은 되는데 불러오면 URL 인코딩된 문자열 그대로 나옴).
 * Upstash REST API가 지원하는 대로, 명령어와 키만 경로에 넣고 값은 요청 본문에 실어 보낸다.
 */
async function redisSetBody(key, value) {
  const path = ['SET', key].map(a => encodeURIComponent(String(a))).join('/');
  const r = await fetch(`${UPSTASH_URL}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'text/plain' },
    body: String(value),
  });
  if (!r.ok) throw new Error(`Upstash ${r.status}`);
  const j = await r.json();
  return j.result;
}
// URL/TOKEN 값이 서로 바뀌어 들어가거나 잘못된 값이 들어가면(예: URL 칸에 토큰이 들어감),
// fetch가 그 순간 예외를 던지는 대신 여기서 미리 걸러서 "Redis 없음"으로 조용히 처리한다.
function hasRedis() { return !!(UPSTASH_URL && UPSTASH_TOKEN && /^https?:\/\//.test(UPSTASH_URL)); }

// Upstash 없을 때 쓰는 메모리 저장소 — 재시작하면 초기화됨
const mem = {
  pvTotal: 0,
  pvDaily: new Map(),          // date → count
  uvTotal: new Set(),          // hashed id
  uvDaily: new Map(),          // date → Set(hashed id)
};

const BOT_RE = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|whatsapp|telegram|discordbot|headless|monitor|uptime/i;

function kstDate(d) {
  const t = (d instanceof Date ? d : new Date()).getTime() + 9 * 60 * 60 * 1000;
  return new Date(t).toISOString().slice(0, 10);
}
function lastNDays(n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(kstDate(new Date(Date.now() - i * 86400000)));
  return out;
}

async function recordVisit(req) {
  const ua = req.headers['user-agent'] || '';
  if (BOT_RE.test(ua)) return;

  const ip = String(req.ip || '').replace('::ffff:', '');
  const salt = process.env.VISIT_SALT || BOOT_SALT;
  const id = crypto.createHash('sha256').update(ip + '|' + salt).digest('hex').slice(0, 16);
  const date = kstDate();

  if (hasRedis()) {
    await Promise.all([
      redisCmd('INCR', 'pv:total'),
      redisCmd('INCR', `pv:${date}`),
      redisCmd('PFADD', 'uv:total', id),
      redisCmd('PFADD', `uv:${date}`, id),
    ]);
  } else {
    mem.pvTotal++;
    mem.pvDaily.set(date, (mem.pvDaily.get(date) || 0) + 1);
    mem.uvTotal.add(id);
    if (!mem.uvDaily.has(date)) mem.uvDaily.set(date, new Set());
    mem.uvDaily.get(date).add(id);
  }
}

async function getStats(daysBack) {
  const days = lastNDays(daysBack);
  const today = kstDate();

  if (hasRedis()) {
    const [pvTotal, uvTotal] = await Promise.all([
      redisCmd('GET', 'pv:total'),
      redisCmd('PFCOUNT', 'uv:total'),
    ]);
    const daily = await Promise.all(days.map(async (day) => {
      const [pv, uv] = await Promise.all([redisCmd('GET', `pv:${day}`), redisCmd('PFCOUNT', `uv:${day}`)]);
      return { day, pv: Number(pv) || 0, uv: Number(uv) || 0 };
    }));
    return { today, totalPV: Number(pvTotal) || 0, totalUV: Number(uvTotal) || 0, daily, persisted: true };
  }

  const daily = days.map(day => ({
    day,
    pv: mem.pvDaily.get(day) || 0,
    uv: mem.uvDaily.has(day) ? mem.uvDaily.get(day).size : 0,
  }));
  return { today, totalPV: mem.pvTotal, totalUV: mem.uvTotal.size, daily, persisted: false };
}

/* ───────────────────────── 소유자 인증 (Basic + 30일 서명 쿠키) ───────────────────────── */

const FP_SESSION_COOKIE = 'fp_session';
const FP_SESSION_MAX_AGE = 2592000; // 30일(초)

function statsCreds() {
  return {
    user: process.env.STATS_USER || 'owner',
    pass: process.env.STATS_PASS || 'changeme',
  };
}

// 길이가 같으면 timingSafeEqual로 비교하고, 다르면 같은 길이 버퍼로 한 번 계산해
// 길이 차이에 따른 타이밍 노출을 줄인다.
function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a == null ? '' : a), 'utf8');
  const bb = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

// 쿠키 서명 키: STATS_USER·STATS_PASS에서 유도한다(추가 환경변수 없음).
// 두 값이 그대로면 Render가 재시작·슬립해도 같은 키가 나와 쿠키가 살아 있고,
// 비밀번호를 바꾸면 키가 바뀌어 기존 쿠키는 자동으로 무효가 된다.
function sessionSecret() {
  const { user, pass } = statsCreds();
  return crypto.createHash('sha256').update('fp_session_v1\n' + user + '\n' + pass, 'utf8').digest();
}

function signSessionPayload(payloadB64) {
  return crypto.createHmac('sha256', sessionSecret()).update(payloadB64).digest('base64url');
}

function makeSessionToken(user, nowSec) {
  const payload = Buffer.from(JSON.stringify({ v: 1, user, iat: nowSec, exp: nowSec + FP_SESSION_MAX_AGE }), 'utf8').toString('base64url');
  return payload + '.' + signSessionPayload(payload);
}

// 유효하면 페이로드({v, user, iat, exp})를, 아니면 null을 돌려준다.
function verifySessionToken(token, nowSec) {
  if (typeof token !== 'string' || token.length < 10 || token.length > 2048) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!safeEqualStr(sig, signSessionPayload(payloadB64))) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  const { user } = statsCreds();
  if (data.user !== user) return null;
  if (typeof data.exp !== 'number' || !isFinite(data.exp) || data.exp <= nowSec) return null;
  return data;
}

function parseCookies(req) {
  const hdr = req.headers.cookie || '';
  const out = {};
  for (const part of hdr.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    const raw = part.slice(i + 1).trim();
    try { out[k] = decodeURIComponent(raw); } catch { out[k] = raw; }
  }
  return out;
}

function isHttpsReq(req) {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function sessionCookieHeader(req, token, maxAge) {
  const parts = [FP_SESSION_COOKIE + '=' + token, 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=' + maxAge];
  if (maxAge <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  if (isHttpsReq(req)) parts.push('Secure');
  return parts.join('; ');
}

function setSessionCookie(req, res, token, maxAge) {
  res.append('Set-Cookie', sessionCookieHeader(req, token, maxAge));
}

function clearSessionCookie(req, res) {
  res.append('Set-Cookie', sessionCookieHeader(req, '', 0));
}

// 로그인 후 이동할 경로: '/'로 시작하는 상대 경로만 허용하고 '//'(프로토콜 상대 URL)는 막는다.
function safeNext(next) {
  const fallback = '/terminal.html';
  if (typeof next !== 'string') return fallback;
  const n = next.trim();
  if (!n || n.length > 512) return fallback;
  if (n[0] !== '/' || n[1] === '/') return fallback;
  if (/[\\\x00-\x1f\x7f]/.test(n)) return fallback; // 역슬래시·제어문자 차단
  if (n === '/login' || n.startsWith('/login?') || n.startsWith('/logout')) return fallback; // 리다이렉트 루프 방지
  return n;
}

function escapeHtmlAttr(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeHtmlText(s) { return escapeHtmlAttr(s); }

// 브라우저 페이지 요청인가: GET + /api/ 아님 + Accept에 text/html 포함
function wantsHtmlLogin(req) {
  if (req.method !== 'GET') return false;
  const p = req.path || '';
  if (p === '/api' || p.startsWith('/api/')) return false;
  const accept = String(req.headers.accept || '');
  return /text\/html/i.test(accept);
}

function checkStatsAuth(req, res, next) {
  const { user, pass } = statsCreds();
  const hdr = req.headers.authorization || '';
  const [scheme, encoded] = hdr.split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep >= 0 && safeEqualStr(decoded.slice(0, sep), user) && safeEqualStr(decoded.slice(sep + 1), pass)) return next();
  }
  const cookie = parseCookies(req)[FP_SESSION_COOKIE];
  if (cookie && verifySessionToken(cookie, Math.floor(Date.now() / 1000))) return next();

  if (wantsHtmlLogin(req)) {
    return res.redirect(302, '/login?next=' + encodeURIComponent(req.originalUrl || req.url || '/'));
  }
  res.set('WWW-Authenticate', 'Basic realm="stats"');
  res.status(401).send('인증이 필요합니다.');
}

function renderStatsHtml(s) {
  const rows = s.daily.map(d => {
    const isToday = d.day === s.today;
    return `<tr${isToday ? ' style="font-weight:700;background:#F4F7FA"' : ''}>
      <td>${d.day}${isToday ? ' · 오늘' : ''}</td>
      <td style="text-align:right">${d.uv.toLocaleString('ko-KR')}</td>
      <td style="text-align:right">${d.pv.toLocaleString('ko-KR')}</td>
    </tr>`;
  }).join('');
  const todayRow = s.daily.find(d => d.day === s.today) || { uv: 0, pv: 0 };
  const warn = s.persisted ? '' : `<p style="color:#B4451C;font-size:13px">
    UPSTASH_REDIS_REST_URL(또는 UPSTASH_URL) / UPSTASH_REDIS_REST_TOKEN(또는 UPSTASH_TOKEN)이 설정되지 않아 메모리에만 세는 중입니다.
    서버가 재시작되면(Render 무료 플랜은 15분 무접속 시 재시작) 숫자가 0으로 돌아갑니다.
  </p>`;
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>방문자 통계</title>
  <style>
    body{font-family:-apple-system,"Malgun Gothic",sans-serif;background:#EDF0F4;color:#16202C;margin:0;padding:20px 16px 60px}
    .wrap{max-width:640px;margin:0 auto}
    h1{font-size:20px;margin:0 0 4px}
    .sub{color:#7B8896;font-size:13px;margin:0 0 20px}
    .big{display:flex;gap:10px;margin-bottom:20px}
    .card{flex:1;background:#fff;border:1px solid #D6DDE5;border-radius:10px;padding:14px}
    .card b{display:block;font-size:11.5px;color:#7B8896;font-weight:600;margin-bottom:6px}
    .card span{font-size:26px;font-weight:800;letter-spacing:-0.02em}
    table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #D6DDE5;border-radius:10px;overflow:hidden}
    th,td{padding:8px 12px;font-size:13.5px;border-bottom:1px solid #E9EEF3}
    th{text-align:right;color:#7B8896;font-weight:600;font-size:12px}
    th:first-child,td:first-child{text-align:left}
    tr:last-child td{border-bottom:none}
  </style></head><body><div class="wrap">
    <h1>방문자 통계</h1>
    <p class="sub">방문자 수는 IP를 해시해 대략 세는 값이라 정확한 실인원과는 오차가 있습니다. 최근 14일 기준.</p>
    <div class="big">
      <div class="card"><b>오늘 방문자</b><span>${todayRow.uv.toLocaleString('ko-KR')}</span></div>
      <div class="card"><b>오늘 조회수</b><span>${todayRow.pv.toLocaleString('ko-KR')}</span></div>
    </div>
    <div class="big">
      <div class="card"><b>누적 방문자</b><span>${s.totalUV.toLocaleString('ko-KR')}</span></div>
      <div class="card"><b>누적 조회수</b><span>${s.totalPV.toLocaleString('ko-KR')}</span></div>
    </div>
    ${warn}
    <table>
      <thead><tr><th>날짜</th><th>방문자</th><th>조회수</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div></body></html>`;
}

app.get('/stats', checkStatsAuth, async (req, res) => {
  try {
    const s = await getStats(14);
    res.type('html').send(renderStatsHtml(s));
  } catch (e) {
    res.status(502).send('통계를 불러오지 못했습니다: ' + e.message);
  }
});

app.get('/api/stats.json', checkStatsAuth, async (req, res) => {
  try {
    res.json(await getStats(14));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log(`fairprice-proxy listening on ${PORT}`));

module.exports = {
  app, fromNaver, fromFnGuide, toNum, rowByLabel, recordVisit, getStats, kstDate, lastNDays,
  fetchNaverHistoryPage, fetchNaverHistory, parseSiseJsonDaily, parseFchartDaily, fetchNaverHistorySiseJson, fetchNaverHistoryFchart, getFundamentals, fromNaverApi, fromNaverFinance, extractLabeledSeries, collectEstimatePeriods, parseKoreanAmount, pickTotalInfo, findValueByKey, findStringByKey, searchByNaverPage, normalizeStockCode, isStockCodeQuery, normSearchText, mapNaverAutoItem, searchCatalogueByText, ensureSearchCatalogue, lookupCodeForSearch, loadSearchCatalogueSnapshot, __getSearchCatalogue: () => searchCatalogue, __setSearchCatalogueForTest: (items) => { const list = (items || []).map((x, i) => makeSearchItem(x.code, x.name, x.market || 'KOSPI', x.assetType || 'stock', x.cap || 0, i)).filter(Boolean); searchCatalogue = { at: Date.now(), items: list, byCode: new Map(list.map(x => [x.code, x])), errors: [], building: null }; },
  fetchMarketCapPage, fetchMarketCapSingle, fetchMarketCapUniverse, fetchInvestorFlow, screenOne, runScreen, percentileRanks,
  recordRecommendation, getRecommendation, listRecommendationDates, priceAsOf, computePerformance, hasRedis,
  fetchOhlcv, fetchOhlcvChartApi, fetchOhlcvHtml, fetchSectorMap, fetchSectorList, fetchSectorMembers,
  evaluateOne, computeSectorStrength, runMomentum, fetchSectorMap, fetchSectorMapFromStocks,
  fetchSectorListApi, fetchSectorMembersApi, splitSectorRanks, runUsMomentum, fetchUsUniverse,
  runBacktest, buildBacktestConfig, BACKTEST_FILTERS, runComboSearch, loadMomentumConfig, normalizeConditions,
  withRetry, fetchMarketCapPage, collectStocksFromJson, extractStocksFromText, extractStocksFromAnchors,
  normalizeWatchlistPayload, normalizeWatchlistSubs, watchlistPickOrder, buildWatchlistView, publicSignalsPayload, statusForGap, getIntradayState, getWatchlistSource,
  getTerminalChart, fetchIndexBasic, getTerminalMinuteChart, fetchNaverMinuteBars, parseNaverMinuteBars, resampleMinuteBars, MINUTE_TF,
  isOwnerRequest, mapLimit, pickOptimalUniverse, buildOptimalSignals, CompositeSignal, MinuteArchive,
  OPTIMAL_MAX_STOCKS, OPTIMAL_WATCHLIST_MAX, OPTIMAL_CACHE_MS, OPTIMAL_REFRESH_COOLDOWN_MS, OPTIMAL_CONCURRENCY, OPTIMAL_BARS,
  syncOptimalTrackFromSignals, computeOptimalTrackView, readOptimalTrackLog, writeOptimalTrackLog,
  makeOptimalTrackEntry, optimalTrackFilePath, pctChange, findBarIndexOnOrBefore, barCloseOnOrBefore,
  OPTIMAL_TRACK_REDIS_KEY, OPTIMAL_TRACK_MIN_MATCHES, OPTIMAL_TRACK_MILESTONES, OPTIMAL_TRACK_BENCHMARKS, OPTIMAL_TRACK_BARS,
  __resetOptimalTrackMemory() { optimalTrackMem = null; },
  JellyStrategy, pickJellyUniverse, buildJellyPlan,
  JELLY_UNIVERSE, JELLY_BENCHMARK, JELLY_WATCHLIST_MAX, JELLY_CACHE_MS, JELLY_REFRESH_COOLDOWN_MS, JELLY_CONCURRENCY, JELLY_FETCH_BARS, JELLY_BACKTEST_DAYS,
  JELLY_PERIOD_DEFS, JELLY_PERIOD_KEYS, JELLY_ALL_PERIOD_KEYS, JELLY_DEFAULT_PERIOD,
  JELLY_10Y_CACHE_MS, JELLY_10Y_REFRESH_COOLDOWN_MS, JELLY_FETCH_BARS_10Y, JELLY_10Y_DAYS, JELLY_CURVE_SAMPLE_STEP, JELLY_10Y_LISTING_NOTE,
  buildJelly10yPlan, getJellyLongChart, jellyCurveSampleIndices,
  DualMomentum, DM_CACHE_MS, DM_FETCH_BARS, DM_ETFS, DM_CONCURRENCY,
  buildDualMomentumData, getDualMomentumData,
  DM_RF_CACHE_MS, getDualMomentumRf, fetchIrxYahoo, fetchIrxTreasury, parseCsvRow,
  // 테스트에서 캐시 상태를 리셋하기 위한 것. alsoLastGood=true면 '마지막 성공 목록'까지 지운다.
  __clearCaches(alsoLastGood) {
    cache.clear();
    histCache.clear();
    chartCache.clear();
    minuteCache.clear();
    minuteArchiveCache.clear();
    optimalCache = null;
    optimalBuiltAt = 0;
    optimalInFlight = null;
    optimalTrackMem = null;
    jellyCache = null;
    jellyBuiltAt = 0;
    jellyInFlight = null;
    jelly10yCache = null;
    jelly10yBuiltAt = 0;
    jelly10yInFlight = null;
    dualMomentumCache = null;
    dualMomentumInFlight = null;
    dmRfCache = null;
    dmRfInFlight = null;
    realtimeCache.clear();
    if (alsoLastGood) LAST_GOOD_UNIVERSE.clear();
  },
  // 테스트에서 15분 캐시·3분 쿨다운 경과를 흉내 낼 때 사용
  __ageOptimalCache(ms) {
    const d = Math.max(0, Number(ms) || 0);
    if (optimalCache) optimalCache.at -= d;
    if (optimalBuiltAt) optimalBuiltAt -= d;
  },
  __ageJellyCache(ms) {
    const d = Math.max(0, Number(ms) || 0);
    if (jellyCache) jellyCache.at -= d;
    if (jellyBuiltAt) jellyBuiltAt -= d;
  },
  __ageJelly10yCache(ms) {
    const d = Math.max(0, Number(ms) || 0);
    if (jelly10yCache) jelly10yCache.at -= d;
    if (jelly10yBuiltAt) jelly10yBuiltAt -= d;
  },
  __ageDualMomentumCache(ms) {
    const d = Math.max(0, Number(ms) || 0);
    if (dualMomentumCache) dualMomentumCache.at -= d;
  },
  __ageDualMomentumRfCache(ms) {
    const d = Math.max(0, Number(ms) || 0);
    if (dmRfCache) dmRfCache.at -= d;
  },
  __resetWatchlistMemory() { watchlistMem = null; intradayStateMem = null; },
  // 실시간 시세 — 테스트에서 파서·정규화·캐시를 직접 검증할 수 있게 노출
  REALTIME_POLL_MS, REALTIME_CACHE_MS, REALTIME_MAX_CODES, REALTIME_INDEX_CODES,
  normalizeRealtimeCodes, realtimeAssetType, naverPollingTimeToIso, parseNaverRealtimeItems,
  pickMarketStatus, parseNaverOverMarket, parseNaverIntegratedPrice, resolveNxtSession, sessionLabelFor, summarizeNxtSession,
  toWonAmount, avgTradingValueFromBars, attachAvgTradingValue, OPTIMAL_TURNOVER_DAYS,
  getRealtimeQuotes, __clearRealtimeCache() { realtimeCache.clear(); },
};
