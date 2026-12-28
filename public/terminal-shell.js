/**
 * FairPrice Terminal 공통 셸 — 전체 페이지 터미널 UI 통일
 *
 * 모든 화면(터미널·계산기·관심종목·시뮬레이터·스크리너·모멘텀·미국장·백테스트)이
 * 같은 최상단 바와 지수/장중 스캔 스트립을 쓰도록 한 곳에서 렌더링합니다.
 *
 *  - 최상단 터미널 바: 브랜드 + 전역 11개 탭(현재 페이지 active) + 빠른 종목 검색
 *  - 지수·스캔 스트립: GET /api/market-strip · GET /api/intraday/signals 실값 요약 + ↻ REFRESH
 *  - 검색: 6자리 코드 또는 종목명 → /terminal.html?code=XXXXXX 로 이동
 *  - 가짜 숫자 금지: API 실패/값 없음은 "데이터 없음"으로 표시하고 임의 값으로 채우지 않습니다.
 *
 * 페이지 사용법:
 *   body[data-shell-active="watchlist"] 안에 <div id="shellRoot"></div> 를 두고
 *   페이지 스크립트 앞에서 terminal-shell.js 를 불러오면 됩니다.
 *
 * 터미널(/terminal.html)은 자체 스크립트가 검색·스트립·상태 배지를 직접 갱신하므로
 * data-shell-manual="1" 을 붙여 셸은 마크업만 렌더링합니다(중복 요청 방지).
 * (주석 안에 스크립트 종료 태그 문자열을 두지 않는다 — 인라인 테스트·주입 환경 대비.)
 */
(function () {
  'use strict';

  /* ─────────── 테마 (Apple HIG 라이트 기본 · 다크 전환) ───────────
     선택값은 localStorage fp_theme (light | dark). 기본값 light.
     기존 저장값 glass 는 light 로 자동 정규화한다.
     페이지 깜빡임을 막기 위해 스크립트 초반에 즉시 data-theme 을 적용한다. */
  var THEME_KEY = 'fp_theme';
  var THEME_DEFAULT = 'light';
  var THEME_META = { light: '#F5F5F7', dark: '#000000' };

  function validTheme(t) {
    if (t === 'dark') return 'dark';
    if (t === 'light' || t === 'glass') return 'light';
    return null;
  }
  function readTheme() {
    try { return validTheme(window.localStorage.getItem(THEME_KEY)) || THEME_DEFAULT; }
    catch (e) { return THEME_DEFAULT; }
  }
  function currentTheme() {
    var t = validTheme(document.documentElement.getAttribute('data-theme'));
    return t || readTheme();
  }
  function syncThemeToggle(theme) {
    var dark = theme === 'dark';
    var ico = dark ? '☀' : '☾';
    var lbl = dark ? '라이트' : '다크';
    var aria = dark ? '라이트 모드로 전환' : '다크 모드로 전환';
    var list = document.querySelectorAll('#themeToggle, [data-theme-toggle]');
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      b.setAttribute('aria-label', aria);
      b.setAttribute('title', aria);
      b.setAttribute('aria-pressed', dark ? 'true' : 'false');
      var ic = b.querySelector('.tt-ico');
      var lb = b.querySelector('.tt-lbl');
      if (ic) ic.textContent = ico;
      if (lb) lb.textContent = lbl;
    }
  }
  function applyTheme(theme, opts) {
    theme = validTheme(theme) || THEME_DEFAULT;
    document.documentElement.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_META[theme]);
    syncThemeToggle(theme);
    if (opts && opts.persist) {
      try { window.localStorage.setItem(THEME_KEY, theme); } catch (e) { /* 저장 불가 환경 무시 */ }
    }
    if (opts && opts.notify) {
      try { window.dispatchEvent(new CustomEvent('fp-theme-change', { detail: { theme: theme } })); } catch (e) { /* old browsers */ }
    }
    return theme;
  }
  function toggleTheme() {
    var next = currentTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next, { persist: true, notify: true });
    return next;
  }
  function themeToggleHtml() {
    var dark = currentTheme() === 'dark';
    return '<button class="theme-toggle" id="themeToggle" type="button" data-theme-toggle="1" ' +
      'aria-label="' + (dark ? '라이트 모드로 전환' : '다크 모드로 전환') + '" ' +
      'title="' + (dark ? '라이트 모드로 전환' : '다크 모드로 전환') + '" ' +
      'aria-pressed="' + (dark ? 'true' : 'false') + '">' +
      '<span class="tt-ico" aria-hidden="true">' + (dark ? '☀' : '☾') + '</span>' +
      '<span class="tt-lbl">' + (dark ? '라이트' : '다크') + '</span></button>';
  }
  function initTheme() {
    try {
      var saved = window.localStorage.getItem(THEME_KEY);
      if (saved === 'glass') window.localStorage.setItem(THEME_KEY, 'light');
    } catch (e) { /* 저장 불가 환경 무시 */ }
    applyTheme(readTheme(), { persist: false, notify: false });
    document.addEventListener('click', function (e) {
      var t = (e.target && e.target.closest) ? e.target.closest('#themeToggle, [data-theme-toggle]') : null;
      if (t) { e.preventDefault(); toggleTheme(); }
    });
    window.addEventListener('storage', function (e) {
      if (e && e.key === THEME_KEY) applyTheme(validTheme(e.newValue) || THEME_DEFAULT, { persist: false, notify: true });
    });
  }
  initTheme();

  var TABS = [
    { key: 'terminal',   href: 'terminal.html',   label: '터미널' },
    { key: 'optimal',    href: 'optimal.html',    label: '종합' },
    { key: 'jelly',      href: 'jelly.html',      label: '젤리' },
    { key: 'dual-momentum', href: 'dual-momentum.html', label: '듀얼모멘텀' },
    { key: 'calculator', href: 'index.html',      label: '계산기' },
    { key: 'watchlist',  href: 'watchlist.html',  label: '관심종목' },
    { key: 'simulator',  href: 'simulator.html',  label: '시뮬레이터' },
    { key: 'screener',   href: 'screener.html',   label: '저평가',    owner: true },
    { key: 'momentum',   href: 'momentum.html',   label: '모멘텀',    owner: true },
    { key: 'us-momentum', href: 'us-momentum.html', label: '미국장',  owner: true },
    { key: 'backtest',   href: 'backtest.html',   label: '백테스트',  owner: true }
  ];

  /* ─────────── 전역 탭 순서·숨기기 (localStorage fp_nav_prefs) ───────────
     { order: [탭 key...], hidden: [탭 key...] }
     · order에 없는 새 탭은 자동으로 끝에 붙는다.
     · 표시 탭이 0개가 되지 않도록 최소 1개 표시를 강제한다. */
  var NAV_PREFS_KEY = 'fp_nav_prefs';
  var OWNER_BADGE = '<span class="own">소유자</span>';

  function defaultNavPrefs() {
    return { order: TABS.map(function (t) { return t.key; }), hidden: [] };
  }
  function normalizeNavPrefs(raw) {
    var keys = TABS.map(function (t) { return t.key; });
    var order = [];
    var srcOrder = raw && Array.isArray(raw.order) ? raw.order : [];
    for (var i = 0; i < srcOrder.length; i++) {
      var k = String(srcOrder[i]);
      if (keys.indexOf(k) >= 0 && order.indexOf(k) < 0) order.push(k);
    }
    for (var j = 0; j < keys.length; j++) {
      if (order.indexOf(keys[j]) < 0) order.push(keys[j]);   // 추후 추가된 새 탭 자동 편입
    }
    var hidden = [];
    var srcHidden = raw && Array.isArray(raw.hidden) ? raw.hidden : [];
    for (var h = 0; h < srcHidden.length; h++) {
      var hk = String(srcHidden[h]);
      if (keys.indexOf(hk) >= 0 && hidden.indexOf(hk) < 0) hidden.push(hk);
    }
    if (hidden.length >= keys.length) hidden = [];           // 최소 1개는 표시
    return { order: order, hidden: hidden };
  }
  function readNavPrefs() {
    try {
      var raw = window.localStorage.getItem(NAV_PREFS_KEY);
      if (!raw) return defaultNavPrefs();
      return normalizeNavPrefs(JSON.parse(raw));
    } catch (e) { return defaultNavPrefs(); }
  }
  function writeNavPrefs(prefs) {
    var norm = normalizeNavPrefs(prefs);
    try { window.localStorage.setItem(NAV_PREFS_KEY, JSON.stringify(norm)); } catch (e) { /* 저장 불가 환경 무시 */ }
    return norm;
  }
  function clearNavPrefs() {
    try { window.localStorage.removeItem(NAV_PREFS_KEY); } catch (e) { /* 무시 */ }
    return defaultNavPrefs();
  }
  function visibleNavTabs(prefs) {
    var byKey = {};
    for (var i = 0; i < TABS.length; i++) byKey[TABS[i].key] = TABS[i];
    var out = [];
    for (var j = 0; j < prefs.order.length; j++) {
      var t = byKey[prefs.order[j]];
      if (t && prefs.hidden.indexOf(t.key) < 0) out.push(t);
    }
    return out.length ? out : TABS.slice();
  }
  function activeShellKey() {
    return stripEscape((document.body && document.body.getAttribute('data-shell-active')) || '');
  }

  var S = {
    manual: false,
    strip: null,
    stripErr: null,
    signals: null,
    sigErr: null,
    loading: true,
    timer: null,
    searchSeq: 0,
    searchTimer: null,
    listeners: []
  };
  var navSheet = { draft: null, lastFocus: null, wired: false };

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }
  function fmt(v, d) {
    var n = num(v);
    if (n === null) return '—';
    d = d || 0;
    return n.toLocaleString('ko-KR', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtSigned(v, d, suffix) {
    var n = num(v);
    if (n === null) return '—';
    d = (d === undefined) ? 2 : d;
    return (n > 0 ? '+' : '') + n.toFixed(d) + (suffix || '');
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  function kstDateStr(ms) {
    var d = new Date(ms + 9 * 3600000);
    return d.toISOString().slice(0, 10);
  }
  function errMsg(e) { return e && e.message ? e.message : String(e || '알 수 없는 오류'); }
  function fetchJson(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      return r.text().then(function (t) {
        var j = null;
        try { j = JSON.parse(t); } catch (e) {}
        if (!r.ok) throw new Error((j && j.error) ? j.error : ('HTTP ' + r.status));
        if (j === null) throw new Error('JSON 응답이 아닙니다');
        return j;
      });
    });
  }

  /* ─────────── 마크업 렌더링 ─────────── */
  function navHtml(active) {
    var tabs = visibleNavTabs(readNavPrefs());
    var links = tabs.map(function (t) {
      var on = t.key === active;
      return '<a href="' + t.href + '"' + (on ? ' class="on" aria-current="page"' : '') +
        (t.owner ? ' title="소유자 인증 필요"' : '') + '>' + esc(t.label) +
        (t.owner ? OWNER_BADGE : '') + '</a>';
    }).join('');
    return links +
      '<button type="button" class="navtabs-btn" id="navSettingsBtn" aria-label="탭 순서·숨김 설정" title="탭 순서·숨김 설정" aria-haspopup="dialog">' +
        '<span class="nt-ic" aria-hidden="true">⚙</span> 탭</button>';
  }

  function topbarHtml(active) {
    return '' +
      '<header class="topbar">' +
        '<a class="brand" href="terminal.html" aria-label="FairPrice Terminal 홈">' +
          '<span class="logo">FP</span>' +
          '<span class="brandtxt"><b>FairPrice Terminal</b><small>KR EQUITY INTELL · S-RIM</small></span>' +
        '</a>' +
        '<nav class="vnav" aria-label="전역 뷰">' + navHtml(active) + '</nav>' +
        '<form class="search" id="searchForm" autocomplete="off" role="search">' +
          '<span class="sic">⌕</span>' +
          '<input id="searchInput" type="search" placeholder="종목명·ETF·6자리 코드" aria-label="종목 검색" enterkeyhint="search">' +
          '<button type="submit">GO</button>' +
          '<div class="suggest" id="suggest" hidden></div>' +
        '</form>' +
        '<div class="status" id="statusBox">' +
          '<span class="badge" id="dataBadge">…</span>' +
          '<span class="statustime" id="dataTime">–</span>' +
          themeToggleHtml() +
        '</div>' +
      '</header>';
  }

  function stripHtml() {
    return '' +
      '<div class="ticker-strip" aria-label="지수 및 장중 스캔 요약">' +
        '<div class="tickwrap" id="tickIdx"><span class="tick"><span class="mut">지수 불러오는 중…</span></span></div>' +
        '<div class="tickwrap" id="tickSummary"><span class="tick"><span class="mut">장중 스캔 요약 불러오는 중…</span></span></div>' +
        '<span class="stripgap"></span>' +
        '<button class="refresh" id="btnRefresh" type="button" title="전체 새로고침 (서버 캐시 5~10분)">↻ REFRESH</button>' +
      '</div>' +
      '<div id="errBanner" class="errbanner" hidden></div>';
  }

  function renderChrome() {
    var root = $('shellRoot');
    if (!root) return false;
    var active = (document.body && document.body.getAttribute('data-shell-active')) || '';
    root.innerHTML = topbarHtml(stripEscape(active)) + stripHtml();
    syncThemeToggle(currentTheme());
    return true;
  }
  // active 는 페이지가 지정한 고정 문자열이지만, 속성 값을 그대로 넣기 전에 한 번 거른다.
  function stripEscape(s) { return String(s || '').replace(/[^a-z0-9_-]/gi, ''); }
  /** 탭 설정을 적용한 뒤 상단 내비게이션(.vnav)만 다시 그린다 — 검색·테마 등 다른 핸들러는 유지. */
  function refreshNavDom() {
    var vnav = document.querySelector('.topbar .vnav');
    if (!vnav) return;
    vnav.innerHTML = navHtml(activeShellKey());
  }

  /* ─────────── ⚙ 탭 설정 모달(모바일 ≤600px 바텀시트) ─────────── */
  function navSheetEl() {
    var el = $('navSheetBackdrop');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'navSheetBackdrop';
    el.className = 'navsheet-backdrop';
    el.hidden = true;
    el.innerHTML = '' +
      '<div class="navsheet" role="dialog" aria-modal="true" aria-labelledby="navSheetTitle">' +
        '<div class="navsheet-head">' +
          '<div><h2 id="navSheetTitle">탭 순서 · 숨김</h2>' +
          '<p>↑↓로 순서를 바꾸고, 숨길 탭은 스위치를 끄세요. 모든 화면에 함께 적용됩니다.</p></div>' +
          '<button type="button" class="navsheet-close" id="navSheetClose" aria-label="닫기">✕</button>' +
        '</div>' +
        '<div class="navsheet-list" id="navSheetList"></div>' +
        '<div class="navsheet-msg" id="navSheetMsg" role="status" aria-live="polite"></div>' +
        '<div class="navsheet-foot">' +
          '<button type="button" class="navsheet-reset" id="navSheetReset">기본값 초기화</button>' +
          '<button type="button" class="navsheet-apply" id="navSheetApply">적용</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(el);
    return el;
  }

  function renderNavSheetList() {
    var list = $('navSheetList');
    var draft = navSheet.draft;
    if (!list || !draft) return;
    var active = activeShellKey();
    var byKey = {};
    for (var i = 0; i < TABS.length; i++) byKey[TABS[i].key] = TABS[i];
    var visibleCount = 0;
    for (var v = 0; v < draft.order.length; v++) {
      if (draft.hidden.indexOf(draft.order[v]) < 0) visibleCount++;
    }
    list.innerHTML = draft.order.map(function (k, idx) {
      var t = byKey[k];
      if (!t) return '';
      var hidden = draft.hidden.indexOf(k) >= 0;
      var isCur = k === active;
      var lastVisible = !hidden && visibleCount <= 1;
      return '<div class="navsheet-row' + (isCur ? ' current' : '') + (hidden ? ' ishidden' : '') + '" data-key="' + esc(k) + '">' +
        '<div class="navsheet-name"><span class="ns-lbl">' + esc(t.label) + '</span>' +
          (t.owner ? OWNER_BADGE : '') +
          (isCur ? '<span class="cur">현재 화면</span>' : '') +
        '</div>' +
        '<div class="navsheet-move">' +
          '<button type="button" data-nav-move="-1" data-key="' + esc(k) + '" aria-label="' + esc(t.label) + ' 위로 이동"' + (idx === 0 ? ' disabled' : '') + '>↑</button>' +
          '<button type="button" data-nav-move="1" data-key="' + esc(k) + '" aria-label="' + esc(t.label) + ' 아래로 이동"' + (idx === draft.order.length - 1 ? ' disabled' : '') + '>↓</button>' +
        '</div>' +
        '<button type="button" class="navsheet-toggle" role="switch" aria-checked="' + (hidden ? 'false' : 'true') + '" aria-label="' + esc(t.label) + ' 보이기" data-nav-hide="' + esc(k) + '"' +
          (lastVisible ? ' disabled title="최소 1개 탭은 표시해야 합니다"' : '') + '></button>' +
      '</div>';
    }).join('');
    var msg = $('navSheetMsg');
    if (msg) {
      var activeLabel = byKey[active] ? byKey[active].label : active;
      var text = '';
      if (active && draft.hidden.indexOf(active) >= 0) {
        text += '지금 보고 있는 「' + activeLabel + '」 탭이 숨겨집니다. 적용하면 상단 탭에서 사라집니다.';
      }
      if (visibleCount <= 1) text += (text ? ' ' : '') + '최소 1개 탭은 항상 표시됩니다.';
      msg.textContent = text;
      msg.className = 'navsheet-msg' + (text ? '' : ' mut');
    }
  }

  function openNavSheet() {
    navSheet.draft = JSON.parse(JSON.stringify(readNavPrefs()));
    navSheet.lastFocus = document.activeElement;
    var el = navSheetEl();
    el.hidden = false;
    document.body.classList.add('navsheet-open');
    renderNavSheetList();
    var closeBtn = $('navSheetClose');
    if (closeBtn && closeBtn.focus) { try { closeBtn.focus(); } catch (e) { /* 무시 */ } }
  }
  function closeNavSheet() {
    var el = $('navSheetBackdrop');
    if (el) el.hidden = true;
    document.body.classList.remove('navsheet-open');
    navSheet.draft = null;
    if (navSheet.lastFocus && navSheet.lastFocus.focus) { try { navSheet.lastFocus.focus(); } catch (e) { /* 무시 */ } }
    navSheet.lastFocus = null;
  }
  function applyNavSheet() {
    var norm = writeNavPrefs(navSheet.draft || defaultNavPrefs());
    closeNavSheet();
    refreshNavDom();
    try { window.dispatchEvent(new CustomEvent('fp-nav-change', { detail: norm })); } catch (e) { /* old browsers */ }
  }

  function wireNav() {
    if (navSheet.wired) return;
    navSheet.wired = true;
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#navSettingsBtn')) { e.preventDefault(); openNavSheet(); return; }
      var backdrop = $('navSheetBackdrop');
      if (!backdrop || backdrop.hidden) return;
      if (t === backdrop || t.closest('#navSheetClose')) { e.preventDefault(); closeNavSheet(); return; }
      if (t.closest('#navSheetReset')) {
        e.preventDefault();
        navSheet.draft = defaultNavPrefs();
        renderNavSheetList();
        var msg = $('navSheetMsg');
        if (msg) { msg.textContent = '기본값으로 되돌렸습니다. 「적용」을 누르면 저장됩니다.'; msg.className = 'navsheet-msg'; }
        return;
      }
      if (t.closest('#navSheetApply')) { e.preventDefault(); applyNavSheet(); return; }
      var mv = t.closest('[data-nav-move]');
      if (mv && navSheet.draft) {
        var mk = mv.getAttribute('data-key');
        var dir = Number(mv.getAttribute('data-nav-move'));
        var i = navSheet.draft.order.indexOf(mk);
        var j = i + dir;
        if (i >= 0 && j >= 0 && j < navSheet.draft.order.length) {
          var tmp = navSheet.draft.order[i];
          navSheet.draft.order[i] = navSheet.draft.order[j];
          navSheet.draft.order[j] = tmp;
          renderNavSheetList();
        }
        return;
      }
      var hb = t.closest('[data-nav-hide]');
      if (hb && navSheet.draft) {
        var hk = hb.getAttribute('data-nav-hide');
        var hi = navSheet.draft.hidden.indexOf(hk);
        if (hi >= 0) navSheet.draft.hidden.splice(hi, 1);
        else {
          var shown = navSheet.draft.order.filter(function (k) { return navSheet.draft.hidden.indexOf(k) < 0; }).length;
          if (shown <= 1) return;   // 최소 1개 표시 강제
          navSheet.draft.hidden.push(hk);
        }
        renderNavSheetList();
        return;
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        var backdrop = $('navSheetBackdrop');
        if (backdrop && !backdrop.hidden) { e.preventDefault(); closeNavSheet(); }
      }
    });
    window.addEventListener('storage', function (e) {
      if (e && e.key === NAV_PREFS_KEY) refreshNavDom();
    });
  }

  /* ─────────── 상태 배지 ─────────── */
  function computeDataStatus() {
    if (S.loading) return { key: 'WAIT', label: '…', note: '데이터 불러오는 중' };
    if (!S.strip && !S.signals) {
      return { key: 'ERR', label: 'ERROR', note: [S.sigErr, S.stripErr].filter(Boolean).join(' · ') || '지수·장중 신호 API 응답 없음' };
    }
    var sig = S.signals;
    if (!sig || sig.available !== true) {
      return {
        key: 'DELAY', label: 'DELAYED',
        note: sig ? '장중 스캔 기록 없음 — 공개 시세·재무 데이터만 표시' : ('장중 신호 API — ' + (S.sigErr || '응답 없음'))
      };
    }
    var ts = Date.parse(sig.updatedAt || '');
    if (!isFinite(ts)) return { key: 'DELAY', label: 'DELAYED', note: '장중 스캔 시각을 읽을 수 없음' };
    var ageMin = (Date.now() - ts) / 60000;
    var today = kstDateStr(Date.now());
    if (kstDateStr(ts) === today && ageMin >= -1 && ageMin <= 15) {
      return { key: 'LIVE', label: 'LIVE', note: '장중 스캔 ' + Math.round(Math.max(0, ageMin)) + '분 전 수신', ageMin: ageMin };
    }
    if (ageMin < -1) {
      return { key: 'CACHED', label: 'CACHED', note: '스캔 시각이 현재 시각보다 미래입니다 — 서버·기기 시계를 확인하십시오', ageMin: ageMin };
    }
    return { key: 'CACHED', label: 'CACHED', note: '마지막 장중 스캔 스냅샷 (' + fmtTime(sig.updatedAt) + ') — 실시간 호가 아님', ageMin: ageMin };
  }

  function renderTopStatus() {
    var b = $('dataBadge'); if (!b) return;
    var t = $('dataTime');
    var st = computeDataStatus();
    b.className = 'badge ' + (st.key === 'LIVE' ? 'b-live' : st.key === 'CACHED' ? 'b-cached' : st.key === 'DELAY' ? 'b-delay' : st.key === 'WAIT' ? '' : 'b-err');
    b.textContent = st.label;
    b.title = st.note;
    if (t) {
      var times = [
        S.signals && S.signals.updatedAt,
        S.strip && S.strip.fetchedAt
      ].filter(Boolean).map(function (x) { return Date.parse(x); }).filter(isFinite);
      var latest = times.length ? Math.max.apply(null, times) : null;
      t.textContent = latest ? fmtTime(new Date(latest).toISOString()) : '갱신 시각 없음';
    }
  }

  /* ─────────── 지수·스캔 스트립 ─────────── */
  function renderTickerStrip() {
    var idxEl = $('tickIdx');
    var sumEl = $('tickSummary');
    if (!idxEl || !sumEl) return;

    var inds = (S.strip && S.strip.indices) || [];
    if (S.loading && !S.strip) {
      idxEl.innerHTML = '<span class="tick"><span class="mut">지수 불러오는 중…</span></span>';
    } else if (!S.strip || !inds.length) {
      idxEl.innerHTML = '<span class="tick"><b>KOSPI</b> <span class="mut">데이터 없음</span></span>' +
        '<span class="tick"><b>KOSDAQ</b> <span class="mut">데이터 없음</span></span>';
    } else {
      idxEl.innerHTML = inds.map(function (ix) {
        if (!ix || ix.ok === false) {
          return '<span class="tick"><b>' + esc((ix && (ix.name || ix.code)) || '지수') + '</b> <span class="mut">데이터 없음</span></span>';
        }
        var c = num(ix.changePct);
        var cls = c === null ? '' : (c > 0 ? 'kr-up' : (c < 0 ? 'kr-down' : 'kr-flat'));
        var mkt = '';
        if (ix.marketStatus) {
          var ims = String(ix.marketStatus).toUpperCase();
          var ml = (ims === 'OPEN' || ims === 'TRADING') ? '장중' : (ims === 'CLOSE' ? '장마감' : (ims === 'PREOPEN' ? '장전' : (ims === 'AFTER' ? '시간외' : String(ix.marketStatus))));
          mkt = '<em class="mkt">' + esc(ml) + '</em>';
        }
        return '<span class="tick"><b>' + esc(ix.name || ix.code) + '</b>' +
          '<span class="num">' + fmt(ix.value, 2) + '</span>' +
          '<span class="num ' + cls + '">' + (ix.change === null || ix.change === undefined ? '' : fmtSigned(ix.change, 2)) +
          (c === null ? '' : ' (' + fmtSigned(c, 2, '%') + ')') + '</span>' + mkt + '</span>';
      }).join('');
    }

    var sm = S.signals && S.signals.summary;
    if (S.loading && !S.signals) {
      sumEl.innerHTML = '<span class="tick"><span class="mut">장중 스캔 요약 불러오는 중…</span></span>';
    } else if (!S.signals || S.signals.available !== true || !sm) {
      sumEl.innerHTML = '<span class="tick"><span class="mut">스캔 데이터 없음</span></span>';
    } else {
      sumEl.innerHTML = [
        ['스캔 종목', fmt(sm.stocksTotal), ''],
        ['저평가', fmt(sm.undervaluedCount), 'g'],
        ['신규 진입', fmt(sm.newlyEnteredCount), 'cyan'],
        ['적정가 도달', fmt(sm.reachedFairCount), 'r']
      ].map(function (a) {
        return '<span class="tick"><span class="mut">' + a[0] + '</span> <b class="num ' + a[2] + '">' + a[1] + '</b></span>';
      }).join('');
    }
  }

  function showErrBanner(msg) {
    var b = $('errBanner'); if (!b) return;
    if (!msg) { b.hidden = true; b.textContent = ''; return; }
    b.hidden = false;
    b.textContent = '⚠ ' + msg;
  }

  function pull() {
    return Promise.allSettled([
      fetchJson('api/market-strip'),
      fetchJson('api/intraday/signals')
    ]).then(function (res) {
      if (res[0].status === 'fulfilled') { S.strip = res[0].value; S.stripErr = null; }
      else { S.stripErr = errMsg(res[0].reason); }
      if (res[1].status === 'fulfilled') { S.signals = res[1].value; S.sigErr = null; }
      else { S.sigErr = errMsg(res[1].reason); }
      S.loading = false;
      var errs = [];
      if (S.stripErr) errs.push('지수 API — ' + S.stripErr);
      if (S.sigErr) errs.push('장중 신호 API — ' + S.sigErr);
      showErrBanner(errs.join(' · '));
      renderTopStatus();
      renderTickerStrip();
      return { strip: S.strip, signals: S.signals };
    });
  }

  /* ─────────── 빠른 종목 검색 ─────────── */
  function hideSuggest() { var s = $('suggest'); if (s) s.hidden = true; }
  function renderSuggest(list, msg) {
    var el = $('suggest'); if (!el) return;
    if (msg) { el.innerHTML = '<div class="sitem mut">' + esc(msg) + '</div>'; el.hidden = false; return; }
    if (!list || !list.length) { el.innerHTML = '<div class="sitem mut">검색 결과 없음</div>'; el.hidden = false; return; }
    el.innerHTML = list.map(function (x) {
      var badge = x.typeLabel ? '<em class="stype">' + esc(x.typeLabel) + '</em>' : '';
      return '<button type="button" class="sitem" data-code="' + esc(x.code) + '" data-name="' + esc(x.name) + '">' +
        '<b>' + esc(x.name) + '</b><span class="num">' + esc(x.code) + '</span>' + badge + '</button>';
    }).join('');
    el.hidden = false;
  }
  /* 6자리 코드 직접 입력인지 — 숫자 6자리, 또는 숫자를 포함한 영숫자 6자리(0162Z0 등 신형 ETF). */
  function isCodeInput(q) {
    return /^\d{6}$/.test(q) || (/^[0-9A-Za-z]{6}$/.test(q) && /\d/.test(q));
  }
  function goTerminal(code, name) {
    var c = String(code || '').trim().toUpperCase();
    if (!/^[0-9A-Z]{6}$/.test(c)) return false;
    var url = 'terminal.html?code=' + encodeURIComponent(c);
    if (name) url += '&name=' + encodeURIComponent(name);
    window.location.href = url;
    return true;
  }
  function runSearch(q, autoPick) {
    var my = ++S.searchSeq;
    return fetchJson('api/search?q=' + encodeURIComponent(q)).then(function (list) {
      if (my !== S.searchSeq) return;
      list = Array.isArray(list) ? list.filter(function (x) { return x && /^[0-9A-Z]{6}$/.test(String(x.code || '').toUpperCase()); }) : [];
      if (autoPick) {
        if (list.length) { hideSuggest(); goTerminal(list[0].code, list[0].name); }
        else renderSuggest([], '검색 결과 없음');
      } else {
        renderSuggest(list);
      }
    }).catch(function (e) {
      if (my !== S.searchSeq) return;
      renderSuggest(null, '검색 오류: ' + errMsg(e));
    });
  }

  function wireEvents() {
    var form = $('searchForm');
    var input = $('searchInput');
    if (form && input) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        clearTimeout(S.searchTimer);
        var q = input.value.trim();
        if (!q) return;
        if (isCodeInput(q)) { hideSuggest(); goTerminal(q, ''); return; }
        runSearch(q, true);
      });
      input.addEventListener('input', function () {
        var q = this.value.trim();
        clearTimeout(S.searchTimer);
        if (!q || isCodeInput(q)) { hideSuggest(); return; }
        S.searchTimer = setTimeout(function () { S.searchSeq++; runSearch(q, false); }, 260);
      });
      input.addEventListener('keydown', function (e) { if (e.key === 'Escape') hideSuggest(); });
      document.addEventListener('click', function (e) {
        var t = e.target && e.target.closest ? e.target.closest('#suggest .sitem[data-code]') : null;
        if (t) { hideSuggest(); goTerminal(t.getAttribute('data-code'), t.getAttribute('data-name')); return; }
        if (!e.target.closest || !e.target.closest('#searchForm')) hideSuggest();
      });
    }

    var btn = $('btnRefresh');
    if (btn) {
      btn.addEventListener('click', function () {
        if (btn.classList.contains('busy')) return;
        btn.classList.add('busy');
        pull().then(function () {
          btn.classList.remove('busy');
          try { window.dispatchEvent(new CustomEvent('terminal-shell:refresh')); } catch (e) { /* old browsers */ }
        });
      });
    }
  }

  /* ─────────── 초기화 ─────────── */
  function init() {
    if (!renderChrome()) return false;
    wireNav();
    var body = document.body;
    S.manual = !!(body && body.getAttribute('data-shell-manual') === '1');
    if (S.manual) {
      // 터미널 페이지: 자체 스크립트가 검색·스트립·상태 배지를 갱신한다.
      return true;
    }
    wireEvents();
    pull();
    if (S.timer) clearInterval(S.timer);
    S.timer = setInterval(function () { pull(); }, 60000);
    return true;
  }

  var api = {
    init: init,
    refresh: pull,
    state: S,
    tabs: TABS,
    theme: {
      get: currentTheme,
      set: function (t) { return applyTheme(t, { persist: true, notify: true }); },
      toggle: toggleTheme
    },
    nav: {
      getPrefs: readNavPrefs,
      setPrefs: function (p) { var n = writeNavPrefs(p); refreshNavDom(); return n; },
      reset: function () { var n = clearNavPrefs(); refreshNavDom(); return n; },
      open: openNavSheet,
      close: closeNavSheet
    },
    version: '2026-12-21a'
  };
  window.FairPriceShell = api;

  if (document.readyState === 'loading') {
    // 셸 스크립트가 head에 있더라도 본문이 준비되면 바로 렌더링한다.
    if ($('shellRoot')) init();
    else document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
