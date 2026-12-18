/**
 * Upstash 환경변수 fallback 테스트
 *
 * Render에는 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN 대신
 * UPSTASH_URL / UPSTASH_TOKEN 이름으로 설정돼 있을 수 있다.
 * server.js가 두 이름을 모두 읽되, 둘 다 있으면 UPSTASH_REDIS_REST_*를 우선하는지 확인한다.
 *
 * server.js는 require 시점에 환경변수를 읽고 listen까지 하므로,
 * 시나리오마다 자식 프로세스로 새로 require해서 검증한다.
 */
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const CHILD = `
const calls = [];
global.fetch = async (url) => {
  calls.push(String(url));
  return { ok: true, json: async () => ({ result: 1 }) };
};
const s = require('./server.js');
(async () => {
  let persisted = false, err = null;
  try {
    await s.recordVisit({ headers: { 'user-agent': 'Mozilla/5.0 fallback-test' }, ip: '127.0.0.1' });
    const st = await s.getStats(1);
    persisted = st.persisted === true;
  } catch (e) { err = e.message; }
  process.stdout.write('__RESULT__' + JSON.stringify({ hasRedis: s.hasRedis(), persisted, err, calls }));
  process.exit(0);
})();
`;

function runChild(envOverrides) {
  const env = { ...process.env, PORT: '0' };
  for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'UPSTASH_URL', 'UPSTASH_TOKEN']) delete env[k];
  Object.assign(env, envOverrides);
  const r = spawnSync(process.execPath, ['-e', CHILD], { cwd: __dirname, env, encoding: 'utf8', timeout: 20000 });
  const line = (r.stdout || '').split('\n').find(l => l.startsWith('__RESULT__'));
  if (!line) return { parseError: true, stdout: r.stdout, stderr: r.stderr, status: r.status };
  return JSON.parse(line.slice('__RESULT__'.length));
}

let fail = 0;
function check(name, cond, detail) {
  if (!cond) { fail++; console.log('  FAIL  ' + name + '  ' + JSON.stringify(detail)); }
  else console.log('  OK    ' + name);
}

// 1) UPSTASH_REDIS_REST_* 없이 UPSTASH_URL / UPSTASH_TOKEN 만 있는 Render 실제 상황
{
  const out = runChild({ UPSTASH_URL: 'https://fallback-upstash.example.com', UPSTASH_TOKEN: 'fallback-token' });
  check('UPSTASH_URL/TOKEN만 있어도 hasRedis()=true', out.hasRedis === true, out);
  check('UPSTASH_URL/TOKEN만 있어도 Redis에 영구 저장됨(persisted=true)', out.persisted === true && !out.err, out);
  check('요청이 UPSTASH_URL 주소로 나감', Array.isArray(out.calls) && out.calls.length > 0 && out.calls.every(u => u.startsWith('https://fallback-upstash.example.com/')), out.calls);
}

// 2) 둘 다 있으면 UPSTASH_REDIS_REST_* 우선
{
  const out = runChild({
    UPSTASH_REDIS_REST_URL: 'https://rest-upstash.example.com', UPSTASH_REDIS_REST_TOKEN: 'rest-token',
    UPSTASH_URL: 'https://fallback-upstash.example.com', UPSTASH_TOKEN: 'fallback-token',
  });
  check('둘 다 있으면 REST 이름이 우선함', out.hasRedis === true && out.calls.length > 0 && out.calls.every(u => u.startsWith('https://rest-upstash.example.com/')), out.calls);
}

// 3) fallback 값에 공백·따옴표가 섞여 있어도 정리해서 읽음
{
  const out = runChild({ UPSTASH_URL: '  "https://quoted-upstash.example.com"  ', UPSTASH_TOKEN: " 'quoted-token' " });
  check('fallback 값의 공백·따옴표를 벗겨냄', out.hasRedis === true && out.persisted === true && out.calls.every(u => u.startsWith('https://quoted-upstash.example.com/')), out);
}

// 4) UPSTASH_URL만 있고 토큰이 없으면 Redis 없음으로 처리
{
  const out = runChild({ UPSTASH_URL: 'https://fallback-upstash.example.com' });
  check('토큰 없이 URL만 있으면 hasRedis()=false', out.hasRedis === false && out.persisted === false, out);
}

console.log('\n' + (fail ? fail + '건 실패' : '전부 통과'));
process.exit(fail ? 1 : 0);
