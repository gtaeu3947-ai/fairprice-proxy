/**
 * 터미널 로그인 화면(/login) · 30일 서명 쿠키(fp_session) 인증 테스트
 *
 *  1) API·비HTML 요청은 기존처럼 401 + WWW-Authenticate: Basic 유지
 *  2) 브라우저 HTML 요청은 /login?next=... 로 302 리다이렉트 (2026-12-21 전체 사이트 잠금)
 *  3) Basic Auth(크론·기존 API 호출)는 그대로 통과
 *  4) GET /login 화면 폼(iCloud 키체인 자동완성용 속성)과 next 주입
 *  5) POST /login — 쿠키 속성(HttpOnly·Path·SameSite·Max-Age·Secure), 페이지·API 통과
 *  6) 변조·만료·다른 사용자·다른 비밀번호 서명 쿠키 거부 (HMAC-SHA256 독립 재현)
 *  7) 오픈 리다이렉트(//evil.com 등) 차단
 *  8) /logout(쿠키 삭제) 후 다시 401
 *
 * 전체 사이트 잠금(2026-12-21): 화면(/, terminal·index·watchlist·optimal·jelly·dual-momentum·simulator)과
 * 모든 /api/* 는 인증이 필요하다. 인증 없이 열리는 것은 GET /api/health · /login · /login.html ·
 * /logout 과 로그인 화면이 쓰는 /terminal-shell.css · /terminal-shell.js 뿐이다.
 *
 * 실제 네이버 등 업스트림에는 접속하지 않는다.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-auth-'));
process.env.WATCHLIST_FILE = path.join(tmpDir, 'watchlist.json');
process.env.INTRADAY_STATE_FILE = path.join(tmpDir, 'intraday-state.json');
process.env.FAIRPRICE_DATA_DIR = tmpDir;
process.env.STATS_USER = 'owner';
process.env.STATS_PASS = 'testpass';
process.env.PORT = '39978';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.UPSTASH_URL;
delete process.env.UPSTASH_TOKEN;

let fail = 0, pass = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + String(JSON.stringify(detail)).slice(0, 500)); }
  else { pass++; console.log('  OK    ' + name); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const USER = process.env.STATS_USER;
const PASS = process.env.STATS_PASS;
const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const ALL_HTML_PAGES = ['/', '/terminal.html', '/index.html', '/watchlist.html', '/optimal.html', '/jelly.html', '/dual-momentum.html', '/simulator.html', '/screener.html', '/momentum.html', '/us-momentum.html', '/backtest.html', '/stats'];
const PROTECTED_PAGES_FOR_COOKIE = ['/', '/terminal.html', '/index.html', '/watchlist.html', '/optimal.html', '/jelly.html', '/dual-momentum.html', '/simulator.html'];
const LOGIN_ASSETS = ['/terminal-shell.css', '/terminal-shell.js'];

// 서버와 독립적으로 같은 서명 규칙을 재현한다(재시작·슬립 후에도 쿠키가 유효한지 = 무상태 HMAC 검증).
function independentToken(user, expOffsetSec, passOverride) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, user, iat: now, exp: now + expOffsetSec }), 'utf8').toString('base64url');
  const key = crypto.createHash('sha256').update('fp_session_v1\n' + user + '\n' + (passOverride == null ? PASS : passOverride), 'utf8').digest();
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  return payload + '.' + sig;
}

(async () => {

  console.log('\n[1] 서버 기동');
  const realFetch = globalThis.fetch;
  require('./server.js');
  const base = 'http://127.0.0.1:' + process.env.PORT;

  async function http(method, p, opts) {
    opts = opts || {};
    const headers = Object.assign({}, opts.headers || {});
    let body;
    if (opts.form) {
      body = new URLSearchParams(opts.form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const r = await realFetch(base + p, { method, headers, body, redirect: 'manual' });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    const setCookies = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    return { status: r.status, json, text, headers: r.headers, location: r.headers.get('location') || '', setCookies };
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

  /* ══════════════ 2. 401 유지 (API · 비-HTML) ══════════════ */

  console.log('\n[2] API·비HTML 요청 401 유지');
  {
    for (const p of ['/api/screen', '/api/flow/005930', '/api/ohlcv/005930', '/api/stats.json', '/api/backtest/filters',
      '/api/realtime?codes=005930', '/api/watchlist', '/api/intraday/signals', '/api/chart/005930', '/api/market-strip',
      '/api/search?q=005930', '/api/stock/005930', '/api/dual-momentum', '/api/dual-momentum/csv', '/api/jelly-plan',
      '/api/optimal-signals', '/api/optimal-track', '/api/terminal/flow/005930']) {
      const r = await http('GET', p);
      check('인증 없이 ' + p + ' → 401·WWW-Authenticate Basic', r.status === 401 && r.headers.get('www-authenticate') === 'Basic realm="stats"', { s: r.status, w: r.headers.get('www-authenticate') });
    }
    const apiHtmlAccept = await http('GET', '/api/screen', { headers: { Accept: HTML_ACCEPT } });
    check('Accept: text/html 이어도 /api/screen 은 302가 아니라 401', apiHtmlAccept.status === 401 && !apiHtmlAccept.location, { s: apiHtmlAccept.status, loc: apiHtmlAccept.location });
    const apiLiveHtmlAccept = await http('GET', '/api/realtime?codes=005930', { headers: { Accept: HTML_ACCEPT } });
    check('Accept: text/html 이어도 /api/realtime 은 302가 아니라 401', apiLiveHtmlAccept.status === 401 && !apiLiveHtmlAccept.location, { s: apiLiveHtmlAccept.status, loc: apiLiveHtmlAccept.location });

    for (const p of ALL_HTML_PAGES) {
      const r = await http('GET', p);   // Node fetch 기본 Accept: */* (비HTML)
      check('비HTML Accept ' + p + ' → 401', r.status === 401 && r.headers.get('www-authenticate') === 'Basic realm="stats"', { s: r.status });
    }
    const jsonAccept = await http('GET', '/screener.html', { headers: { Accept: 'application/json' } });
    check('Accept: application/json 스크리너 → 401', jsonAccept.status === 401 && !jsonAccept.location, { s: jsonAccept.status });
    for (const p of ['/fairvalue-core.js', '/indicators.js', '/jelly-strategy.js', '/momentum-core.js', '/sim-core.js']) {
      const r = await http('GET', p);
      check('정적 JS ' + p + ' (로그인 화면용 아님) → 401', r.status === 401, r.status);
    }
    for (const p of LOGIN_ASSETS) {
      const r = await http('GET', p);
      check('로그인 화면용 공통 자산 ' + p + ' → 인증 없이 200', r.status === 200, r.status);
    }
  }

  /* ══════════════ 3. 브라우저 HTML 요청 → 302 /login ══════════════ */

  console.log('\n[3] 브라우저 HTML 요청 → 302 /login?next=... (전체 사이트 잠금)');
  {
    for (const p of ALL_HTML_PAGES) {
      const r = await http('GET', p, { headers: { Accept: HTML_ACCEPT } });
      const wantLoc = '/login?next=' + encodeURIComponent(p);
      check('인증 없이 ' + p + ' (HTML) → 302 ' + wantLoc, r.status === 302 && r.location === wantLoc, { s: r.status, loc: r.location });
    }
    const q = await http('GET', '/screener.html?foo=1&bar=2', { headers: { Accept: HTML_ACCEPT } });
    check('쿼리 포함 원본 경로를 next로 보존', q.status === 302 && q.location === '/login?next=' + encodeURIComponent('/screener.html?foo=1&bar=2'), q.location);
    const q2 = await http('GET', '/?code=005930', { headers: { Accept: HTML_ACCEPT } });
    check('/?code=005930 → 302 next에 쿼리까지 보존', q2.status === 302 && q2.location === '/login?next=' + encodeURIComponent('/?code=005930'), { s: q2.status, loc: q2.location });

    for (const p of ['/login', '/api/health']) {
      const r = await http('GET', p, { headers: { Accept: HTML_ACCEPT } });
      check('공개 경로 ' + p + ' → 200', r.status === 200, r.status);
    }
  }

  /* ══════════════ 4. Basic Auth 그대로 통과 ══════════════ */

  console.log('\n[4] Basic Auth 유지 (크론·기존 API 호출)');
  const basic = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64');
  {
    const r = await http('GET', '/screener.html', { headers: { Accept: HTML_ACCEPT, Authorization: basic } });
    check('Basic Auth + HTML 스크리너 → 200 (리다이렉트 없음)', r.status === 200 && /text\/html/.test(r.headers.get('content-type') || '') && !r.location && r.setCookies.length === 0, { s: r.status, loc: r.location });
    const api = await http('GET', '/api/stats.json', { headers: { Authorization: basic } });
    check('Basic Auth API → 200 JSON', api.status === 200 && api.json && typeof api.json.today === 'string', api.status);
    const stats = await http('GET', '/stats', { headers: { Accept: HTML_ACCEPT, Authorization: basic } });
    check('Basic Auth /stats → 200 HTML', stats.status === 200 && /방문자 통계/.test(stats.text), stats.status);
    const wrong = await http('GET', '/api/stats.json', { headers: { Authorization: 'Basic ' + Buffer.from(USER + ':wrong').toString('base64') } });
    check('Basic Auth 틀린 비밀번호 API → 401', wrong.status === 401, wrong.status);
    const termBasic = await http('GET', '/terminal.html', { headers: { Accept: HTML_ACCEPT, Authorization: basic } });
    check('Basic Auth로 /terminal.html → 200 HTML (크론·기존 클라이언트 통과)', termBasic.status === 200 && /text\/html/.test(termBasic.headers.get('content-type') || '') && termBasic.text.includes('FairPrice Terminal'), termBasic.status);
    const apiBasic = await http('GET', '/api/backtest/filters', { headers: { Authorization: basic } });
    check('Basic Auth로 /api/backtest/filters → 200 JSON (잠금 전 공개 API)', apiBasic.status === 200 && !!apiBasic.json, apiBasic.status);
  }

  /* ══════════════ 5. GET /login 화면 ══════════════ */

  console.log('\n[5] GET /login 로그인 화면');
  {
    const r = await http('GET', '/login', { headers: { Accept: HTML_ACCEPT } });
    check('GET /login → 200 HTML', r.status === 200 && /text\/html/.test(r.headers.get('content-type') || ''), r.status);
    check('로그인 화면 Cache-Control no-store·noindex', /no-store/.test(r.headers.get('cache-control') || '') && /noindex/.test(r.text), r.headers.get('cache-control'));
    check('terminal-shell.css 사용(다크 터미널 테마)', /href="\/terminal-shell\.css"/.test(r.text) && /brandtxt/.test(r.text) && /OWNER LOGIN/.test(r.text));
    check('표준 form method=POST action=/login', /<form[^>]*method="POST"[^>]*action="\/login"/.test(r.text));
    check('username 입력: autocomplete="username" required', /<input[^>]*name="username"[^>]*autocomplete="username"[^>]*required/.test(r.text));
    check('password 입력: type="password" autocomplete="current-password" required', /<input[^>]*name="password"[^>]*type="password"[^>]*autocomplete="current-password"[^>]*required/.test(r.text));
    check('hidden next 필드 존재(기본 /terminal.html)', /<input type="hidden" name="next" value="\/terminal\.html">/.test(r.text));
    check('템플릿 자리표시자({{...}}) 미노출', !/\{\{/.test(r.text));
    check('기본 상태에서는 오류 배너 없음', !/class="err login-err"/.test(r.text) && !/올바르지 않습니다/.test(r.text));

    const n = await http('GET', '/login?next=' + encodeURIComponent('/backtest.html'), { headers: { Accept: HTML_ACCEPT } });
    check('?next=/backtest.html → hidden 값에 반영', /name="next" value="\/backtest\.html"/.test(n.text) && /<b>\/backtest\.html<\/b>/.test(n.text));

    const bad = await http('GET', '/login?error=1&next=' + encodeURIComponent('/stats'), { headers: { Accept: HTML_ACCEPT } });
    check('?error=1 → 오류 안내 · next는 /stats 유지', /class="err login-err"/.test(bad.text) && /올바르지 않습니다/.test(bad.text) && /name="next" value="\/stats"/.test(bad.text));

    const evil = await http('GET', '/login?next=' + encodeURIComponent('//evil.com'), { headers: { Accept: HTML_ACCEPT } });
    check('?next=//evil.com → hidden 값은 안전한 기본값(/terminal.html)', /name="next" value="\/terminal\.html"/.test(evil.text) && !/evil\.com/.test(evil.text));

    const xss = await http('GET', '/login?next=' + encodeURIComponent('/screener.html"><script>alert(1)</script>'), { headers: { Accept: HTML_ACCEPT } });
    check('next에 HTML이 섞여도 이스케이프(반사 XSS 없음)', !/<script>alert\(1\)<\/script>/.test(xss.text) && /value="\/screener\.html&quot;&gt;&lt;script&gt;/.test(xss.text), xss.text.slice(0, 0));

    check('로그인 화면이 /terminal-shell.css 와 /terminal-shell.js 를 참조한다(인증 없이 200 확인은 [2])', LOGIN_ASSETS.every(a => r.text.includes(a)), LOGIN_ASSETS);
    for (const a of LOGIN_ASSETS) {
      const ar = await http('GET', a);
      check('로그인 화면 자산 ' + a + ' → 200', ar.status === 200, ar.status);
    }

    const direct = await http('GET', '/login.html', { headers: { Accept: HTML_ACCEPT } });
    check('/login.html 직접 접근 → 302 /login', direct.status === 302 && direct.location === '/login', { s: direct.status, loc: direct.location });
  }

  /* ══════════════ 6. POST /login 쿠키 발급 ══════════════ */

  console.log('\n[6] POST /login — 서명 쿠키 발급·페이지/API 통과');
  let cookieValue = '';
  {
    const r = await http('POST', '/login', { form: { username: USER, password: PASS, next: '/screener.html' } });
    const sc = r.setCookies.find(c => c.startsWith('fp_session='));
    check('올바른 계정 → 302 ' + '/screener.html', r.status === 302 && r.location === '/screener.html', { s: r.status, loc: r.location });
    check('Set-Cookie: fp_session 발급', !!sc, r.setCookies);
    const parts = sc ? sc.split(';').map(s => s.trim()) : [];
    check('쿠키 속성 HttpOnly·Path=/·SameSite=Lax·Max-Age=2592000', parts.includes('HttpOnly') && parts.includes('Path=/') && parts.includes('SameSite=Lax') && parts.includes('Max-Age=2592000'), parts);
    check('HTTP(평문) 요청에는 Secure 미부여', !parts.includes('Secure'), parts);
    cookieValue = (parts[0] || '').slice('fp_session='.length);
    check('토큰 형식 payload.signature (base64url)', /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cookieValue), cookieValue.slice(0, 30));
    let payload = null;
    try { payload = JSON.parse(Buffer.from(cookieValue.split('.')[0], 'base64url').toString('utf8')); } catch {}
    check('페이로드 user=STATS_USER · exp-iat=30일', payload && payload.user === USER && payload.exp - payload.iat === 2592000 && Math.abs(payload.exp - Math.floor(Date.now() / 1000) - 2592000) <= 5, payload);
    check('리다이렉트 응답 본문에 비밀번호·토큰 미노출', !/testpass/.test(r.text) && !r.text.includes(cookieValue), r.text.slice(0, 60));

    // HTTPS 요청(X-Forwarded-Proto: https)에는 Secure 부여
    const https = await http('POST', '/login', { headers: { 'X-Forwarded-Proto': 'https' }, form: { username: USER, password: PASS, next: '/stats' } });
    const sc2 = (https.setCookies.find(c => c.startsWith('fp_session=')) || '').split(';').map(s => s.trim());
    check('HTTPS 요청에는 Secure 부여 · next=/stats', sc2.includes('Secure') && https.status === 302 && https.location === '/stats', { sc: sc2, loc: https.location });

    const cookieHdr = { Cookie: 'fp_session=' + cookieValue };

    // 쿠키로 소유자 페이지·API 통과
    const scr = await http('GET', '/screener.html', { headers: { Accept: HTML_ACCEPT, Cookie: 'fp_session=' + cookieValue } });
    check('쿠키로 /screener.html → 200 HTML', scr.status === 200 && /<title>/.test(scr.text) && scr.text.length > 1000, scr.status);
    for (const p of ['/momentum.html', '/us-momentum.html', '/backtest.html']) {
      const r2 = await http('GET', p, { headers: { Accept: HTML_ACCEPT, Cookie: 'fp_session=' + cookieValue } });
      check('쿠키로 ' + p + ' → 200', r2.status === 200, r2.status);
    }
    for (const p of PROTECTED_PAGES_FOR_COOKIE) {
      const r3 = await http('GET', p, { headers: { Accept: HTML_ACCEPT, Cookie: 'fp_session=' + cookieValue } });
      check('쿠키로 ' + p + ' → 200 HTML (전체 사이트 잠금 후 소유자 통과)', r3.status === 200 && /text\/html/.test(r3.headers.get('content-type') || '') && r3.text.length > 500, r3.status);
    }
    for (const a of LOGIN_ASSETS) {
      const r3 = await http('GET', a, { headers: { Cookie: 'fp_session=' + cookieValue } });
      check('쿠키로 자산 ' + a + ' → 200', r3.status === 200, r3.status);
    }
    const apiWatch = await http('GET', '/api/watchlist?raw=1', { headers: cookieHdr });
    check('쿠키로 /api/watchlist → 200 JSON (잠금 전 공개 API)', apiWatch.status === 200 && apiWatch.json && Array.isArray(apiWatch.json.categories), { s: apiWatch.status, keys: apiWatch.json && Object.keys(apiWatch.json) });
    // 업스트림 호출이 없는 API로 쿠키 인증 통과를 확인한다(/api/screen 은 실제 스크래핑을 하므로 부르지 않는다).
    const api = await http('GET', '/api/backtest/filters', { headers: Object.assign({ Accept: HTML_ACCEPT }, cookieHdr) });
    check('쿠키로 /api/backtest/filters(Accept HTML이어도 API) → 200 JSON', api.status === 200 && !!api.json && !api.headers.get('www-authenticate'), api.status);
    const statsJson = await http('GET', '/api/stats.json', Object.assign({}, { headers: cookieHdr }));
    check('쿠키로 /api/stats.json → 200 JSON', statsJson.status === 200 && statsJson.json && typeof statsJson.json.today === 'string', statsJson.status);
    const statsPage = await http('GET', '/stats', { headers: Object.assign({ Accept: HTML_ACCEPT }, cookieHdr) });
    check('쿠키로 /stats → 200 HTML', statsPage.status === 200 && /방문자 통계/.test(statsPage.text), statsPage.status);

    // 이미 유효한 세션으로 /login 접근 → 안전한 next로 바로 리다이렉트
    const again = await http('GET', '/login?next=' + encodeURIComponent('/backtest.html'), { headers: Object.assign({ Accept: HTML_ACCEPT }, cookieHdr) });
    check('유효 세션으로 GET /login?next=/backtest.html → 302 /backtest.html', again.status === 302 && again.location === '/backtest.html', { s: again.status, loc: again.location });
    const againDefault = await http('GET', '/login', { headers: Object.assign({ Accept: HTML_ACCEPT }, cookieHdr) });
    check('유효 세션으로 GET /login → 302 /terminal.html', againDefault.status === 302 && againDefault.location === '/terminal.html', againDefault.location);
    const againEvil = await http('GET', '/login?next=' + encodeURIComponent('//evil.com'), { headers: Object.assign({ Accept: HTML_ACCEPT }, cookieHdr) });
    check('유효 세션 + next=//evil.com → 302 /terminal.html (오픈 리다이렉트 아님)', againEvil.status === 302 && againEvil.location === '/terminal.html', againEvil.location);

    // 로그인 실패
    const badPw = await http('POST', '/login', { form: { username: USER, password: 'nope', next: '/stats' } });
    check('틀린 비밀번호 → 302 /login?error=1&next=%2Fstats · 쿠키 미발급', badPw.status === 302 && badPw.location === '/login?error=1&next=' + encodeURIComponent('/stats') && badPw.setCookies.length === 0, { s: badPw.status, loc: badPw.location, sc: badPw.setCookies });
    const noBody = await http('POST', '/login', { form: { username: USER, next: '/stats' } });
    check('비밀번호 누락 → 오류 리다이렉트', noBody.status === 302 && /^\/login\?error=1/.test(noBody.location) && noBody.setCookies.length === 0, noBody.location);
    const emptyBody = await http('POST', '/login', { form: { username: '', password: '', next: '/stats' } });
    check('빈 입력 → 오류 리다이렉트 · 쿠키 미발급', emptyBody.status === 302 && /^\/login\?error=1/.test(emptyBody.location) && emptyBody.setCookies.length === 0, emptyBody.location);
  }

  /* ══════════════ 7. 오픈 리다이렉트 차단 ══════════════ */

  console.log('\n[7] 오픈 리다이렉트(next) 차단');
  {
    const evilNexts = ['//evil.com', '//evil.com/screener.html', 'https://evil.com', 'http://evil.com', '\\\\evil.com', '/\\evil.com', 'javascript:alert(1)', 'evil.com', '', '   ', '/login', '/login?next=/stats', '/logout', '/screener.html\r\nSet-Cookie: x=1'];
    for (const nx of evilNexts) {
      const r = await http('POST', '/login', { form: { username: USER, password: PASS, next: nx } });
      const ok = r.status === 302 && r.location === '/terminal.html';
      check('next=' + JSON.stringify(nx) + ' → 302 /terminal.html (차단)', ok, { s: r.status, loc: r.location });
    }
    for (const good of ['/screener.html', '/stats', '/backtest.html?x=1', '/momentum.html']) {
      const r = await http('POST', '/login', { form: { username: USER, password: PASS, next: good } });
      check('안전한 상대 경로 next=' + good + ' → 그대로 이동', r.status === 302 && r.location === good, r.location);
    }
    const noNext = await http('POST', '/login', { form: { username: USER, password: PASS } });
    check('next 없음 → 기본 /terminal.html', noNext.status === 302 && noNext.location === '/terminal.html', noNext.location);
  }

  /* ══════════════ 8. 변조·만료·타 사용자 쿠키 거부 ══════════════ */

  console.log('\n[8] 변조·만료·타 사용자 쿠키 거부');
  {
    const token = cookieValue;
    const [p64, sig] = token.split('.');
    const flip = (s, i) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);

    const cases = [
      ['서명 1글자 변조', p64 + '.' + flip(sig, 0)],
      ['페이로드 1글자 변조', flip(p64, 2) + '.' + sig],
      ['서명 제거', p64 + '.'],
      ['점 없음', p64 + sig],
      ['점 2개', p64 + '.' + sig + '.x'],
      ['임의 문자열', 'not-a-token'],
      ['빈 쿠키', ''],
    ];
    for (const [label, c] of cases) {
      const r = await http('GET', '/api/stats.json', { headers: { Cookie: 'fp_session=' + c } });
      check(label + ' → API 401', r.status === 401, { s: r.status });
      const h = await http('GET', '/screener.html', { headers: { Accept: HTML_ACCEPT, Cookie: 'fp_session=' + c } });
      check(label + ' → HTML 302 /login', h.status === 302 && /^\/login\?next=/.test(h.location), { s: h.status, loc: h.location });
    }

    // 만료(10초 전)·만료 직전(5초 전)은 거부
    const expired = independentToken(USER, -10);
    const exp1 = await http('GET', '/api/stats.json', { headers: { Cookie: 'fp_session=' + expired } });
    check('만료된 서명 쿠키(exp 10초 전) → 401', exp1.status === 401, exp1.status);

    // 같은 규칙으로 만든 유효한 쿠키(별도 서명) → 통과 = 상태를 메모리에 두지 않는 HMAC 검증(재시작에도 유효)
    const valid = independentToken(USER, 3600);
    const ok1 = await http('GET', '/api/stats.json', { headers: { Cookie: 'fp_session=' + valid } });
    check('독립 재현한 유효 서명 쿠키(1시간) → 200 (무상태 검증)', ok1.status === 200, ok1.status);

    // 다른 사용자(user=admin)를 올바른 키로 서명해도 거부
    const otherUser = independentToken('admin', 3600);
    const ou = await http('GET', '/api/stats.json', { headers: { Cookie: 'fp_session=' + otherUser } });
    check('user가 STATS_USER가 아닌 서명 쿠키 → 401', ou.status === 401, ou.status);

    // 다른 비밀번호로 서명한 쿠키 거부 (비밀번호를 바꾸면 기존 쿠키 무효)
    const otherPass = independentToken(USER, 3600, 'old-password');
    const op = await http('GET', '/api/stats.json', { headers: { Cookie: 'fp_session=' + otherPass } });
    check('다른 비밀번호로 서명한 쿠키 → 401', op.status === 401, op.status);

    // 페이로드의 exp를 미래로 바꿔도 서명 불일치로 거부
    const parts = token.split('.');
    const decoded = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    decoded.exp = Math.floor(Date.now() / 1000) + 9999999;
    const forged = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url') + '.' + parts[1];
    const fg = await http('GET', '/api/stats.json', { headers: { Cookie: 'fp_session=' + forged } });
    check('exp를 늘려 서명 불일치 → 401', fg.status === 401, fg.status);
  }

  /* ══════════════ 9. /logout ══════════════ */

  console.log('\n[9] /logout — 쿠키 삭제');
  {
    const r = await http('POST', '/logout', { headers: { Cookie: 'fp_session=' + cookieValue } });
    const sc = (r.setCookies.find(c => c.startsWith('fp_session=')) || '').split(';').map(s => s.trim());
    check('POST /logout → 302 /terminal.html', r.status === 302 && r.location === '/terminal.html', { s: r.status, loc: r.location });
    check('로그아웃 Set-Cookie: fp_session= 비움·Max-Age=0·HttpOnly·Path=/·SameSite=Lax·Expires 과거',
      sc[0] === 'fp_session=' && sc.includes('Max-Age=0') && sc.includes('HttpOnly') && sc.includes('Path=/') && sc.includes('SameSite=Lax') && sc.some(x => /^Expires=Thu, 01 Jan 1970/.test(x)), sc);
    check('로그아웃 응답에는 유효 토큰 재발급 없음', !/fp_session=[A-Za-z0-9_-]{10,}/.test(sc.join(';')), sc);

    const g = await http('GET', '/logout', { headers: { Cookie: 'fp_session=' + cookieValue } });
    const scg = (g.setCookies.find(c => c.startsWith('fp_session=')) || '').split(';').map(s => s.trim());
    check('GET /logout → 302 /terminal.html · Max-Age=0', g.status === 302 && g.location === '/terminal.html' && scg.includes('Max-Age=0'), { s: g.status, loc: g.location, sc: scg });

    const httpsOut = await http('POST', '/logout', { headers: { 'X-Forwarded-Proto': 'https' } });
    const sch = (httpsOut.setCookies.find(c => c.startsWith('fp_session=')) || '').split(';').map(s => s.trim());
    check('HTTPS 로그아웃 쿠키에 Secure 포함', sch.includes('Secure') && sch.includes('Max-Age=0'), sch);

    // 쿠키 삭제를 반영(빈 값)해 다시 요청하면 401/302
    const after = await http('GET', '/api/stats.json', { headers: { Cookie: 'fp_session=' } });
    check('삭제된 쿠키로 API → 401', after.status === 401, after.status);
    const afterHtml = await http('GET', '/screener.html', { headers: { Accept: HTML_ACCEPT, Cookie: 'fp_session=' } });
    check('삭제된 쿠키로 HTML → 302 /login', afterHtml.status === 302 && afterHtml.location === '/login?next=%2Fscreener.html', { s: afterHtml.status, loc: afterHtml.location });
  }

  console.log('\n' + (fail ? fail + '건 실패' : '전부 통과') + ` (${pass}개 확인)`);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('테스트 실행 중 오류:', e);
  process.exit(1);
});
