/**
 * minute-archive.js — 네이버 분봉 장기 누적 저장·병합
 *
 * 네이버 모바일 분봉 API는 최근 약 6거래일(3,755봉)만 돌려주고 그 이전 구간은 빈 배열을 준다.
 * 그래서 주요 종목의 1분봉을 주기적으로 받아 timestamp(날짜+시각) 기준으로 중복 제거·정렬해
 * data/minute-archive/{code}.json 에 누적하고, Upstash Redis(설정돼 있으면)에도 함께 보관한다.
 *
 *  - 저장 단위는 1분봉 원본이다. 서버가 /api/chart/:code?tf=1m..60m 요청 시
 *    누적 아카이브 + 네이버 최신 분봉을 합친 뒤 원하는 주기로 리샘플링한다.
 *  - 용량: 1분봉 1개 ≈ 70~90바이트. 한국 정규장 하루 약 390봉(6시간 30분).
 *    종목당 6거래일 ≈ 2,340봉 ≈ 180KB, 30종목 ≈ 5.4MB. 30거래일 누적이면 약 27MB 수준.
 *    그래서 기본 대상은 watchlist.json 전 종목 + 시가총액 상위 핵심 종목, 최대 30개로 제한한다.
 *
 * 실행:
 *   node minute-archive.js [--codes 005930,000660] [--max 30] [--dir 경로] [--quiet] [--no-remote]
 *
 * Lightsail 크론 예시(보고서 참고):
 *   cd /home/ubuntu/fairprice-proxy && node minute-archive.js --quiet >> /var/log/fp-minute-archive.log 2>&1
 */
'use strict';

const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';
const ARCHIVE_MAX_DEFAULT = 30;
// 관심종목이 여러 섹터(9개 카테고리)로 늘어나도 분봉 누적 대상 30종목이 앞 두 카테고리로만 차지 않도록,
// 관심종목 몫은 섹터별로 번갈아 최대 12개까지만 쓰고 나머지는 시총 상위 핵심 종목으로 채운다.
const ARCHIVE_WATCHLIST_MAX = 12;
const DEFAULT_DAYS = 14; // 달력일 기준 — API 상한(약 6거래일)까지 넉넉히 요청

// watchlist.json 과 겹치지 않는 시가총액 상위 핵심 종목(코스피 대형주 중심)
const CORE_TOP = [
  ['005930', '삼성전자'], ['000660', 'SK하이닉스'], ['373220', 'LG에너지솔루션'],
  ['207940', '삼성바이오로직스'], ['005380', '현대차'], ['000270', '기아'],
  ['035420', 'NAVER'], ['005490', 'POSCO홀딩스'], ['035720', '카카오'],
  ['051910', 'LG화학'], ['006400', '삼성SDI'], ['068270', '셀트리온'],
];

function normCode(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  return /^\d{1,6}$/.test(s) ? s.padStart(6, '0') : s;
}

function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function cleanEnv(raw) {
  if (!raw) return '';
  let v = String(raw).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1).trim();
  return v;
}

/** 아주 작은 .env 로더 — cron 환경에서도 UPSTASH_URL/TOKEN·MINUTE_ARCHIVE_DIR을 읽게 한다(이미 있는 환경변수는 덮지 않음). */
function loadDotEnv(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined && process.env[key] !== '') continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    process.env[key] = val;
  }
}

/* ───────────────────────── 경로 ───────────────────────── */

function archiveDir(dirOverride) {
  if (dirOverride) return dirOverride;
  if (process.env.MINUTE_ARCHIVE_DIR) return process.env.MINUTE_ARCHIVE_DIR;
  const base = process.env.FAIRPRICE_DATA_DIR || path.join(__dirname, 'data');
  return path.join(base, 'minute-archive');
}

function archiveFile(code, dirOverride) {
  return path.join(archiveDir(dirOverride), normCode(code) + '.json');
}

/* ───────────────────────── 봉 정규화 · 병합 ───────────────────────── */

/** 봉 하나를 { date:'YYYY-MM-DD HH:mm', open, high, low, close, volume } 로 정규화한다. 잘못된 봉은 null. */
function normMinuteBar(b) {
  if (!b || typeof b !== 'object') return null;
  const m = String(b.date || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
  const open = toNum(b.open), high = toNum(b.high), low = toNum(b.low), close = toNum(b.close);
  if (open === null || high === null || low === null || close === null) return null;
  const vol = toNum(b.volume);
  return { date, open, high, low, close, volume: vol === null ? 0 : vol };
}

/**
 * 기존 누적 봉 + 새로 받은 봉을 timestamp(분 단위 date 문자열) 기준으로 중복 제거·오름차순 정렬해 합친다.
 * 같은 시각의 봉은 뒤에 넘긴 목록(최신 응답)의 값으로 덮어쓴다 — 장중 마지막 봉의 거래량·종가가 갱신되기 때문이다.
 */
function mergeMinuteBars(existing, incoming) {
  const map = new Map();
  for (const list of [existing, incoming]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const b = normMinuteBar(raw);
      if (!b) continue;
      map.set(b.date, b);
    }
  }
  return Array.from(map.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** 네이버 모바일 분봉 JSON 배열을 정규화 봉으로 바꾼다(서버 parseNaverMinuteBars와 같은 규칙). */
function parseNaverMinuteJson(json) {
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
  return mergeMinuteBars([], out);
}

/* ───────────────────────── 파일 입출력 ───────────────────────── */

function normalizeArchivePayload(raw) {
  if (!raw) return { bars: [], updatedAt: null };
  if (Array.isArray(raw)) return { bars: mergeMinuteBars([], raw), updatedAt: null };
  if (typeof raw === 'object') {
    const bars = Array.isArray(raw.bars) ? mergeMinuteBars([], raw.bars) : [];
    return { bars, updatedAt: raw.updatedAt || null };
  }
  return { bars: [], updatedAt: null };
}

/** data/minute-archive/{code}.json 읽기 — 파일이 없거나 깨졌으면 빈 배열. */
function readArchive(code, dirOverride) {
  const c = normCode(code);
  try {
    const raw = JSON.parse(fs.readFileSync(archiveFile(c, dirOverride), 'utf8'));
    const p = normalizeArchivePayload(raw);
    return { code: c, updatedAt: p.updatedAt, bars: p.bars };
  } catch {
    return { code: c, updatedAt: null, bars: [] };
  }
}

/** 누적 봉을 정렬·정규화해 저장한다(원자적 쓰기: tmp → rename). */
function writeArchive(code, bars, dirOverride, updatedAt) {
  const c = normCode(code);
  const merged = mergeMinuteBars(bars, []);
  const payload = {
    code: c,
    updatedAt: updatedAt || new Date().toISOString(),
    count: merged.length,
    archiveFrom: merged.length ? merged[0].date : null,
    archiveTo: merged.length ? merged[merged.length - 1].date : null,
    bars: merged,
  };
  const file = archiveFile(c, dirOverride);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload));
  fs.renameSync(tmp, file);
  return payload;
}

/* ───────────────────────── Upstash Redis(선택) ───────────────────────── */

function redisConf() {
  const url = cleanEnv(process.env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_URL || '');
  const token = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN || process.env.UPSTASH_TOKEN || '');
  if (!url || !token || !/^https?:\/\//.test(url)) return null;
  const prefix = process.env.MINUTE_ARCHIVE_REDIS_PREFIX || 'fairprice:minute-archive:';
  return { url, token, prefix };
}

async function remoteGet(key, conf, fetchImpl) {
  const impl = fetchImpl || ((...a) => globalThis.fetch(...a));
  const r = await impl(`${conf.url}/${encodeURIComponent('GET')}/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${conf.token}` },
  });
  if (!r.ok) throw new Error(`Upstash ${r.status}`);
  const j = await r.json();
  return j && j.result != null ? j.result : null;
}

async function remoteSet(key, value, conf, fetchImpl) {
  const impl = fetchImpl || ((...a) => globalThis.fetch(...a));
  const r = await impl(`${conf.url}/${encodeURIComponent('SET')}/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${conf.token}`, 'Content-Type': 'text/plain' },
    body: String(value),
  });
  if (!r.ok) throw new Error(`Upstash ${r.status}`);
  return true;
}

async function writeRemoteArchive(code, payloadObj, confOverride, fetchImpl) {
  const conf = confOverride || redisConf();
  if (!conf) return false;
  const c = normCode(code);
  await remoteSet(conf.prefix + c, JSON.stringify(payloadObj), conf, fetchImpl);
  return true;
}

/**
 * 로컬 파일 → (없으면) Upstash Redis 순으로 누적 아카이브를 읽는다.
 * 반환: { code, updatedAt, bars, source:'file'|'redis'|'none' }
 */
async function readArchiveAny(code, opts = {}) {
  const c = normCode(code);
  const local = readArchive(c, opts.dir);
  if (local.bars.length) return { ...local, source: 'file' };
  const conf = opts.redisConf || redisConf();
  if (!conf) return { ...local, source: 'none' };
  try {
    const raw = await remoteGet(conf.prefix + c, conf, opts.fetchImpl);
    if (raw) {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const p = normalizeArchivePayload(parsed);
      if (p.bars.length) return { code: c, updatedAt: p.updatedAt, bars: p.bars, source: 'redis' };
    }
  } catch { /* 원격 장애 시 빈 아카이브로 폴백 */ }
  return { ...local, source: 'none' };
}

/* ───────────────────────── 네이버 분봉 조회 ───────────────────────── */

function kstYmd(d) {
  const t = new Date((d instanceof Date ? d : new Date(d)).getTime() + 9 * 3600000);
  return t.toISOString().slice(0, 10).replace(/-/g, '');
}

async function fetchNaverMinuteRange(code, startDateTime, endDateTime, fetchImpl) {
  const impl = fetchImpl || ((...a) => globalThis.fetch(...a));
  const c = normCode(code);
  const qs = `startDateTime=${startDateTime}&endDateTime=${endDateTime}`;
  const urls = [
    `https://m.stock.naver.com/api/chart/domestic/item/${c}/minute?${qs}`,
    `https://api.stock.naver.com/chart/domestic/item/${c}/minute?${qs}`,
  ];
  let lastErr = null;
  for (const url of urls) {
    try {
      const r = await impl(url, { headers: { 'User-Agent': UA, Referer: 'https://m.stock.naver.com/', Accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status} — naver minute`);
      const txt = await r.text();
      let j;
      try { j = JSON.parse(txt); } catch { throw new Error('분봉 JSON 파싱 실패: ' + txt.slice(0, 80)); }
      const bars = parseNaverMinuteJson(j);
      if (!bars.length) throw new Error('네이버 분봉 응답이 비어 있음');
      return bars;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('분봉 데이터를 가져오지 못했습니다.');
}

/* ───────────────────────── 기본 대상 종목 ───────────────────────── */

function defaultCodes(opts = {}) {
  const watchlistPath = opts.watchlistPath || process.env.WATCHLIST_FILE || path.join(__dirname, 'watchlist.json');
  const max = Math.max(1, Math.floor(Number(opts.max) || ARCHIVE_MAX_DEFAULT));
  const codes = [];
  const seen = new Set();
  const add = (raw) => {
    const c = normCode(raw);
    if (!/^\d{6}$/.test(c) || seen.has(c)) return;
    seen.add(c);
    codes.push(c);
  };
  const wlOrder = [];   // 관심종목을 카테고리별로 번갈아 펼친 순서
  try {
    const wl = JSON.parse(fs.readFileSync(watchlistPath, 'utf8'));
    const cats = ((wl && wl.categories) || [])
      .map(c => (Array.isArray(c && c.stocks) ? c.stocks : []))
      .filter(a => a.length);
    const maxLen = cats.reduce((m, a) => Math.max(m, a.length), 0);
    for (let r = 0; r < maxLen; r++) {
      for (const arr of cats) if (arr[r]) wlOrder.push(arr[r]);
    }
  } catch { /* watchlist를 못 읽으면 핵심 종목만 사용 */ }
  // ① 관심종목 몫(섹터별 라운드로빈 앞 12개) → ② 시총 상위 핵심 종목 → ③ 모자란 자리는 나머지 관심종목
  for (let i = 0; i < Math.min(wlOrder.length, ARCHIVE_WATCHLIST_MAX); i++) add(wlOrder[i] && wlOrder[i].code);
  for (const [c] of CORE_TOP) add(c);
  for (let i = ARCHIVE_WATCHLIST_MAX; i < wlOrder.length && codes.length < max; i++) add(wlOrder[i] && wlOrder[i].code);
  return codes.slice(0, max);
}

/* ───────────────────────── 누적 실행(CLI·테스트 공용) ───────────────────────── */

async function runArchive(opts = {}) {
  const log = opts.log || (() => {});
  const now = opts.now instanceof Date ? opts.now : new Date();
  const max = Math.max(1, Math.floor(Number(opts.max) || ARCHIVE_MAX_DEFAULT));
  const days = Math.max(1, Math.floor(Number(opts.days) || DEFAULT_DAYS));
  const codes = (Array.isArray(opts.codes) && opts.codes.length ? opts.codes : defaultCodes({ watchlistPath: opts.watchlistPath, max }))
    .map(normCode).filter(Boolean);
  const conf = opts.remote === false ? null : (opts.redisConf || redisConf());
  const fetchImpl = opts.fetchImpl || ((...a) => globalThis.fetch(...a));
  const start = kstYmd(new Date(now.getTime() - days * 86400000)) + '0900';
  const end = kstYmd(now) + '2359';

  const results = [];
  for (const code of codes) {
    const existing = readArchive(code, opts.dir);
    try {
      const fresh = await fetchNaverMinuteRange(code, start, end, fetchImpl);
      const merged = mergeMinuteBars(existing.bars, fresh);
      const saved = writeArchive(code, merged, opts.dir, now.toISOString());
      const added = Math.max(0, saved.count - existing.bars.length);
      let remotePushed = false;
      if (conf) {
        try {
          await writeRemoteArchive(code, saved, conf, fetchImpl);
          remotePushed = true;
        } catch (e) {
          log(`[minute-archive] ${code} 원격(Upstash) 저장 실패: ${e.message}`);
        }
      }
      results.push({
        code, fetched: fresh.length, before: existing.bars.length, archived: saved.count, added,
        from: saved.archiveFrom, to: saved.archiveTo, remotePushed,
      });
      log(`[minute-archive] ${code} +${added}봉 → 누적 ${saved.count}봉 (${saved.archiveFrom || '—'} ~ ${saved.archiveTo || '—'})${remotePushed ? ' · Upstash' : ''}`);
    } catch (e) {
      results.push({ code, error: e.message, before: existing.bars.length, archived: existing.bars.length, from: existing.bars.length ? existing.bars[0].date : null });
      log(`[minute-archive] ${code} 실패: ${e.message}`);
    }
  }
  return {
    count: results.length,
    failed: results.filter(r => r.error).length,
    totalBars: results.reduce((s, r) => s + (r.archived || 0), 0),
    results,
  };
}

/* ───────────────────────── CLI ───────────────────────── */

const USAGE = `사용법: node minute-archive.js [옵션]
  --codes 005930,000660   대상 종목 코드(쉼표 구분). 생략 시 watchlist + 시총 상위 핵심 종목(최대 30)
  --max 30                기본 대상 최대 종목 수
  --dir 경로              저장 폴더(기본 data/minute-archive, 환경변수 MINUTE_ARCHIVE_DIR)
  --days 14               요청할 달력일 범위(기본 14 — API 상한 약 6거래일)
  --no-remote             Upstash Redis 업로드 생략(로컬 JSON만 저장)
  --quiet, -q             진행 로그 숨김
  --help, -h              이 도움말`;

function parseArgs(argv) {
  const out = { codes: null, max: ARCHIVE_MAX_DEFAULT, dir: null, days: DEFAULT_DAYS, quiet: false, remote: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const take = () => argv[++i];
    if (a === '--codes') out.codes = String(take() || '').split(',').map(normCode).filter(Boolean);
    else if (a.startsWith('--codes=')) out.codes = a.slice('--codes='.length).split(',').map(normCode).filter(Boolean);
    else if (a === '--max') out.max = Number(take());
    else if (a.startsWith('--max=')) out.max = Number(a.slice('--max='.length));
    else if (a === '--dir') out.dir = take();
    else if (a.startsWith('--dir=')) out.dir = a.slice('--dir='.length);
    else if (a === '--days') out.days = Number(take());
    else if (a.startsWith('--days=')) out.days = Number(a.slice('--days='.length));
    else if (a === '--no-remote') out.remote = false;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

async function main(argv = process.argv.slice(2), overrides = {}) {
  if (!overrides.skipDotEnv) loadDotEnv(path.join(__dirname, '.env'));
  const args = parseArgs(argv);
  if (args.help) { (overrides.log || console.log)(USAGE); return 0; }
  const quiet = overrides.quiet != null ? !!overrides.quiet : args.quiet;
  const log = quiet ? (() => {}) : (overrides.log || ((...a) => console.log(...a)));
  const res = await runArchive({
    codes: args.codes, max: args.max, dir: args.dir, days: args.days, remote: args.remote,
    fetchImpl: overrides.fetchImpl, now: overrides.now, redisConf: overrides.redisConf, log,
  });
  if (!quiet) log(`[minute-archive] 완료 — ${res.count}종목 중 ${res.failed}실패 · 누적 ${res.totalBars}봉`);
  return res.failed === res.count && res.count > 0 ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error('[minute-archive] 오류:', e && e.message ? e.message : e);
    process.exit(1);
  });
}

module.exports = {
  ARCHIVE_MAX_DEFAULT, ARCHIVE_WATCHLIST_MAX, DEFAULT_DAYS, CORE_TOP,
  normCode, normMinuteBar, mergeMinuteBars, parseNaverMinuteJson,
  archiveDir, archiveFile, readArchive, writeArchive,
  redisConf, writeRemoteArchive, readArchiveAny, loadDotEnv,
  fetchNaverMinuteRange, defaultCodes, runArchive, parseArgs, main,
};
