/**
 * 글로벌 듀얼 모멘텀 적립식(초기 자본 + 매월 첫 거래일 시가 직전 적립) ·
 * 3전략 탭(① 나스닥100 100% 적립 · ② 글로벌 듀얼 모멘텀 최신 · ③ 세계 지수 혼합 50/30/20 연 1회 리밸런싱) ·
 * 오늘의 규칙 신호 가이드 · CSV 매매 일지 계산 모듈 (서버 전용, 순수 함수).
 *
 * 규칙(기존 jelly-strategy.js backtestDualMomentum 과 동일):
 *  · 자산 풀: KODEX 200(069500) · TIGER 미국나스닥100(133690) · 금 ETF(기본 ACE KRX금현물 411060 환노출,
 *    토글 KODEX 골드선물(H) 132030 환헤지) vs 안전자산 KODEX 단기채권(153130)
 *  · 매월 마지막 거래일 종가에 각 위험자산의 최근 126거래일 수익률을 계산
 *    → 최고 모멘텀 > 0%면 그 자산에 총자산의 95% 투자(5% 현금), ≤ 0%면 153130(단기채)에 95% 대피
 *  · 현재 보유와 목표가 같으면 전량 매도/재매수 없이 새로 들어온 현금만 매수해 95% 비중 유지
 *  · 목표가 바뀌면 다음 거래일 시가에 전량 매도 → 전량 매수 (매수 0.015% · 매도 0.015% · 거래세 0%)
 *  · 매월 첫 거래일 시가 직전에 월 적립금 입금(2016-11 ~ )
 *  · 비교군: 같은 초기 자본 + 월 적립금을 TIGER 미국나스닥100(133690)·KODEX 200(069500) 단순 적립식
 *  · 세계 지수 혼합: S&P500(360750) 50% + 나스닥100(133690) 30% + KODEX 200(069500) 20%, 매년 첫 거래일 시가 리밸런싱
 *  · 미래 참조 금지: i일(월말) 종가 신호 → i+1일 시가 체결
 *
 * 모든 숫자는 공개 일봉 실데이터 계산값이다. 실제 주문 API는 호출하지 않는다.
 */
'use strict';

const CODES = {
  '069500': 'KODEX 200',
  '133690': 'TIGER 미국나스닥100',
  '360750': 'TIGER 미국S&P500',
  '132030': 'KODEX 골드선물(H)',
  '411060': 'ACE KRX금현물',
  '153130': 'KODEX 단기채권',
};
const GOLD_OPTIONS = {
  '411060': {
    code: '411060', name: 'ACE KRX금현물', shortName: 'KRX금현물', hedge: false, recommended: true,
    label: 'KRX금현물(환노출 · 권장)', toggleLabel: 'KRX금현물(환노출 · 권장)',
  },
  '132030': {
    code: '132030', name: 'KODEX 골드선물(H)', shortName: '골드선물(H)', hedge: true, recommended: false,
    label: 'KODEX 골드선물(H)(환헤지)', toggleLabel: 'KODEX 골드선물(H)(환헤지)',
  },
};
const GOLD_CODES = ['411060', '132030'];
const DEFAULT_GOLD = '411060';
const BASE_RISK = ['069500', '133690'];
const RISK = ['069500', '133690', DEFAULT_GOLD];
const SAFE = '153130';
const BENCH = '069500';
const NASDAQ = '133690';
const SP500 = '360750';
const MIX_WEIGHTS = [
  { code: '360750', weightPct: 50, name: 'TIGER 미국S&P500' },
  { code: '133690', weightPct: 30, name: 'TIGER 미국나스닥100' },
  { code: '069500', weightPct: 20, name: 'KODEX 200' },
];
const ACCOUNT_ASSUMPTION = {
  taxBasis: '세전 결과',
  account: '연금저축 계좌 가정',
  badge: '세전 결과 · 연금저축 계좌 가정',
  note: '일반계좌에서는 해외·금·채권 ETF 매매차익에 15.4%(연 2,000만 원 초과 시 금융소득종합과세)가 부과될 수 있어 세후 순위가 달라질 수 있습니다.',
};

const LOOKBACK = 126;          // 최근 126거래일(약 6개월) 모멘텀
const INVEST_PCT = 0.95;       // 총자산의 95% 투자, 5% 현금 유보
const BUY_FEE = 0.00015;       // 매수 수수료 0.015%
const SELL_FEE = 0.00015;      // 매도 수수료 0.015%
const TAX = 0.0;               // 국내 주식형 ETF 증권거래세 0%
const BUY_FEE_PCT = 0.015;

const DEFAULT_INITIAL = 10000000;
const DEFAULT_MONTHLY = 500000;
const MIN_INITIAL = 0;
const MAX_INITIAL = 500000000;
const MIN_MONTHLY = 0;
const MAX_MONTHLY = 50000000;

const BACKTEST_DAYS = 2500;    // 최근 10년 거래일
const FETCH_BARS = 2950;       // 워밍업(126거래일) 포함 원본 조회 봉 수
const CURVE_STEP = 5;          // 주간(5거래일) 곡선 다운샘플
const RET_1M_BARS = 21;        // 최근 1개월 수익률(약 21거래일)

const DISCLAIMER = '실제 주문이 아닌 공개 일봉 실데이터 기반 참고용 시뮬레이션·매수 가이드이며 미래 수익을 보장하지 않습니다.';

/* ───────────── 보조 방어 신호 (25.3년 탐색 통과 2종 · 참고) ───────────── */
const RF_FALLBACK_NOTE = '금리 조회 실패 (0% 기준 폴백)';
const TRAIL_STOP_PCT = 15;
const DEFENSE_REFERENCE = {
  period: '2001-09 ~ 2026-12',
  years: 25.3,
  warning: '과거 25.3년(2001-09 ~ 2026-12) 공통 구간 표본 내 탐색에서 기준선(126거래일 · 0% 기준)보다 나은 규칙을 고른 결과입니다. 과최적화 위험이 있어 기본 규칙을 바꾸지 않는 보조 참고 신호로만 표시합니다.',
  rf: {
    key: 'Base_126d_rf', name: '금리기준 (^IRX × 0.5)', period: '2001-09 ~ 2026-12', years: 25.3,
    finalEquity: 2239301349.57, xirrPct: 16.35, mddPct: -41.74,
    winRatePct: 68.75, profitFactor: 6.98, whipsawCount: 14,
  },
  trailStop15: {
    key: 'DM_126d_TrailStop15', name: '추적손절 −15%', period: '2001-09 ~ 2026-12', years: 25.3,
    finalEquity: 2142375090.86, xirrPct: 16.10, mddPct: -35.77,
    winRatePct: 58.44, profitFactor: 4.35, whipsawCount: 23,
  },
};

const RULES = {
  lookbackDays: LOOKBACK,
  investPct: 95,
  reservePct: 5,
  buyFeePct: 0.015,
  sellFeePct: 0.015,
  taxPct: 0,
  depositTiming: '매월 첫 거래일 시가 직전 입금',
  signalTiming: '매월 마지막 거래일 종가 신호 → 다음 거래일 시가 체결',
  riskAssets: RISK.map(code => ({ code, name: CODES[code] })),
  goldOptions: GOLD_CODES.map(code => Object.assign({}, GOLD_OPTIONS[code])),
  defaultGold: DEFAULT_GOLD,
  safeAsset: { code: SAFE, name: CODES[SAFE] },
  benchmark: { code: BENCH, name: CODES[BENCH] },
  benchmarks: [{ code: NASDAQ, name: CODES[NASDAQ] }, { code: BENCH, name: CODES[BENCH] }],
  mixWeights: MIX_WEIGHTS.map(w => ({ code: w.code, name: CODES[w.code], weightPct: w.weightPct })),
  defaults: { initial: DEFAULT_INITIAL, monthly: DEFAULT_MONTHLY },
  ranges: { initial: [MIN_INITIAL, MAX_INITIAL], monthly: [MIN_MONTHLY, MAX_MONTHLY] },
  backtestDays: BACKTEST_DAYS,
  fetchBars: FETCH_BARS,
  curveSampling: 'weekly(5거래일 간격) + 마지막 날',
};

/* ───────────── 작은 도우미 ───────────── */

function r2(v) {
  if (v === null || v === undefined || !isFinite(v)) return null;
  return Math.round(v * 100) / 100;
}
function r4(v) {
  if (v === null || v === undefined || !isFinite(v)) return null;
  return Math.round(v * 10000) / 10000;
}
function pctOf(a, b) {
  return (b > 0 && isFinite(a)) ? (a / b - 1) * 100 : null;
}
function dateToMs(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}
function daysBetween(a, b) {
  return Math.round((dateToMs(b) - dateToMs(a)) / 86400000);
}
function addMonths(ym, delta) {
  const [y, m] = String(ym).split('-').map(Number);
  const total = y * 12 + (m - 1) + delta;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return String(ny) + '-' + String(nm).padStart(2, '0');
}
function nextWeekdayStr(dateStr) {
  const d = new Date(dateToMs(dateStr));
  do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}
function wonTeX(v) {
  return Math.round(Number(v) || 0).toLocaleString('en-US');
}
function signedPct(v) {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  return (v > 0 ? '+' : '') + Number(v).toFixed(2) + '%';
}

/* ───────────── 파라미터 파싱 · 클램핑 ───────────── */

function parseParam(raw, def, min, max) {
  if (raw === undefined || raw === null) return { value: def, clamped: false, valid: true };
  const s = String(raw).trim().replace(/,/g, '');
  if (s === '') return { value: def, clamped: false, valid: true };
  const n = Number(s);
  if (!Number.isFinite(n)) return { value: def, clamped: false, valid: false };
  let v = Math.floor(n);
  let clamped = false;
  if (v < min) { v = min; clamped = true; }
  if (v > max) { v = max; clamped = true; }
  return { value: v, clamped, valid: true };
}

/** initial 0~500,000,000 / monthly 0~50,000,000 안전 범위로 클램핑한다. 비숫자·빈 값은 기본값. */
function clampParams(rawInitial, rawMonthly) {
  const a = parseParam(rawInitial, DEFAULT_INITIAL, MIN_INITIAL, MAX_INITIAL);
  const b = parseParam(rawMonthly, DEFAULT_MONTHLY, MIN_MONTHLY, MAX_MONTHLY);
  return {
    initial: a.value, monthly: b.value,
    initialClamped: a.clamped, monthlyClamped: b.clamped,
    clamped: !!(a.clamped || b.clamped),
    initialValid: a.valid, monthlyValid: b.valid,
  };
}

/* ───────────── 일봉 정리 ───────────── */

/** gold 파라미터 파싱 — 411060(환노출 기본) | 132030(환헤지). 그 밖의 값은 기본값으로 복귀하고 valid:false. */
function parseGold(raw) {
  const s = raw === undefined || raw === null ? '' : String(raw).trim();
  if (s === '') return { code: DEFAULT_GOLD, valid: true, clamped: false, requested: null };
  if (GOLD_OPTIONS[s]) return { code: s, valid: true, clamped: false, requested: s };
  return { code: DEFAULT_GOLD, valid: false, clamped: false, requested: s };
}
function riskCodesForGold(goldCode) {
  return BASE_RISK.concat([GOLD_OPTIONS[goldCode] ? goldCode : DEFAULT_GOLD]);
}

/** seriesByCode → { code: { code, name, bars, idx: Map(date→index) } } (날짜 오름차순·중복 제거) */
function normalizeSeries(seriesByCode) {
  const out = {};
  const codes = new Set(Object.keys(CODES).concat(Object.keys(seriesByCode || {})));
  for (const code of codes) {
    const src = seriesByCode && seriesByCode[code];
    if (!src || !Array.isArray(src.bars) || !src.bars.length) continue;
    const byDate = new Map();
    for (const b of src.bars) {
      if (!b || !b.date) continue;
      const bar = {
        date: String(b.date),
        open: Number(b.open), high: Number(b.high), low: Number(b.low),
        close: Number(b.close), volume: Number(b.volume || 0),
      };
      if (b.proxy) bar.proxy = true;
      if (!(bar.close > 0) || !(bar.open > 0) || !isFinite(bar.close) || !isFinite(bar.open)) continue;
      byDate.set(bar.date, bar);
    }
    const bars = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (!bars.length) continue;
    const idx = new Map();
    bars.forEach((b, i) => idx.set(b.date, i));
    out[code] = { code, name: src.name || CODES[code] || code, bars, idx };
  }
  return out;
}

/** 4개 ETF 공통 거래일(합집합) 오름차순. */
function unionCalendar(data) {
  const set = new Set();
  for (const code of Object.keys(data)) {
    for (const b of data[code].bars) set.add(b.date);
  }
  return Array.from(set).sort();
}

function momentumAt(asset, date) {
  if (!asset) return null;
  const bi = asset.idx.get(date);
  if (bi === undefined || bi < LOOKBACK) return null;
  const c0 = asset.bars[bi - LOOKBACK].close;
  const c1 = asset.bars[bi].close;
  if (!(c0 > 0) || !(c1 > 0)) return null;
  return c1 / c0 - 1;
}

/** 월말 종가 기준 목표 자산 결정 (backtestDualMomentum·sim.py와 동일). */
function signalAt(data, date, riskCodes) {
  const codes = Array.isArray(riskCodes) && riskCodes.length ? riskCodes : RISK;
  const mom = [];
  let bestCode = null, bestM = -Infinity;
  for (const code of codes) {
    const m = momentumAt(data[code], date);
    mom.push({ code, name: CODES[code] || code, momentum: m });
    if (m !== null && m > bestM) { bestM = m; bestCode = code; }
  }
  let target, reason;
  if (bestCode !== null && bestM > 0) {
    target = bestCode;
    reason = '최고 모멘텀 > 0%';
  } else {
    target = SAFE;
    reason = '모든 위험자산 모멘텀 ≤ 0% → 안전자산 대피';
  }
  return {
    signal_date: date, target, best_code: bestCode,
    best_m: bestCode !== null ? bestM : null, mom, reason,
  };
}

/* ───────────── XIRR (실제/365 할인, 이분법) ───────────── */

function xirr(flows) {
  if (!Array.isArray(flows) || flows.length < 2) return null;
  const hasNeg = flows.some(f => f.amount < 0);
  const hasPos = flows.some(f => f.amount > 0);
  if (!hasNeg || !hasPos) return null;
  const d0 = dateToMs(flows[0].date);
  const ts = flows.map(f => (dateToMs(f.date) - d0) / 86400000 / 365);
  const amts = flows.map(f => Number(f.amount) || 0);
  function npv(r) {
    let s = 0;
    for (let i = 0; i < amts.length; i++) s += amts[i] / Math.pow(1 + r, ts[i]);
    return s;
  }
  let lo = -0.9999, hi = 10.0;
  while (npv(hi) > 0 && hi < 1e6) hi *= 2;
  if (npv(lo) * npv(hi) > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (npv(mid) > 0) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/* ───────────── 적립식 듀얼 모멘텀 시뮬레이션 ───────────── */

/**
 * runDualMomentum(data, calendar, { initial, monthly }) — sim.py run_dual_momentum 이식.
 *  · calendar: 백테스트 거래일(최근 2,500거래일). 워밍업 봉은 data[code].bars 안에 그대로 남아 있다.
 */
function runDualMomentum(data, calendar, opts) {
  opts = opts || {};
  const initial = Number.isFinite(Number(opts.initial)) ? Number(opts.initial) : DEFAULT_INITIAL;
  const monthly = Number.isFinite(Number(opts.monthly)) ? Number(opts.monthly) : DEFAULT_MONTHLY;
  const riskCodes = Array.isArray(opts.riskCodes) && opts.riskCodes.length ? opts.riskCodes : RISK;

  let cash = initial;
  let holding = null;
  let pending = null;
  let totalFees = 0;
  let totalTax = 0;
  let totalPrincipal = initial;
  const depositEvents = [];
  const events = [];
  const switchTrades = [];
  const closed = [];
  const curve = [];

  let nav = 1.0, navPeak = 1.0, mddNav = 0.0;
  let eqPeak = initial, mddRaw = 0.0;

  function openPx(code, date) {
    const a = data[code];
    const bi = a.idx.get(date);
    return bi === undefined ? null : a.bars[bi].open;
  }
  function closePx(code, date) {
    const a = data[code];
    const bi = a.idx.get(date);
    return bi === undefined ? null : a.bars[bi].close;
  }

  for (let t = 0; t < calendar.length; t++) {
    const date = calendar[t];
    const month = date.slice(0, 7);
    const prevMonth = t > 0 ? calendar[t - 1].slice(0, 7) : null;
    const isFirstTradingDay = (t > 0 && month !== prevMonth);
    let deposit = 0;

    // 0) 매월 첫 거래일 시가 직전 적립금 입금 (2016-11 ~ )
    if (monthly > 0 && isFirstTradingDay) {
      deposit = monthly;
      cash += deposit;
      totalPrincipal += deposit;
      depositEvents.push({ date, amount: deposit, total_principal: totalPrincipal, seq: depositEvents.length + 1 });
    }

    // 1) 시가 — 지난달 말 종가 신호 체결 + 적립금 매수
    let actionInfo = null;
    if (pending !== null) {
      const sig = pending;
      pending = null;
      const target = sig.target;
      const curCode = holding ? holding.code : null;

      if (curCode === target) {
        // 같은 자산: 전량 매도/재매수 없이 새 현금만 매수해 95% 비중 맞춤
        const px = openPx(target, date);
        let qtyBuy = 0, buyGross = 0, fee = 0;
        if (px && px > 0 && holding) {
          const totalOpen = cash + holding.qty * px;
          const targetVal = totalOpen * INVEST_PCT;
          const curVal = holding.qty * px;
          const need = targetVal - curVal;
          if (need > 0) {
            const q = Math.floor(need / (px * (1 + BUY_FEE)));
            if (q >= 1) {
              const g = q * px;
              const f = g * BUY_FEE;
              const tot = g + f;
              if (tot <= cash + 1e-9) {
                cash -= tot;
                totalFees += f;
                holding.qty += q;
                holding.costBasis += tot;
                holding.buyFee += f;
                qtyBuy = q; buyGross = g; fee = f;
              }
            }
          }
        } else if (px && px > 0 && !holding) {
          // 같은 자산인데 보유가 없다면(초기 등) 목표 자산에 95% 매수
          const totalOpen = cash;
          const targetVal = totalOpen * INVEST_PCT;
          const q = Math.floor(targetVal / (px * (1 + BUY_FEE)));
          if (q >= 1) {
            const g = q * px;
            const f = g * BUY_FEE;
            const tot = g + f;
            if (tot <= cash + 1e-9) {
              cash -= tot;
              totalFees += f;
              holding = { code: target, qty: q, entryDate: date, entryPrice: px, entryT: t, costBasis: tot, buyFee: f };
              qtyBuy = q; buyGross = g; fee = f;
            }
          }
        }
        actionInfo = {
          type: '적립매수(동일자산)', sell: null, buy_code: target,
          buy_qty: qtyBuy, buy_price: px, buy_gross: buyGross, buy_fee: fee,
          signal: sig, deposit, pnl: null, pnl_pct: null,
          holding_days: null, holding_cal_days: null,
        };
      } else {
        // 자산 교체(또는 최초 진입): 시가 전량 매도 → 시가 전량 매수
        let sellInfo = null;
        let realizedPnl = null, realizedPct = null, hd = null, hcd = null;
        if (holding) {
          const spx = openPx(holding.code, date);
          if (spx !== null) {
            const gross = holding.qty * spx;
            const sfee = gross * SELL_FEE;
            const stax = gross * TAX;
            const proceeds = gross - sfee - stax;
            cash += proceeds;
            totalFees += sfee;
            totalTax += stax;
            realizedPnl = proceeds - holding.costBasis;
            realizedPct = holding.costBasis > 0 ? (realizedPnl / holding.costBasis) * 100 : 0;
            hd = t - holding.entryT;
            hcd = daysBetween(holding.entryDate, date);
            sellInfo = {
              code: holding.code, name: CODES[holding.code],
              qty: holding.qty, price: spx, gross, fee: sfee, proceeds,
              entry_date: holding.entryDate, entry_price: holding.entryPrice,
            };
            closed.push({
              entry_date: holding.entryDate, entry_price: holding.entryPrice,
              exit_date: date, exit_price: spx, code: holding.code,
              qty: holding.qty, cost_basis: holding.costBasis,
              proceeds, pnl: realizedPnl, pnl_pct: realizedPct,
              holding_days: hd, holding_cal_days: hcd,
            });
            holding = null;
          }
        }

        const bpx = openPx(target, date);
        let qtyBuy = 0, buyGross = 0, fee = 0;
        if (bpx && bpx > 0) {
          const budget = cash * INVEST_PCT;
          const q = Math.floor(budget / (bpx * (1 + BUY_FEE)));
          if (q >= 1) {
            const g = q * bpx;
            const f = g * BUY_FEE;
            const tot = g + f;
            if (tot <= cash + 1e-9) {
              cash -= tot;
              totalFees += f;
              holding = { code: target, qty: q, entryDate: date, entryPrice: bpx, entryT: t, costBasis: tot, buyFee: f };
              qtyBuy = q; buyGross = g; fee = f;
            }
          }
        }
        actionInfo = {
          type: '자산교체', sell: sellInfo, buy_code: target,
          buy_qty: qtyBuy, buy_price: bpx, buy_gross: buyGross, buy_fee: fee,
          signal: sig, deposit,
          pnl: realizedPnl, pnl_pct: realizedPct,
          holding_days: hd, holding_cal_days: hcd,
        };
        switchTrades.push(actionInfo);
      }
    }

    // 당일 종가 평가
    let lastClose = null;
    if (holding) {
      let cpx = closePx(holding.code, date);
      if (cpx === null) cpx = holding.entryPrice;
      lastClose = cpx;
    }
    const investedValue = holding ? holding.qty * lastClose : 0;
    const equity = cash + investedValue;

    // TWR(기여금 조정) NAV: 당일 입금은 개장 전 입금이므로 전일 평가액 + 입금을 분모로
    if (t === 0) {
      nav = 1.0;
    } else {
      const prevEq = curve[curve.length - 1].equity;
      const denom = prevEq + deposit;
      if (denom > 0) nav *= equity / denom;
    }
    if (nav > navPeak) navPeak = nav;
    const ddNav = (nav / navPeak - 1) * 100;
    if (ddNav < mddNav) mddNav = ddNav;

    if (equity > eqPeak) eqPeak = equity;
    const ddRaw = (equity / eqPeak - 1) * 100;
    if (ddRaw < mddRaw) mddRaw = ddRaw;

    if (actionInfo !== null) {
      actionInfo.exec_date = date;
      actionInfo.equity_close = equity;
      actionInfo.nav = nav;
      actionInfo.total_principal = totalPrincipal;
      actionInfo.cash_after = cash;
      actionInfo.holding_qty_after = holding ? holding.qty : 0;
      actionInfo.holding_code_after = holding ? holding.code : null;
      actionInfo.holding_value_close = investedValue;
      events.push(actionInfo);
    }

    curve.push({
      date, equity, cash, invested: investedValue,
      holding_code: holding ? holding.code : null,
      holding_qty: holding ? holding.qty : 0,
      nav, drawdown_nav_pct: ddNav, drawdown_raw_pct: ddRaw,
      deposit, total_principal: totalPrincipal,
    });

    // 2) 종가 — 이번 거래일이 그 달의 마지막 거래일이면 다음 거래일 시가용 목표 결정
    if (t < calendar.length - 1 && calendar[t + 1].slice(0, 7) !== month) {
      pending = signalAt(data, date, riskCodes);
      pending.signal_date = date;
    }
  }

  const last = curve[curve.length - 1];
  const finalEquity = last.equity;
  const flows = [{ date: calendar[0], amount: -initial }]
    .concat(depositEvents.map(d => ({ date: d.date, amount: -d.amount })))
    .concat([{ date: last.date, amount: finalEquity }]);
  const xirrRate = xirr(flows);
  const wins = switchTrades.filter(e => e.pnl !== null && e.pnl > 0).length;
  const losses = switchTrades.filter(e => e.pnl !== null && e.pnl < 0).length;
  const closedCount = closed.length;

  return {
    initial, monthly,
    final_equity: finalEquity,
    total_principal: totalPrincipal,
    net_profit: finalEquity - totalPrincipal,
    return_on_principal_pct: pctOf(finalEquity, totalPrincipal),
    xirr_pct: xirrRate === null ? null : xirrRate * 100,
    mdd_nav_pct: mddNav,
    mdd_raw_pct: mddRaw,
    total_fees: totalFees,
    total_tax: totalTax,
    deposit_count: depositEvents.length,
    deposit_events: depositEvents,
    events,
    switch_trades: switchTrades,
    closed,
    wins, losses, closed_count: closedCount,
    win_rate_pct: closedCount > 0 ? (wins / closedCount) * 100 : null,
    curve,
    end_holding: holding,
    end_cash: cash,
  };
}

/* ───────────── 비교군: 단일 ETF 단순 적립식 (나스닥100 · KODEX 200) ───────────── */

function runBenchmarkDca(data, calendar, opts) {
  opts = opts || {};
  const code = opts.code || BENCH;
  const initial = Number.isFinite(Number(opts.initial)) ? Number(opts.initial) : DEFAULT_INITIAL;
  const monthly = Number.isFinite(Number(opts.monthly)) ? Number(opts.monthly) : DEFAULT_MONTHLY;
  const a = data[code];
  if (!a) throw new Error('비교군 일봉이 없습니다: ' + code + ' ' + (CODES[code] || ''));
  let cash = 0;
  let qty = 0;
  let totalPrincipal = initial;
  let totalFees = 0;
  const events = [];
  const curve = [];
  let nav = 1.0, navPeak = 1.0, mddNav = 0.0;
  let eqPeak = initial, mddRaw = 0.0;

  function buyAtOpen(date, amount) {
    const bi = a.idx.get(date);
    if (bi === undefined) { cash += amount; return { q: 0, px: null, g: 0, f: 0 }; }
    const px = a.bars[bi].open;
    const q = Math.floor(amount / (px * (1 + BUY_FEE)));
    const g = q * px;
    const f = g * BUY_FEE;
    cash += amount - (g + f);
    qty += q;
    totalFees += f;
    return { q, px, g, f };
  }

  for (let t = 0; t < calendar.length; t++) {
    const date = calendar[t];
    const month = date.slice(0, 7);
    const prevMonth = t > 0 ? calendar[t - 1].slice(0, 7) : null;
    let deposit = 0;
    if (t === 0) {
      const r = buyAtOpen(date, initial);
      events.push({ date, type: '초기매수', deposit: initial, qty: r.q, price: r.px, gross: r.g, fee: r.f, total_principal: totalPrincipal });
    } else if (month !== prevMonth && monthly > 0) {
      deposit = monthly;
      totalPrincipal += deposit;
      const r = buyAtOpen(date, deposit);
      events.push({ date, type: '적립매수', deposit, qty: r.q, price: r.px, gross: r.g, fee: r.f, total_principal: totalPrincipal });
    }

    const bi = a.idx.get(date);
    const close = bi !== undefined ? a.bars[bi].close : (t > 0 ? a.bars[a.idx.get(calendar[t - 1])].close : 0);
    const equity = cash + qty * close;
    if (t === 0) {
      nav = 1.0;
    } else {
      const denom = curve[curve.length - 1].equity + deposit;
      if (denom > 0) nav *= equity / denom;
    }
    if (nav > navPeak) navPeak = nav;
    const ddNav = (nav / navPeak - 1) * 100;
    if (ddNav < mddNav) mddNav = ddNav;
    if (equity > eqPeak) eqPeak = equity;
    const ddRaw = (equity / eqPeak - 1) * 100;
    if (ddRaw < mddRaw) mddRaw = ddRaw;
    curve.push({
      date, equity, cash, invested: qty * close, holding_qty: qty, nav,
      drawdown_nav_pct: ddNav, drawdown_raw_pct: ddRaw,
      deposit, total_principal: totalPrincipal, close,
    });
  }

  const last = curve[curve.length - 1];
  const finalEquity = last.equity;
  const flows = [{ date: calendar[0], amount: -initial }]
    .concat(events.filter(e => e.type === '적립매수').map(e => ({ date: e.date, amount: -e.deposit })))
    .concat([{ date: last.date, amount: finalEquity }]);
  const xirrRate = xirr(flows);

  return {
    code, name: CODES[code] || code,
    initial, monthly,
    final_equity: finalEquity,
    total_principal: totalPrincipal,
    net_profit: finalEquity - totalPrincipal,
    return_on_principal_pct: pctOf(finalEquity, totalPrincipal),
    xirr_pct: xirrRate === null ? null : xirrRate * 100,
    mdd_nav_pct: mddNav,
    mdd_raw_pct: mddRaw,
    total_fees: totalFees,
    total_tax: 0,
    deposit_count: events.filter(e => e.type === '적립매수').length,
    events, curve,
    end_qty: qty,
    end_cash: cash,
  };
}

function runBenchmarkKodex200(data, calendar, opts) {
  return runBenchmarkDca(data, calendar, Object.assign({}, opts || {}, { code: BENCH }));
}

/* ───────────── ③ 세계 지수 혼합: S&P500 50% + 나스닥100 30% + KODEX 200 20% · 연 1회 리밸런싱 ───────────── */

function runGlobalMix(data, calendar, opts) {
  opts = opts || {};
  const initial = Number.isFinite(Number(opts.initial)) ? Number(opts.initial) : DEFAULT_INITIAL;
  const monthly = Number.isFinite(Number(opts.monthly)) ? Number(opts.monthly) : DEFAULT_MONTHLY;
  const weights = (Array.isArray(opts.weights) && opts.weights.length ? opts.weights : MIX_WEIGHTS).map(w => ({
    code: w.code, name: CODES[w.code] || w.name || w.code,
    weightPct: Number(w.weightPct) || 0, weight: (Number(w.weightPct) || 0) / 100,
  }));
  let cash = 0;
  const qty = {};
  weights.forEach(w => { qty[w.code] = 0; });
  let totalPrincipal = initial;
  let totalFees = 0, totalTax = 0;
  const events = [], rebalances = [], curve = [];
  let nav = 1.0, navPeak = 1.0, mddNav = 0.0;
  let eqPeak = initial, mddRaw = 0.0;

  function openPx(code, date) {
    const a = data[code];
    const bi = a && a.idx.get(date);
    return bi === undefined ? null : a.bars[bi].open;
  }
  function closePx(code, date) {
    const a = data[code];
    const bi = a && a.idx.get(date);
    return bi === undefined ? null : a.bars[bi].close;
  }
  function buyBudget(code, date, budget) {
    const px = openPx(code, date);
    let q = 0, gross = 0, fee = 0, amount = 0;
    if (px && px > 0 && budget > 0) {
      q = Math.floor(budget / (px * (1 + BUY_FEE)));
      if (q >= 1) {
        gross = q * px; fee = gross * BUY_FEE; amount = gross + fee;
        if (amount <= budget + 1e-9 && amount <= cash + 1e-9) {
          cash -= amount; totalFees += fee; qty[code] += q;
        } else { q = 0; gross = 0; fee = 0; amount = 0; }
      }
    }
    return { code, name: CODES[code] || code, qty: q, price: px, gross, fee, amount };
  }
  function sellQty(code, date, q) {
    const px = openPx(code, date);
    if (!(px > 0) || q < 1) return null;
    const n = Math.min(qty[code], Math.floor(q));
    if (n < 1) return null;
    const gross = n * px, fee = gross * SELL_FEE, tax = gross * TAX;
    cash += gross - fee - tax;
    totalFees += fee; totalTax += tax; qty[code] -= n;
    return { code, name: CODES[code] || code, qty: n, price: px, gross, fee, tax, proceeds: gross - fee - tax };
  }
  function allocate(date, amount, type, note) {
    const trades = [];
    for (const w of weights) {
      const budget = amount * w.weight;
      if (budget > 0) {
        const tr = buyBudget(w.code, date, budget);
        if (tr.qty > 0) trades.push(tr);
      }
    }
    events.push({ date, type, amount, total_principal: totalPrincipal, trades, note: note || '' });
    return trades;
  }

  for (let t = 0; t < calendar.length; t++) {
    const date = calendar[t];
    const year = date.slice(0, 4);
    const prevYear = t > 0 ? calendar[t - 1].slice(0, 4) : null;
    const month = date.slice(0, 7);
    const prevMonth = t > 0 ? calendar[t - 1].slice(0, 7) : null;
    let deposit = 0;

    if (t === 0) {
      cash += initial;
      allocate(date, initial, '초기매수', '초기 자본 50/30/20 분할 매수');
    } else {
      // 0) 매월 첫 거래일 시가 직전 적립금 입금 → 50/30/20 분할 매수
      if (monthly > 0 && month !== prevMonth) {
        deposit = monthly;
        cash += deposit;
        totalPrincipal += deposit;
        allocate(date, deposit, '적립매수', '월 적립금 50/30/20 분할 매수');
      }
      // 1) 매년 첫 거래일 시가 — 목표 비중 50/30/20으로 연 1회 리밸런싱
      if (year !== prevYear) {
        const valued = weights.map(w => {
          const px = openPx(w.code, date);
          const curVal = px ? qty[w.code] * px : 0;
          return { code: w.code, name: w.name, weightPct: w.weightPct, weight: w.weight, px, curVal };
        });
        const totalOpen = cash + valued.reduce((s, x) => s + x.curVal, 0);
        const targets = valued.map(x => Object.assign({}, x, { targetVal: totalOpen * x.weight, diff: totalOpen * x.weight - x.curVal }));
        const beforeVals = {};
        targets.forEach(x => { beforeVals[x.code] = x.curVal; });
        const sells = [], buys = [];
        // 비중 초과 자산부터 매도
        for (const x of targets.slice().sort((a, b) => a.diff - b.diff)) {
          if (x.diff < -1 && x.px > 0) {
            const tr = sellQty(x.code, date, Math.floor((-x.diff) / x.px));
            if (tr) sells.push(tr);
          }
        }
        // 부족한 자산 매수 — 매도 후 현금 범위 안에서
        for (const x of targets.slice().sort((a, b) => b.diff - a.diff)) {
          if (x.diff > 1 && x.px > 0) {
            const budget = Math.min(x.diff, cash);
            const tr = buyBudget(x.code, date, budget);
            if (tr.qty > 0) { tr.note = '연 1회 리밸런싱 매수'; buys.push(tr); }
          }
        }
        const turnover = sells.concat(buys).reduce((s, x) => s + (x.gross || 0), 0);
        const afterVals = {};
        weights.forEach(w => { const px = openPx(w.code, date); afterVals[w.code] = px ? qty[w.code] * px : 0; });
        rebalances.push({ date, totalOpen, sells, buys, turnover, beforeVals, afterVals });
        events.push({ date, type: '연간리밸런싱', amount: 0, total_principal: totalPrincipal, sells, buys, turnover, totalOpen });
      }
    }

    // 당일 종가 평가
    let investedValue = 0;
    const dayHoldings = [];
    for (const w of weights) {
      const cpx = closePx(w.code, date);
      const v = cpx ? qty[w.code] * cpx : 0;
      investedValue += v;
      dayHoldings.push({ code: w.code, qty: qty[w.code], value: v, weightPct: 0 });
    }
    const equity = cash + investedValue;
    if (equity > 0) dayHoldings.forEach(h => { h.weightPct = h.value / equity * 100; });

    // TWR(기여금 조정) NAV
    if (t === 0) {
      nav = 1.0;
    } else {
      const prevEq = curve[curve.length - 1].equity;
      const denom = prevEq + deposit;
      if (denom > 0) nav *= equity / denom;
    }
    if (nav > navPeak) navPeak = nav;
    const ddNav = (nav / navPeak - 1) * 100;
    if (ddNav < mddNav) mddNav = ddNav;
    if (equity > eqPeak) eqPeak = equity;
    const ddRaw = (equity / eqPeak - 1) * 100;
    if (ddRaw < mddRaw) mddRaw = ddRaw;

    curve.push({
      date, equity, cash, invested: investedValue,
      nav, drawdown_nav_pct: ddNav, drawdown_raw_pct: ddRaw,
      deposit, total_principal: totalPrincipal, holdings: dayHoldings,
    });
  }

  const last = curve[curve.length - 1];
  const finalEquity = last.equity;
  const flows = [{ date: calendar[0], amount: -initial }]
    .concat(events.filter(e => e.type === '적립매수').map(e => ({ date: e.date, amount: -e.amount })))
    .concat([{ date: last.date, amount: finalEquity }]);
  const xirrRate = xirr(flows);
  const endHoldings = weights.map(w => {
    const px = closePx(w.code, last.date);
    const v = qty[w.code] * (px || 0);
    return { code: w.code, name: CODES[w.code] || w.name, qty: qty[w.code], price: px, value: v, weightPct: finalEquity > 0 ? (v / finalEquity * 100) : null };
  });

  return {
    initial, monthly, weights,
    final_equity: finalEquity,
    total_principal: totalPrincipal,
    net_profit: finalEquity - totalPrincipal,
    return_on_principal_pct: pctOf(finalEquity, totalPrincipal),
    xirr_pct: xirrRate === null ? null : xirrRate * 100,
    mdd_nav_pct: mddNav,
    mdd_raw_pct: mddRaw,
    total_fees: totalFees,
    total_tax: totalTax,
    deposit_count: events.filter(e => e.type === '적립매수').length,
    events, rebalances, curve,
    end_cash: cash,
    end_holdings: endHoldings,
  };
}

/* ───────────── 곡선 다운샘플 · 연도별 · 교체 일지 ───────────── */

/** step 간격 + 마지막 봉 포함 인덱스 (2,500봉 → 501점) */
function curveSampleIndices(n, step) {
  const total = Math.max(0, Math.floor(Number(n) || 0));
  const s = Math.max(1, Math.floor(Number(step) || CURVE_STEP));
  if (!total) return [];
  const idx = [];
  for (let i = 0; i < total; i += s) idx.push(i);
  if (idx[idx.length - 1] !== total - 1) idx.push(total - 1);
  return idx;
}

/** 단기채(153130) 보유 구간 — 일봉 전체 곡선에서 연속 구간을 뽑는다(차트 음영용). */
function safeHoldingSpans(fullCurve) {
  const spans = [];
  let start = null;
  for (let i = 0; i < fullCurve.length; i++) {
    const isSafe = fullCurve[i].holding_code === SAFE;
    if (isSafe && start === null) start = fullCurve[i].date;
    if (!isSafe && start !== null) {
      spans.push({ start, end: fullCurve[i - 1].date });
      start = null;
    }
  }
  if (start !== null) spans.push({ start, end: fullCurve[fullCurve.length - 1].date });
  return spans;
}

/** 연도별 원금·평가액·수익률 (2016~2026) — 일봉 전체 곡선 기준, export.py와 동일 공식 + 3전략 확장. */
function buildYearly(dmCurve, bmCurve, extras) {
  extras = extras || {};
  const ndCurve = Array.isArray(extras.nasdaq100) ? extras.nasdaq100 : [];
  const mixCurve = Array.isArray(extras.globalMix) ? extras.globalMix : [];
  const years = Array.from(new Set(dmCurve.map(p => p.date.slice(0, 4)))).sort();
  const dmByDate = new Map(dmCurve.map(p => [p.date, p]));
  const bmByDate = new Map(bmCurve.map(p => [p.date, p]));
  const ndByDate = new Map(ndCurve.map(p => [p.date, p]));
  const mixByDate = new Map(mixCurve.map(p => [p.date, p]));
  const rows = [];
  let prevDmNav = 1.0, prevBmNav = 1.0, prevNdNav = 1.0, prevMixNav = 1.0;
  for (const y of years) {
    const inYear = dmCurve.filter(p => p.date.startsWith(y));
    if (!inYear.length) continue;
    const endD = inYear[inYear.length - 1].date;
    const pDm = dmByDate.get(endD);
    const pBm = bmByDate.get(endD) || pDm;
    const pNd = ndByDate.get(endD) || pDm;
    const pMix = mixByDate.get(endD) || pDm;
    const ndHas = ndByDate.has(endD), mixHas = mixByDate.has(endD);
    rows.push({
      year: y, date: endD,
      principal: pDm.total_principal,
      dmEquity: pDm.equity,
      dmYearRetPct: r2((pDm.nav / prevDmNav - 1) * 100),
      dmCumRetPct: r2(pctOf(pDm.equity, pDm.total_principal)),
      ndEquity: ndHas ? pNd.equity : null,
      ndYearRetPct: ndHas ? r2((pNd.nav / prevNdNav - 1) * 100) : null,
      ndCumRetPct: ndHas ? r2(pctOf(pNd.equity, pNd.total_principal)) : null,
      mixEquity: mixHas ? pMix.equity : null,
      mixYearRetPct: mixHas ? r2((pMix.nav / prevMixNav - 1) * 100) : null,
      mixCumRetPct: mixHas ? r2(pctOf(pMix.equity, pMix.total_principal)) : null,
      bmEquity: pBm.equity,
      bmYearRetPct: r2((pBm.nav / prevBmNav - 1) * 100),
      bmCumRetPct: r2(pctOf(pBm.equity, pBm.total_principal)),
      dmHolding: pDm.holding_code,
      dmHoldingName: pDm.holding_code ? CODES[pDm.holding_code] : null,
      partial: y === years[0] || y === years[years.length - 1],
    });
    prevDmNav = pDm.nav;
    prevBmNav = pBm.nav;
    if (ndHas) prevNdNav = pNd.nav;
    if (mixHas) prevMixNav = pMix.nav;
  }
  return rows;
}

/** 자산 교체 26회 상세 (체결일·매도→매수·체결가·보유일·모멘텀 근거·구간 손익·평가액) */
function buildSwitches(dm) {
  return dm.switch_trades.map((e, i) => {
    const sig = e.signal;
    const sell = e.sell;
    const mom = {};
    for (const m of (sig.mom || [])) mom[m.code] = m.momentum === null || m.momentum === undefined ? null : r2(m.momentum * 100);
    const bestM = sig.best_m;
    const judge = (bestM !== null && bestM !== undefined && bestM > 0)
      ? ('최고 모멘텀 ' + CODES[sig.best_code] + ' ' + signedPct(bestM * 100) + ' > 0% → 95% 투자')
      : '모든 위험자산 모멘텀 ≤ 0% → KODEX 단기채권 95% 대피';
    return {
      no: i + 1,
      date: e.exec_date,
      signalDate: sig.signal_date,
      sellCode: sell ? sell.code : null,
      sellName: sell ? sell.name : '현금',
      sellPrice: sell ? sell.price : null,
      sellQty: sell ? sell.qty : null,
      buyCode: e.buy_code,
      buyName: CODES[e.buy_code],
      buyPrice: e.buy_price,
      buyQty: e.buy_qty,
      holdingDays: e.holding_days,
      holdingCalDays: e.holding_cal_days,
      pnl: e.pnl,
      pnlPct: e.pnl_pct,
      equityClose: e.equity_close,
      mom,
      bestCode: sig.best_code,
      bestPct: bestM === null || bestM === undefined ? null : r2(bestM * 100),
      judge,
      deposit: e.deposit,
      isSwitch: !!sell,
      type: e.type,
    };
  });
}

/* ───────────── 오늘의 매수 가이드 ───────────── */

/** 거래일 달력에서 '월말 거래일' 목록 — 마지막 달은 달력상 월말(다음 평일이 다른 달)일 때만 포함. */
function monthEndDates(cal) {
  const months = [];
  for (const d of cal) {
    const m = d.slice(0, 7);
    if (!months.length || months[months.length - 1] !== m) months.push(m);
  }
  const out = [];
  for (let i = 0; i < months.length; i++) {
    const m = months[i];
    let last = null;
    for (let k = cal.length - 1; k >= 0; k--) { if (cal[k].slice(0, 7) === m) { last = cal[k]; break; } }
    if (!last) continue;
    const complete = i < months.length - 1 || nextWeekdayStr(last).slice(0, 7) !== m;
    if (complete) out.push(last);
  }
  return out;
}

/**
 * todayGuide — 월말 공식 신호 기준 목표 vs 오늘 종가 기준 실시간 126거래일 모멘텀 둘 다.
 *  · data: normalizeSeries 결과(4개 ETF), fullCal: 전체 거래일 오름차순
 */
function buildTodayGuide(data, fullCal, opts) {
  opts = opts || {};
  const riskCodes = Array.isArray(opts.riskCodes) && opts.riskCodes.length ? opts.riskCodes : RISK;
  const goldCode = opts.goldCode || DEFAULT_GOLD;
  const asOf = fullCal[fullCal.length - 1];
  const ends = monthEndDates(fullCal);
  const lastSignalDate = ends.length ? ends[ends.length - 1] : asOf;

  function closeOn(code, date) {
    const a = data[code];
    if (!a) return null;
    const bi = a.idx.get(date);
    return bi === undefined ? null : a.bars[bi].close;
  }

  // ── 월말 공식 신호 ──
  const sig = signalAt(data, lastSignalDate, riskCodes);
  const sigCode = sig.target;
  const sigBest = sig.best_code ? { code: sig.best_code, name: CODES[sig.best_code] || sig.best_code, momPct: r2(sig.best_m * 100) } : null;
  const sigReason = sigCode === SAFE
    ? ('최고 모멘텀 ' + (sigBest ? sigBest.name + ' ' + signedPct(sigBest.momPct) : '—') + ' ≤ 0% → ' + CODES[SAFE] + ' 95% 대피')
    : ('최고 모멘텀 ' + sigBest.name + ' ' + signedPct(sigBest.momPct) + ' > 0% → 95% 투자');
  const sigIdx = fullCal.indexOf(lastSignalDate);
  const appliedDate = (sigIdx >= 0 && sigIdx < fullCal.length - 1) ? fullCal[sigIdx + 1] : null;
  const signalTarget = {
    code: sigCode, name: CODES[sigCode], isSafe: sigCode === SAFE,
    reason: sigReason,
    price: closeOn(sigCode, asOf), priceDate: asOf,
    signalMomentum: sig.mom.map(m => ({
      code: m.code, name: m.name,
      momentumPct: m.momentum === null ? null : r2(m.momentum * 100),
    })),
    bestCode: sig.best_code,
    bestMomentumPct: sig.best_m === null ? null : r2(sig.best_m * 100),
    appliedDate,
  };

  // ── 오늘 종가 기준 실시간 126거래일 모멘텀 ──
  const rows = riskCodes.map(code => {
    const a = data[code];
    const bi = a ? a.idx.get(asOf) : undefined;
    const price = bi === undefined ? null : a.bars[bi].close;
    const m = a ? momentumAt(a, asOf) : null;
    let ret1m = null;
    if (a && bi !== undefined && bi >= RET_1M_BARS) {
      const c0 = a.bars[bi - RET_1M_BARS].close, c1 = a.bars[bi].close;
      if (c0 > 0) ret1m = c1 / c0 - 1;
    }
    return {
      code, name: CODES[code] || code, price,
      mom126Pct: m === null ? null : r2(m * 100),
      _momRaw: m,
      isPositive: m !== null && m > 0,
      rank: null,
      ret1mPct: ret1m === null ? null : r2(ret1m * 100),
    };
  });
  const ordered = rows.slice().sort((x, y) => {
    const mx = x._momRaw === null ? -Infinity : x._momRaw;
    const my = y._momRaw === null ? -Infinity : y._momRaw;
    return my - mx;
  });
  let rank = 0;
  for (const row of ordered) {
    if (row._momRaw === null) { row.rank = null; continue; }
    rank += 1;
    row.rank = rank;
  }
  const liveBest = ordered[0] && ordered[0]._momRaw !== null ? ordered[0] : null;
  const liveCode = (liveBest && liveBest._momRaw > 0) ? liveBest.code : SAFE;
  const liveReason = liveCode === SAFE
    ? ('오늘(' + asOf + ') 종가 기준 모든 위험자산 126거래일 모멘텀 ≤ 0% → ' + CODES[SAFE] + ' 95% 대피')
    : ('오늘(' + asOf + ') 종가 기준 126거래일 모멘텀 1위 ' + CODES[liveCode] + ' ' + signedPct(liveBest.mom126Pct) + ' > 0% → 95% 투자');
  const liveRows = rows.map(r => ({
    code: r.code, name: r.name, price: r.price,
    mom126Pct: r.mom126Pct, isPositive: r.isPositive, rank: r.rank, ret1mPct: r.ret1mPct,
  }));
  const liveTarget = {
    code: liveCode, name: CODES[liveCode] || liveCode, isSafe: liveCode === SAFE,
    reason: liveReason,
    price: closeOn(liveCode, asOf), priceDate: asOf,
    bestCode: liveBest ? liveBest.code : null,
    bestMomentumPct: liveBest ? liveBest.mom126Pct : null,
    momentum: liveRows,
    ret1mBars: RET_1M_BARS,
  };

  // ── 월말 공식 vs 오늘 실시간 한 줄 안내 ──
  const differs = signalTarget.code !== liveTarget.code;
  let diffNotice;
  if (!differs) {
    diffNotice = '월말(' + lastSignalDate + ') 공식 신호와 오늘(' + asOf + ') 실시간 판단이 같습니다 — ' + signalTarget.name + '.';
  } else if (signalTarget.isSafe && !liveTarget.isSafe) {
    diffNotice = '월말(' + lastSignalDate + ') 공식 신호는 모든 위험자산 모멘텀이 0% 이하여서 단기채 대피였지만, 오늘(' + asOf + ') 종가 기준 ' +
      liveTarget.name + ' 모멘텀이 ' + signedPct(liveTarget.bestMomentumPct) + '로 1위·양수 전환되어 실시간 판단은 ' + liveTarget.name + '입니다. 월중 변동이며 공식 신호는 다음 월말 종가에 다시 확정됩니다.';
  } else if (!signalTarget.isSafe && liveTarget.isSafe) {
    diffNotice = '월말(' + lastSignalDate + ') 공식 신호는 ' + signalTarget.name + '(' + signedPct(signalTarget.bestMomentumPct) + ')이었지만, 오늘(' + asOf + ') 종가 기준으로는 모든 위험자산 모멘텀이 0% 이하로 내려와 실시간 판단은 ' + liveTarget.name + ' 대피입니다. 월중 변동이며 공식 신호는 다음 월말 종가에 다시 확정됩니다.';
  } else {
    diffNotice = '월말(' + lastSignalDate + ') 공식 신호는 ' + signalTarget.name + '(' + signedPct(signalTarget.bestMomentumPct) + ')이었지만, 오늘(' + asOf + ') 종가 기준 126거래일 모멘텀 1위는 ' +
      liveTarget.name + '(' + signedPct(liveTarget.bestMomentumPct) + ')로 실시간 판단이 ' + liveTarget.name + '로 바뀌었습니다. 월중 변동이며 공식 신호는 다음 월말 종가에 다시 확정됩니다.';
  }

  // ── 다음 월말 리밸런싱 안내 ──
  const lastSignalMonth = lastSignalDate.slice(0, 7);
  const checkMonth = addMonths(lastSignalMonth, 1);
  const executionMonth = addMonths(checkMonth, 1);
  const checkYM = checkMonth.split('-');
  const execYM = executionMonth.split('-');
  const nextRebalanceHint = {
    checkMonth, executionMonth,
    checkLabel: checkYM[0] + '년 ' + Number(checkYM[1]) + '월 마지막 거래일 종가',
    executionLabel: execYM[0] + '년 ' + Number(execYM[1]) + '월 첫 거래일 시가',
    text: '다음 리밸런싱: ' + checkYM[0] + '년 ' + Number(checkYM[1]) + '월 마지막 거래일 종가로 126거래일 모멘텀을 다시 계산 → ' +
      execYM[0] + '년 ' + Number(execYM[1]) + '월 첫 거래일 시가에 목표 자산이 바뀌면 전량 교체(같으면 새 적립금만 95% 비중까지 추가 매수).',
  };
  if (lastSignalDate === asOf) {
    nextRebalanceHint.text = '오늘(' + asOf + ') 종가로 이번 달 공식 신호가 확정되었습니다 → 다음 거래일 시가에 반영. 다음 계산은 ' + nextRebalanceHint.checkLabel + '입니다.';
  }

  return {
    asOf, lastSignalDate,
    goldCode,
    riskCodes: riskCodes.map(code => ({ code, name: CODES[code] || code })),
    signalTarget,
    liveTarget,
    differs,
    diffNotice,
    nextRebalanceHint,
    buyFeePct: BUY_FEE_PCT,
  };
}

/* ───────────── 이번 달 신호 성과 · 손실 회피 ─────────────
 * "이번 달 공식 신호(예: 11/30 종가) 선택으로 인한 수익률"과 "대안 자산을 담았다면 어땠을지(손실 회피·기회비용)"를
 * 같은 기간·같은 규칙 비중으로 비교한다.
 *  · 기간: 신호일 다음 거래일(진입일, 예: 12/01) 시가 → 최근 거래일(asOf, 예: 12/28) 종가.
 *  · 비중: 규칙과 동일하게 총자산의 95%를 자산에 투자, 5%는 현금(수익률 0%). 대안 자산에도 같은 95/5를 적용한다.
 *  · 수수료는 양쪽 모두 반영하지 않은 가격 변동만(매수·매도 0.015% 별도).
 *  · diffPctp = 선택 포트폴리오 수익률 − 대안 포트폴리오 수익률 (+면 손실 방어·초과성과, −면 기회비용·열위).
 *  · 진입일 봉이 없으면 그 뒤 첫 거래일 봉으로 대체(entryBasis 'nextOpen'), 시가가 없으면 종가로 대체('close'/'nextClose').
 */
const MONTH_EXAMPLE_AMOUNT = 10000000;   // 1,000만 원 기준 예시 금액

function buildMonthAttribution(data, fullCal, opts) {
  opts = opts || {};
  const riskCodes = Array.isArray(opts.riskCodes) && opts.riskCodes.length ? opts.riskCodes : RISK;
  const goldCode = opts.goldCode || DEFAULT_GOLD;
  const cal = Array.isArray(fullCal) ? fullCal : [];
  const asOf = cal.length ? cal[cal.length - 1] : null;
  const investPct = Math.round(INVEST_PCT * 100);
  const cashPct = 100 - investPct;
  const out = {
    available: false, reason: null, asOf,
    exampleAmount: MONTH_EXAMPLE_AMOUNT, investPct, cashPct, cashReturnPct: 0,
    feeNote: '가격 변동만 반영 · 매수·매도 수수료 0.015% 미반영',
    nextSignalDate: null,
  };
  if (!asOf) { out.reason = 'no_calendar'; return out; }

  // 가장 최근 '이미 시가에 반영된' 월말 신호 — 아직 체결 전인 이번 달 말 신호(있으면)는 nextSignalDate로만 알린다.
  const ends = monthEndDates(cal);
  let sigDate = null, sigIdx = -1;
  for (let i = ends.length - 1; i >= 0; i--) {
    const k = cal.indexOf(ends[i]);
    if (k >= 0 && k < cal.length - 1) { sigDate = ends[i]; sigIdx = k; break; }
  }
  if (ends.length && ends[ends.length - 1] === asOf) out.nextSignalDate = asOf;
  if (!sigDate) { out.reason = 'no_applied_signal'; return out; }

  const entryDate = cal[sigIdx + 1];
  const latestDate = cal[cal.length - 1];
  const tradingDays = (cal.length - 1) - (sigIdx + 1) + 1;

  // 진입일 시가 → 최근일 종가. 진입일 봉이 없으면 진입일 이후 첫 봉으로 대체한다(대체 사유를 entryBasis에 남김).
  function quote(code) {
    const a = data[code];
    if (!a || !Array.isArray(a.bars) || !a.bars.length) return null;
    let eb = null, entryBasis = 'open';
    const bi = a.idx.get(entryDate);
    if (bi !== undefined) eb = a.bars[bi];
    else {
      for (let j = 0; j < a.bars.length; j++) {
        const b = a.bars[j];
        if (b.date >= entryDate && b.date <= latestDate) { eb = b; entryBasis = 'nextOpen'; break; }
      }
    }
    if (!eb) return null;
    let entryPrice = eb.open, basis = entryBasis;
    if (!(entryPrice > 0) || !isFinite(entryPrice)) {
      entryPrice = eb.close;
      basis = entryBasis === 'open' ? 'close' : 'nextClose';
    }
    if (!(entryPrice > 0) || !isFinite(entryPrice)) return null;
    let lb = null;
    const li = a.idx.get(latestDate);
    if (li !== undefined) {
      if (a.bars[li].date < eb.date) return null;
      lb = a.bars[li];
    } else {
      for (let j = a.bars.length - 1; j >= 0; j--) {
        const b = a.bars[j];
        if (b.date <= latestDate && b.date >= eb.date) { lb = b; break; }
      }
    }
    if (!lb || !(lb.close > 0)) return null;
    return {
      entryDate: eb.date, entryPrice, entryBasis: basis,
      latestDate: lb.date, latestPrice: lb.close,
      assetReturnRaw: (lb.close / entryPrice - 1) * 100,
    };
  }
  const toWon = (diffPct) => Math.round(MONTH_EXAMPLE_AMOUNT * diffPct / 100);

  const sig = signalAt(data, sigDate, riskCodes);
  const selCode = sig.target;
  const selName = CODES[selCode] || selCode;
  const selQ = quote(selCode);
  out.signalDate = sigDate;
  out.entryDate = entryDate;
  out.latestDate = latestDate;
  out.tradingDays = tradingDays;
  out.calendarDays = daysBetween(entryDate, latestDate);
  out.goldCode = goldCode;
  if (!selQ) { out.reason = 'no_price'; return out; }

  const selPortRaw = selQ.assetReturnRaw * INVEST_PCT;   // 5% 현금은 0% 수익
  const selected = {
    role: 'selected', code: selCode, name: selName, isSafe: selCode === SAFE,
    weightPct: investPct, cashPct,
    entryDate: selQ.entryDate, entryPrice: selQ.entryPrice, entryBasis: selQ.entryBasis,
    latestDate: selQ.latestDate, latestPrice: selQ.latestPrice,
    assetReturnPct: r2(selQ.assetReturnRaw),
    portfolioReturnPct: r2(selPortRaw),
    profitWon: toWon(selPortRaw),
  };
  out.selected = selected;

  const momByCode = {};
  for (const m of (sig.mom || [])) momByCode[m.code] = m.momentum === null ? null : r2(m.momentum * 100);

  // 대안 한 줄 — 선택과 같은 규칙 비중(95% 자산 + 5% 현금)으로 환산한 수익률과 선택 대비 차이(%p).
  function makeAlt(role, code, name, isSafe, q, extra) {
    if (!q) return null;
    const portRaw = q.assetReturnRaw * INVEST_PCT;
    const diffRaw = selPortRaw - portRaw;
    const row = Object.assign({
      role, code, name, isSafe,
      entryDate: q.entryDate, entryPrice: q.entryPrice, entryBasis: q.entryBasis,
      latestDate: q.latestDate, latestPrice: q.latestPrice,
      assetReturnPct: r2(q.assetReturnRaw),
      returnPct: r2(portRaw),
      diffPctp: r2(diffRaw),
      diffWon: toWon(diffRaw),
      beatSelected: diffRaw > 0,
    }, extra || {});
    return { row, portRaw, diffRaw };
  }

  // 위험자산 대안(선택이 위험자산이면 나머지 2종) · 3자산 동일비중 · (위험자산 선택 시) 단기채 대피 참고
  const alternatives = [];
  const riskAlts = [];
  for (const code of riskCodes) {
    if (code === selCode) continue;
    const r = makeAlt('risk', code, CODES[code] || code, false, quote(code), { signalMomentumPct: momByCode[code] === undefined ? null : momByCode[code] });
    if (!r) continue;
    alternatives.push(r.row);
    riskAlts.push(r);
  }
  let equal3 = null;
  if (riskCodes.length) {
    const qs = riskCodes.map(code => quote(code));
    if (qs.every(Boolean)) {
      const avgRaw = qs.reduce((s, q) => s + q.assetReturnRaw, 0) / qs.length;
      const portRaw = avgRaw * INVEST_PCT;
      const diffRaw = selPortRaw - portRaw;
      equal3 = {
        role: 'equal3', code: null, name: riskCodes.length + '자산 동일비중', isSafe: false,
        weightPct: Math.round(100 / riskCodes.length * 100) / 100, cashPct,
        entryDate: null, entryPrice: null, entryBasis: null, latestDate: null, latestPrice: null,
        assetReturnPct: r2(avgRaw), returnPct: r2(portRaw),
        diffPctp: r2(diffRaw), diffWon: toWon(diffRaw), beatSelected: diffRaw > 0,
      };
      alternatives.push(equal3);
    }
  }
  let safeAlt = null;
  if (selCode !== SAFE) {
    const sr = makeAlt('safe', SAFE, CODES[SAFE] || SAFE, true, quote(SAFE), {});
    if (sr) { safeAlt = sr; alternatives.push(sr.row); }
  }
  out.alternatives = alternatives;

  function brief(r) {
    return r ? {
      code: r.row.code, name: r.row.name,
      returnPct: r.row.returnPct, assetReturnPct: r.row.assetReturnPct,
      diffPctp: r.row.diffPctp, diffWon: r.row.diffWon,
    } : null;
  }
  const sortedRisk = riskAlts.slice().sort((a, b) => a.portRaw - b.portRaw);
  const worst = sortedRisk.length ? sortedRisk[0] : null;
  const best = sortedRisk.length ? sortedRisk[sortedRisk.length - 1] : null;
  const sum = {
    selectedIsSafe: selCode === SAFE,
    avgDiffPctp: equal3 ? equal3.diffPctp : null,
    avgDiffWon: equal3 ? equal3.diffWon : null,
    avoidedCount: riskAlts.filter(r => r.diffRaw > 0).length,
    missedCount: riskAlts.filter(r => r.diffRaw < 0).length,
    worstRisk: brief(worst),
    bestRisk: brief(best),
    lossAvoided: (selCode === SAFE && worst && worst.diffRaw > 0) ? brief(worst) : null,
    missedUpside: (selCode === SAFE && best && best.diffRaw < 0) ? brief(best) : null,
    safeRef: safeAlt ? brief(safeAlt) : null,
    safeBeatsSelected: safeAlt ? safeAlt.diffRaw < 0 : null,
  };
  out.summary = sum;
  out.available = true;
  return out;
}

/* ───────────── 보조 방어 신호 (금리기준 · 추적손절) ─────────────
 * 25.3년(2001-09 ~ 2026-12) 듀얼 모멘텀 최적 지표 탐색에서 전반부·후반부 모두 기준선(126일 · 0% 기준)보다
 * 개선된 상위 2개 규칙을 보조 카드로만 보여 준다. 기본 3전략·오늘의 규칙 신호 계산은 바꾸지 않는다.
 *  ① 금리기준(Base_126d_rf): 월말 1등 126거래일 수익률 > ^IRX(미국 13주 국채) × 0.5 이면 진입, 아니면 단기채 대피.
 *  ② 추적손절(DM_126d_TrailStop15): 보유 중 일간 종가가 진입 후 최고 종가 대비 −15% 이하이면 다음 거래일 시가
 *     단기채 대피, 다음 월말 재진입.
 */

/** ^IRX 인용 정규화 — 없거나 잘못되면 0% 기준 폴백(문턱 0%). */
function normalizeRfQuote(rf) {
  const out = {
    available: false, irxAnnualPct: null, rfThresholdPct: 0, _thresholdRaw: 0,
    fetchedDate: null, source: null, note: RF_FALLBACK_NOTE,
  };
  if (!rf) return out;
  const raw = rf.irxAnnualPct;
  if (raw === null || raw === undefined || raw === '') return out;
  const p = Number(raw);
  if (!Number.isFinite(p) || p < 0 || p >= 100) return out;
  out.available = true;
  out.irxAnnualPct = r2(p);
  out._thresholdRaw = p * 0.5;
  out.rfThresholdPct = r2(p * 0.5);
  out.fetchedDate = rf.fetchedDate ? String(rf.fetchedDate) : null;
  out.source = rf.source ? String(rf.source) : null;
  out.note = null;
  return out;
}

/** ① 금리기준 — 월말 공식 신호일 기준 1등 모멘텀 vs ^IRX × 0.5 문턱. */
function buildRfFilter(data, fullCal, opts) {
  opts = opts || {};
  const riskCodes = Array.isArray(opts.riskCodes) && opts.riskCodes.length ? opts.riskCodes : RISK;
  const asOf = fullCal[fullCal.length - 1];
  const ends = monthEndDates(fullCal);
  const lastSignalDate = ends.length ? ends[ends.length - 1] : asOf;
  const sig = signalAt(data, lastSignalDate, riskCodes);
  const rf = normalizeRfQuote(opts.rf);
  const leaderCode = sig.best_code || null;
  const leaderName = leaderCode ? (CODES[leaderCode] || leaderCode) : null;
  const leaderRawPct = sig.best_m === null ? null : sig.best_m * 100;
  const leaderMomPct = leaderRawPct === null ? null : r2(leaderRawPct);
  const passes = leaderRawPct !== null && leaderRawPct > rf._thresholdRaw;
  const signalCode = passes ? leaderCode : SAFE;
  const baseCode = sig.target;
  const rfRef = DEFENSE_REFERENCE.rf;
  return {
    asOf, signalDate: lastSignalDate,
    irxAnnualPct: rf.irxAnnualPct,
    rfThresholdPct: rf.rfThresholdPct,
    fetchedDate: rf.fetchedDate,
    source: rf.source,
    available: rf.available,
    fallback: !rf.available,
    note: rf.note,
    ruleLabel: '월말 126거래일 모멘텀 1위 > ^IRX × 0.5(6개월 단기금리 문턱)이면 95% 투자, 아니면 KODEX 단기채권(153130) 대피',
    leader: leaderCode,
    leaderName,
    leaderMomPct,
    passesRfThreshold: passes,
    signal: passes ? leaderCode : 'CASH',
    signalCode,
    signalName: CODES[signalCode] || signalCode,
    signalIsSafe: !passes,
    baseSignal: baseCode,
    baseSignalName: CODES[baseCode] || baseCode,
    baseIsSafe: baseCode === SAFE,
    matchesBase: signalCode === baseCode,
    reference: rfRef,
    referenceText: '25.3년(' + rfRef.period + ') 적립식: 최종 22.39억 · XIRR +' + rfRef.xirrPct.toFixed(2) + '% · MDD ' + rfRef.mddPct.toFixed(1) + '% · 승률 ' + rfRef.winRatePct.toFixed(1) + '% · 손익비 ' + rfRef.profitFactor.toFixed(2) + ' · 휩쏘 ' + rfRef.whipsawCount + '건',
  };
}

/** ② 추적손절 −15% — 월말 공식 신호 자산 보유 중 일간 종가가 진입 후 최고 종가 대비 −15% 이하인지. */
function buildTrailStop15(data, fullCal, opts) {
  opts = opts || {};
  const riskCodes = Array.isArray(opts.riskCodes) && opts.riskCodes.length ? opts.riskCodes : RISK;
  const asOf = fullCal[fullCal.length - 1];
  const ends = monthEndDates(fullCal);
  const lastSignalDate = ends.length ? ends[ends.length - 1] : asOf;
  const sig = signalAt(data, lastSignalDate, riskCodes);
  const tr = DEFENSE_REFERENCE.trailStop15;
  const base = {
    stopPct: TRAIL_STOP_PCT,
    asOf, signalDate: lastSignalDate,
    ruleLabel: '보유 중 일간 종가가 진입 후 최고 종가 대비 −15% 이하이면 다음 거래일 시가 KODEX 단기채권(153130) 대피 · 다음 월말 재진입',
    reference: tr,
    referenceText: '25.3년(' + tr.period + ') 적립식: 최종 21.42억 · XIRR +' + tr.xirrPct.toFixed(2) + '% · MDD ' + tr.mddPct.toFixed(1) + '% · 승률 ' + tr.winRatePct.toFixed(1) + '% · 손익비 ' + tr.profitFactor.toFixed(2) + ' · 휩쏘 ' + tr.whipsawCount + '건',
  };

  if (sig.target === SAFE || !data[sig.target]) {
    return Object.assign({}, base, {
      status: 'CASH',
      isSafe: true,
      assetCode: SAFE,
      assetName: CODES[SAFE],
      message: '대피 중 — 추적손절 해당 없음',
      triggered: false,
      stoppedSinceEntry: false,
      stoppedDate: null,
      entryDate: null, entryClose: null,
      peakDate: null, peakClose: null,
      latestDate: asOf, latestClose: null,
      drawdownFromPeakPct: null, stopPrice: null, distanceToStopPct: null,
    });
  }

  const assetCode = sig.target;
  const asset = data[assetCode];
  const assetName = CODES[assetCode] || assetCode;
  const calIdx = new Map();
  for (let i = 0; i < fullCal.length; i++) calIdx.set(fullCal[i], i);

  // 월말 신호 목록과 각 신호의 목표 자산(최근 10년 구간).
  const endTargets = ends.map(e => signalAt(data, e, riskCodes).target);
  // 현재 같은 자산이 연속 선택된 마지막 구간의 첫 월말 신호.
  let streak = endTargets.length - 1;
  while (streak > 0 && endTargets[streak - 1] === assetCode) streak -= 1;
  const startSignalDate = ends.length ? ends[streak] : lastSignalDate;
  const startSignalIdx = calIdx.get(startSignalDate);
  const asOfIdx = fullCal.length - 1;
  let i0 = (startSignalIdx !== undefined && startSignalIdx + 1 < fullCal.length) ? startSignalIdx + 1 : startSignalIdx;
  if (i0 === undefined || i0 < 0) i0 = asOfIdx;

  // 월말 신호 실행일(다음 거래일) → 목표 자산. 같은 자산이면 재진입일.
  const execTargetByDay = new Map();
  for (let k = 0; k < ends.length; k++) {
    const ei = calIdx.get(ends[k]);
    if (ei !== undefined && ei + 1 < fullCal.length) execTargetByDay.set(ei + 1, endTargets[k]);
  }

  const aBars = asset.bars, aIdx = asset.idx;
  const stopMult = 1 - TRAIL_STOP_PCT / 100;
  let holding = false, pendingStop = false;
  let entryDate = null, entryClose = null, peakDate = null, peakClose = null;
  let latestDate = asOf, latestClose = null;
  let stopTriggerDate = null, exitedOut = false;

  for (let i = i0; i <= asOfIdx; i++) {
    const d = fullCal[i];
    const bi = aIdx.get(d);
    const c = bi === undefined ? null : aBars[bi].close;
    const isExecSame = execTargetByDay.get(i) === assetCode;

    // (1) 전일 종가 트리거 → 오늘 시가 대피 (오늘이 월말 재진입일이면 재진입이 우선).
    if (pendingStop) {
      if (isExecSame) { pendingStop = false; }
      else { holding = false; pendingStop = false; exitedOut = true; }
    }
    // (2) 같은 자산 재진입(또는 구간 첫 진입) — 진입일 종가에서 고점 추적 시작.
    if (!holding && c !== null && (i === i0 || isExecSame)) {
      holding = true; exitedOut = false; pendingStop = false;
      entryDate = d; entryClose = c; peakDate = d; peakClose = c;
    }
    if (c !== null) { latestDate = d; latestClose = c; }
    // (3) 종가 평가 — 최고 종가 갱신 후 −15% 이하면 다음 거래일 시가 대피 예약.
    if (holding && c !== null) {
      if (c > peakClose) { peakClose = c; peakDate = d; }
      if (c <= peakClose * stopMult) { pendingStop = true; stopTriggerDate = d; }
    }
  }

  const stopRaw = peakClose !== null ? peakClose * stopMult : null;
  const triggered = latestClose !== null && stopRaw !== null && latestClose <= stopRaw;
  const drawdownFromPeakPct = (latestClose !== null && peakClose > 0) ? r2((latestClose / peakClose - 1) * 100) : null;
  const distanceToStopPct = (latestClose !== null && stopRaw > 0) ? r2((latestClose / stopRaw - 1) * 100) : null;
  const status = holding ? 'HOLDING' : 'STOPPED';
  let message;
  if (status === 'HOLDING') {
    message = triggered
      ? '오늘 종가가 손절선 이하 — 다음 거래일 시가 단기채 대피 대상'
      : '보유 중 — 추적손절 미발동';
  } else {
    message = '추적손절 발동 후 단기채 대피 중 — 다음 월말 재진입';
  }
  return Object.assign({}, base, {
    status,
    isSafe: false,
    assetCode, assetName,
    message,
    entryDate, entryClose: entryClose === null ? null : r2(entryClose),
    peakDate, peakClose: peakClose === null ? null : r2(peakClose),
    latestDate, latestClose: latestClose === null ? null : r2(latestClose),
    drawdownFromPeakPct,
    stopPrice: stopRaw === null ? null : r2(stopRaw),
    triggered,
    distanceToStopPct,
    stoppedSinceEntry: exitedOut,
    stoppedDate: exitedOut ? stopTriggerDate : null,
  });
}

/** ①·② 보조 방어 신호 묶음 — buildPayload 응답의 rfFilter · trailStop15. */
function buildDefenseSignals(data, fullCal, opts) {
  opts = opts || {};
  const riskCodes = Array.isArray(opts.riskCodes) && opts.riskCodes.length ? opts.riskCodes : RISK;
  const rfFilter = buildRfFilter(data, fullCal, { riskCodes, rf: opts.rf });
  const trailStop15 = buildTrailStop15(data, fullCal, { riskCodes });
  return { rfFilter, trailStop15, reference: DEFENSE_REFERENCE };
}

/** ③ 세계 지수 혼합 오늘의 규칙 — 목표 비중 50/30/20과 다음 연 1회 리밸런싱 안내. */
function buildGlobalMixGuide(data, fullCal) {
  const asOf = fullCal[fullCal.length - 1];
  const weights = MIX_WEIGHTS.map(w => {
    const a = data[w.code];
    let price = null;
    if (a) { const bi = a.idx.get(asOf); price = bi === undefined ? null : a.bars[bi].close; }
    return { code: w.code, name: CODES[w.code] || w.name, weightPct: w.weightPct, price, priceDate: asOf };
  });
  const y = Number(asOf.slice(0, 4)) || new Date().getFullYear();
  const nextYear = y + 1;
  return {
    asOf,
    weights,
    nextRebalance: {
      year: String(nextYear),
      checkLabel: nextYear + '년 첫 거래일 시가',
      executionLabel: nextYear + '년 첫 거래일 시가에 목표 비중 50/30/20으로 리밸런싱',
      text: '매년 첫 거래일 시가에 목표 비중(TIGER 미국S&P500 50% · TIGER 미국나스닥100 30% · KODEX 200 20%)으로 연 1회 리밸런싱합니다. 다음 리밸런싱: ' + nextYear + '년 첫 거래일 시가.',
    },
    ruleText: '매월 첫 거래일 시가 직전 월 적립금 입금 → S&P500 50% · 나스닥100 30% · KODEX 200 20% 분할 매수 · 매년 첫 거래일 시가에 목표 비중으로 연 1회 리밸런싱(매수·매도 0.015%, 증권거래세 0%)',
    buyFeePct: BUY_FEE_PCT,
  };
}

/* ───────────── 전체 응답 조립 ───────────── */

function requireAllAssets(data, goldCode) {
  const gold = GOLD_OPTIONS[goldCode] ? goldCode : DEFAULT_GOLD;
  const need = [BENCH, NASDAQ, SP500, SAFE, gold];
  const missing = need.filter(code => !data[code]);
  if (missing.length) {
    throw new Error('듀얼 모멘텀 ETF 일봉이 없습니다: ' + missing.map(c => c + ' ' + (CODES[c] || c)).join(', '));
  }
}

/** 자산 메타 — proxy(대체 데이터) 구간과 실제 상장일을 정리한다. */
function buildAssetMeta(data, code, base, periodStart) {
  const a = data[code];
  const bars = a ? a.bars : [];
  const proxyBars = bars.filter(b => b.proxy);
  const realBars = bars.filter(b => !b.proxy);
  const meta = Object.assign({}, base || {}, {
    code, name: CODES[code] || (base && base.name) || code,
    proxyUsed: proxyBars.length > 0,
    proxyBars: proxyBars.length,
    proxyStart: proxyBars.length ? proxyBars[0].date : null,
    proxyEnd: proxyBars.length ? proxyBars[proxyBars.length - 1].date : null,
    // listingDate는 상장 전 대체 구간이 있을 때만 의미가 있다(132030처럼 처음부터 실제 일봉이면 null).
    listingDate: proxyBars.length && realBars.length ? realBars[0].date : null,
    realStartDate: realBars.length ? realBars[0].date : null,
  });
  if (proxyBars.length) {
    const pe = proxyBars[proxyBars.length - 1].date;
    const lastDate = bars[bars.length - 1].date;
    const firstPeriod = periodStart || extrasFirstDate(data);
    const ps = proxyBars[0].date < firstPeriod ? firstPeriod : proxyBars[0].date;
    meta.proxyRange = { start: ps, end: pe };
    meta.proxyRangeLabel = ps.slice(0, 7) + ' ~ ' + pe.slice(0, 7);
    meta.lastDate = lastDate;
  }
  return meta;
}
function extrasFirstDate(data) {
  let min = null;
  for (const code of Object.keys(data)) {
    const d = data[code].bars[0].date;
    if (!min || d < min) min = d;
  }
  return min || '';
}

function buildCurveOut(dm, bm, nd, mix) {
  const dmIdx = curveSampleIndices(dm.curve.length, CURVE_STEP);
  const bmIdx = curveSampleIndices(bm.curve.length, CURVE_STEP);
  const dmCurve = dmIdx.map(i => {
    const p = dm.curve[i];
    return {
      date: p.date, equity: p.equity, principal: p.total_principal,
      holdingCode: p.holding_code, isSafe: p.holding_code === SAFE,
    };
  });
  const dmDd = dmIdx.map(i => {
    const p = dm.curve[i];
    return { date: p.date, ddPct: p.drawdown_nav_pct, ddRawPct: p.drawdown_raw_pct };
  });
  const bmCurve = bmIdx.map(i => {
    const p = bm.curve[i];
    return { date: p.date, equity: p.equity, principal: p.total_principal };
  });
  const bmDd = bmIdx.map(i => {
    const p = bm.curve[i];
    return { date: p.date, ddPct: p.drawdown_nav_pct, ddRawPct: p.drawdown_raw_pct };
  });
  function simpleCurve(run) {
    const idx = curveSampleIndices(run.curve.length, CURVE_STEP);
    return {
      curve: idx.map(i => { const p = run.curve[i]; return { date: p.date, equity: p.equity, principal: p.total_principal }; }),
      dd: idx.map(i => { const p = run.curve[i]; return { date: p.date, ddPct: p.drawdown_nav_pct, ddRawPct: p.drawdown_raw_pct }; }),
      points: idx.length,
    };
  }
  const ndOut = simpleCurve(nd || bm);
  const mixOut = simpleCurve(mix || bm);
  return {
    dmCurve, dmDd, bmCurve, bmDd,
    ndCurve: ndOut.curve, ndDd: ndOut.dd,
    mixCurve: mixOut.curve, mixDd: mixOut.dd,
    points: dmIdx.length, fullPoints: dm.curve.length,
  };
}

function diffPair(a, b) {
  return {
    finalEquityDiff: a.final_equity - b.final_equity,
    finalEquityDiffPct: b.final_equity > 0 ? r2((a.final_equity / b.final_equity - 1) * 100) : null,
    returnPctDiff: (a.return_on_principal_pct === null || b.return_on_principal_pct === null) ? null : r2(a.return_on_principal_pct - b.return_on_principal_pct),
    xirrDiffPctp: (a.xirr_pct === null || b.xirr_pct === null) ? null : r2(a.xirr_pct - b.xirr_pct),
    mddDiffPctp: r2(a.mdd_nav_pct - b.mdd_nav_pct),
  };
}

/**
 * buildPayload(seriesByCode, { initial, monthly, gold }) — GET /api/dual-momentum 응답 본문.
 *  3전략 탭: ① 나스닥100(133690 100% 적립) · ② 듀얼 모멘텀 최신(411060/132030 토글) · ③ 세계 지수 혼합(50/30/20 연 1회 리밸런싱)
 *  + 참고 KODEX 200 단순 적립식. gold 미지정 시 기본 411060(ACE KRX금현물, 환노출).
 */
function buildPayload(seriesByCode, opts) {
  opts = opts || {};
  const params = clampParams(
    opts.initial === undefined ? undefined : opts.initial,
    opts.monthly === undefined ? undefined : opts.monthly
  );
  const initial = params.initial;
  const monthly = params.monthly;
  const goldParam = parseGold(opts.gold);
  const goldCode = goldParam.code;
  const goldOpt = GOLD_OPTIONS[goldCode];
  const riskCodes = riskCodesForGold(goldCode);
  const data = normalizeSeries(seriesByCode);
  requireAllAssets(data, goldCode);

  const fullCal = unionCalendar(data);
  const calendar = fullCal.slice(-BACKTEST_DAYS);
  if (calendar.length < LOOKBACK + 10) {
    throw new Error('공통 거래일이 부족합니다 (' + calendar.length + '일)');
  }
  const periodStart = calendar[0];
  const endDate = calendar[calendar.length - 1];

  const dm = runDualMomentum(data, calendar, { initial, monthly, riskCodes });
  const bm = runBenchmarkKodex200(data, calendar, { initial, monthly });
  const nd = runBenchmarkDca(data, calendar, { initial, monthly, code: NASDAQ });
  const mix = runGlobalMix(data, calendar, { initial, monthly });
  const curves = buildCurveOut(dm, bm, nd, mix);

  const endHold = dm.end_holding;
  const endHoldPx = endHold ? data[endHold.code].bars[data[endHold.code].idx.get(endDate)].close : null;
  const endHoldVal = endHold ? endHold.qty * endHoldPx : 0;
  const bmEndPx = data[BENCH].bars[data[BENCH].idx.get(endDate)].close;
  const bmEndVal = bm.end_qty * bmEndPx;
  const ndEndPx = data[NASDAQ].bars[data[NASDAQ].idx.get(endDate)].close;
  const ndEndVal = nd.end_qty * ndEndPx;

  const dualMomentum = {
    finalEquity: dm.final_equity,
    netProfit: dm.net_profit,
    returnPct: r2(dm.return_on_principal_pct),
    xirrPct: r2(dm.xirr_pct),
    mddTwrPct: r2(dm.mdd_nav_pct),
    mddSimplePct: r2(dm.mdd_raw_pct),
    switchCount: dm.switch_trades.length,
    closedCount: dm.closed_count,
    wins: dm.wins,
    losses: dm.losses,
    winRatePct: r2(dm.win_rate_pct),
    totalFees: r2(dm.total_fees),
    totalTax: r2(dm.total_tax),
    goldCode, goldName: goldOpt.name,
    finalHoldings: endHold ? {
      code: endHold.code, name: CODES[endHold.code] || endHold.code, qty: endHold.qty,
      price: endHoldPx, value: endHoldVal,
      weightPct: dm.final_equity > 0 ? r2(endHoldVal / dm.final_equity * 100) : null,
    } : null,
    endCash: r2(dm.end_cash),
    curve: curves.dmCurve,
    ddCurve: curves.dmDd,
    safeSpans: safeHoldingSpans(dm.curve),
    yearly: buildYearly(dm.curve, bm.curve, { nasdaq100: nd.curve, globalMix: mix.curve }),
    switches: buildSwitches(dm),
  };

  const kodex200 = {
    finalEquity: bm.final_equity,
    netProfit: bm.net_profit,
    returnPct: r2(bm.return_on_principal_pct),
    xirrPct: r2(bm.xirr_pct),
    mddTwrPct: r2(bm.mdd_nav_pct),
    mddSimplePct: r2(bm.mdd_raw_pct),
    totalFees: r2(bm.total_fees),
    totalTax: r2(bm.total_tax),
    depositCount: bm.deposit_count,
    finalHoldings: {
      code: BENCH, name: CODES[BENCH], qty: bm.end_qty,
      price: bmEndPx, value: bmEndVal,
      weightPct: bm.final_equity > 0 ? r2(bmEndVal / bm.final_equity * 100) : null,
    },
    endCash: r2(bm.end_cash),
    curve: curves.bmCurve,
    ddCurve: curves.bmDd,
    yearly: buildYearly(bm.curve, bm.curve).map(r => ({
      year: r.year, date: r.date, principal: r.principal,
      equity: r.bmEquity, yearRetPct: r.dmYearRetPct, cumRetPct: r.dmCumRetPct,
    })),
  };

  const nasdaq100 = {
    code: NASDAQ, name: CODES[NASDAQ],
    finalEquity: nd.final_equity,
    netProfit: nd.net_profit,
    returnPct: r2(nd.return_on_principal_pct),
    xirrPct: r2(nd.xirr_pct),
    mddTwrPct: r2(nd.mdd_nav_pct),
    mddSimplePct: r2(nd.mdd_raw_pct),
    totalFees: r2(nd.total_fees),
    totalTax: r2(nd.total_tax),
    depositCount: nd.deposit_count,
    finalHoldings: {
      code: NASDAQ, name: CODES[NASDAQ], qty: nd.end_qty,
      price: ndEndPx, value: ndEndVal,
      weightPct: nd.final_equity > 0 ? r2(ndEndVal / nd.final_equity * 100) : null,
    },
    endCash: r2(nd.end_cash),
    curve: curves.ndCurve,
    ddCurve: curves.ndDd,
    yearly: buildYearly(nd.curve, nd.curve).map(r => ({
      year: r.year, date: r.date, principal: r.principal,
      equity: r.dmEquity, yearRetPct: r.dmYearRetPct, cumRetPct: r.dmCumRetPct,
    })),
  };

  const globalMix = {
    name: '세계 지수 혼합',
    weights: MIX_WEIGHTS.map(w => ({ code: w.code, name: CODES[w.code] || w.name, weightPct: w.weightPct })),
    finalEquity: mix.final_equity,
    netProfit: mix.net_profit,
    returnPct: r2(mix.return_on_principal_pct),
    xirrPct: r2(mix.xirr_pct),
    mddTwrPct: r2(mix.mdd_nav_pct),
    mddSimplePct: r2(mix.mdd_raw_pct),
    totalFees: r2(mix.total_fees),
    totalTax: r2(mix.total_tax),
    depositCount: mix.deposit_count,
    rebalanceCount: mix.rebalances.length,
    rebalances: mix.rebalances.map(r => ({
      date: r.date, totalOpen: r2(r.totalOpen), turnover: r2(r.turnover),
      sells: r.sells, buys: r.buys,
      beforeVals: r.beforeVals, afterVals: r.afterVals,
    })),
    finalHoldings: mix.end_holdings.map(h => ({
      code: h.code, name: h.name, qty: h.qty, price: h.price, value: h.value,
      weightPct: h.weightPct === null ? null : r2(h.weightPct),
    })),
    endCash: r2(mix.end_cash),
    curve: curves.mixCurve,
    ddCurve: curves.mixDd,
    yearly: buildYearly(mix.curve, mix.curve).map(r => ({
      year: r.year, date: r.date, principal: r.principal,
      equity: r.dmEquity, yearRetPct: r.dmYearRetPct, cumRetPct: r.dmCumRetPct,
    })),
  };

  const diff = diffPair(dm, bm);
  const diffNasdaq = diffPair(dm, nd);
  const diffGlobalMix = diffPair(dm, mix);

  const todayGuide = buildTodayGuide(data, fullCal, { riskCodes, goldCode });
  const monthAttribution = buildMonthAttribution(data, fullCal, { riskCodes, goldCode });
  const globalMixGuide = buildGlobalMixGuide(data, fullCal);
  const defense = buildDefenseSignals(data, fullCal, { riskCodes, goldCode, rf: opts.rf });

  // 금 ETF 선택 메타 — 411060은 상장 전 구간(proxy)을 대체 데이터(GC=F×USD/KRW)로 채웠다.
  const goldMeta = buildAssetMeta(data, goldCode, goldOpt, periodStart);
  goldMeta.hedge = !!goldOpt.hedge;
  goldMeta.recommended = !!goldOpt.recommended;
  goldMeta.label = goldOpt.label;
  goldMeta.toggleLabel = goldOpt.toggleLabel;
  goldMeta.shortName = goldOpt.shortName;
  goldMeta.proxyNote = goldMeta.proxyUsed
    ? ('상장 전(' + goldMeta.proxyRangeLabel + ')은 대체 데이터(국제 금×환율) + 상장일 배율 연속 맞춤')
    : null;

  const goldComparison = {};
  for (const gc of GOLD_CODES) {
    if (!data[gc]) continue;
    const gOpt = GOLD_OPTIONS[gc];
    let runG = null, guideG = null;
    if (gc === goldCode) { runG = dm; guideG = todayGuide; }
    else {
      const rCodes = riskCodesForGold(gc);
      runG = runDualMomentum(data, calendar, { initial, monthly, riskCodes: rCodes });
      guideG = buildTodayGuide(data, fullCal, { riskCodes: rCodes, goldCode: gc });
    }
    const metaG = buildAssetMeta(data, gc, gOpt, periodStart);
    goldComparison[gc] = {
      code: gc, name: gOpt.name, shortName: gOpt.shortName, label: gOpt.label, toggleLabel: gOpt.toggleLabel,
      hedge: !!gOpt.hedge, recommended: !!gOpt.recommended,
      proxyUsed: metaG.proxyUsed,
      proxyNote: metaG.proxyUsed ? ('상장 전(' + metaG.proxyRangeLabel + ')은 대체 데이터(국제 금×환율) + 상장일 배율 연속 맞춤') : null,
      finalEquity: runG.final_equity,
      netProfit: runG.net_profit,
      returnPct: r2(runG.return_on_principal_pct),
      xirrPct: r2(runG.xirr_pct),
      mddTwrPct: r2(runG.mdd_nav_pct),
      switchCount: runG.switch_trades.length,
      todaySignalCode: guideG.signalTarget.code,
      todaySignalName: guideG.signalTarget.name,
      todaySignalIsSafe: guideG.signalTarget.isSafe,
      todaySignalMomentumPct: guideG.signalTarget.bestMomentumPct,
      todayLiveCode: guideG.liveTarget.code,
      todayLiveName: guideG.liveTarget.name,
      todayLiveIsSafe: guideG.liveTarget.isSafe,
      todayLiveMomentumPct: guideG.liveTarget.bestMomentumPct,
      todayDiffers: guideG.differs,
      differs: guideG.differs,
    };
  }

  const sp500Meta = buildAssetMeta(data, SP500, {
    name: CODES[SP500], proxyTicker: '143850', proxyName: 'TIGER 미국S&P500선물(H)',
  }, periodStart);
  sp500Meta.proxyNote = sp500Meta.proxyUsed
    ? ('상장 전(' + sp500Meta.proxyRangeLabel + ')은 TIGER 미국S&P500선물(H)(143850) 대체 데이터 + 상장일 배율 연속 맞춤')
    : null;

  const barInfo = {};
  for (const code of Object.keys(data)) {
    const a = data[code];
    barInfo[code] = {
      name: CODES[code] || a.name, bars: a.bars.length,
      startDate: a.bars[0].date, endDate: a.bars[a.bars.length - 1].date,
      proxyBars: a.bars.filter(b => b.proxy).length,
    };
  }

  const tabs = [
    { key: 'nasdaq100', label: '나스닥100', sub: 'TIGER 미국나스닥100(133690) 100% 월 적립' },
    { key: 'dualMomentum', label: '듀얼 모멘텀 (최신)', sub: '126거래일 모멘텀 95% 투자·5% 현금 · 금 ETF ' + goldOpt.label },
    { key: 'globalMix', label: '세계 지수 혼합', sub: 'S&P500 50% + 나스닥100 30% + KODEX 200 20% · 연 1회 리밸런싱' },
  ];

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    asOf: endDate,
    params: {
      initial, monthly,
      gold: goldCode,
      goldValid: goldParam.valid,
      goldRequested: goldParam.requested,
      goldOptions: GOLD_CODES.map(gc => Object.assign({}, GOLD_OPTIONS[gc])),
      defaultGold: DEFAULT_GOLD,
      initialClamped: params.initialClamped, monthlyClamped: params.monthlyClamped, clamped: params.clamped,
      initialRange: [MIN_INITIAL, MAX_INITIAL], monthlyRange: [MIN_MONTHLY, MAX_MONTHLY],
      defaults: { initial: DEFAULT_INITIAL, monthly: DEFAULT_MONTHLY },
    },
    tabs,
    defaultTab: 'dualMomentum',
    gold: goldMeta,
    goldComparison,
    sp500: sp500Meta,
    accounting: ACCOUNT_ASSUMPTION,
    todayGuide,
    monthAttribution,
    globalMixGuide,
    rfFilter: defense.rfFilter,
    trailStop15: defense.trailStop15,
    defenseSignals: {
      reference: DEFENSE_REFERENCE,
      rfFilter: defense.rfFilter,
      trailStop15: defense.trailStop15,
    },
    simulation: {
      initial, monthly,
      periodStart,
      periodEnd: endDate,
      tradingDays: calendar.length,
      totalPrincipal: dm.total_principal,
      depositCount: dm.deposit_count,
      depositTotal: dm.total_principal - initial,
      depositFirstDate: dm.deposit_events.length ? dm.deposit_events[0].date : null,
      depositLastDate: dm.deposit_events.length ? dm.deposit_events[dm.deposit_events.length - 1].date : null,
      dualMomentum,
      nasdaq100,
      globalMix,
      kodex200,
      diff,
      diffNasdaq,
      diffGlobalMix,
    },
    strategy: {
      name: '글로벌 듀얼 모멘텀 적립식',
      benchmarkName: 'TIGER 미국나스닥100 단순 적립식',
      benchmarks: [{ code: NASDAQ, name: CODES[NASDAQ] }, { code: BENCH, name: CODES[BENCH] }],
      gold: goldMeta,
      sp500: sp500Meta,
      mixWeights: MIX_WEIGHTS.map(w => ({ code: w.code, name: CODES[w.code] || w.name, weightPct: w.weightPct })),
      accountAssumption: ACCOUNT_ASSUMPTION,
      rules: RULES,
      feePct: BUY_FEE_PCT,
      roundTripFeePct: 0.03,
    },
    meta: {
      curveSampling: {
        step: CURVE_STEP, method: 'weekly(5거래일 간격) + 마지막 날',
        points: curves.points, fullPoints: curves.fullPoints,
        note: '응답 곡선만 주간 샘플 — 최종 평가액·MDD·연도별 수익률·교체 일지는 일봉 전체 기준',
      },
      bars: barInfo,
      goldCode,
      fullCalendarStart: fullCal[0],
      fullCalendarEnd: fullCal[fullCal.length - 1],
      fullCalendarDays: fullCal.length,
      lookbackDays: LOOKBACK,
      investPct: 95,
      ret1mBars: RET_1M_BARS,
    },
    disclaimer: DISCLAIMER,
  };
}

/* ───────────── CSV 매매 일지 ───────────── */

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
function csvLine(cells) { return cells.map(csvCell).join(','); }
function f2(v) { return v === null || v === undefined || !isFinite(v) ? '' : Number(v).toFixed(2); }
function f0(v) { return v === null || v === undefined || !isFinite(v) ? '' : String(Math.round(v)); }

const CSV_HEADERS = [
  '회차', '체결일', '신호일', '구분', '목표자산',
  '매도자산코드', '매도자산', '매도수량', '매도가', '매도금액', '매도수수료',
  '매수자산코드', '매수자산', '매수수량', '매수가', '매수금액', '매수수수료',
  '당월입금', '누적원금',
  '보유거래일', '보유달력일', '구간손익금', '구간수익률(%)',
  '모멘텀_기준일', '모멘텀_KODEX200(%)', '모멘텀_나스닥100(%)', '모멘텀_골드(%)',
  '모멘텀_최고자산', '모멘텀_최고(%)', '목표판정',
  '체결후현금', '체결후보유수량', '당일종가', '당일종가_보유평가액', '당일종가_총평가액', '보유비중(%)',
  '비고',
];

/**
 * buildCsv(seriesByCode, { initial, monthly, gold }) — UTF-8 BOM 포함 전체 매매 일지 CSV
 * (초기자본 + 월별 적립/교체 이벤트 + 기말평가). 열 구성은 export.py의 CSV와 동일.
 * gold=132030은 기존 CSV와 바이트 동일(헤더·행 동일), gold=411060은 해당 금 ETF 모멘텀으로 계산.
 */
function buildCsv(seriesByCode, opts) {
  opts = opts || {};
  const params = clampParams(opts.initial, opts.monthly);
  const initial = params.initial, monthly = params.monthly;
  const goldParam = parseGold(opts.gold);
  const goldCode = goldParam.code;
  const data = normalizeSeries(seriesByCode);
  requireAllAssets(data, goldCode);
  const fullCal = unionCalendar(data);
  const calendar = fullCal.slice(-BACKTEST_DAYS);
  if (calendar.length < LOOKBACK + 10) throw new Error('공통 거래일이 부족합니다 (' + calendar.length + '일)');

  const dm = runDualMomentum(data, calendar, { initial, monthly, riskCodes: riskCodesForGold(goldCode) });

  function closeOn(code, date) {
    const a = data[code];
    if (!a) return null;
    const bi = a.idx.get(date);
    return bi === undefined ? null : a.bars[bi].close;
  }

  const ends = monthEndDates(fullCal);
  const btEnds = ends.filter(d => d >= calendar[0]);
  const firstSignalDate = btEnds.length ? btEnds[0] : '';
  const rows = [];

  rows.push({
    '회차': 0, '체결일': calendar[0], '신호일': '', '구분': '초기자본', '목표자산': '',
    '당월입금': f0(initial), '누적원금': f0(initial),
    '비고': '초기 자본 ' + wonTeX(initial) + '원 입금(첫 월말 신호 ' + firstSignalDate + ' 종가까지 현금 보유)',
  });

  dm.events.forEach((e, idx) => {
    const sig = e.signal;
    const sell = e.sell;
    const mom = {};
    for (const m of sig.mom) mom[m.code] = m.momentum;
    const target = e.buy_code;
    const bestName = sig.best_code ? CODES[sig.best_code] : '';
    const bestPct = sig.best_m !== null && sig.best_m !== undefined ? sig.best_m * 100 : null;
    const judge = bestPct !== null && sig.best_m > 0
      ? '최고 모멘텀 ' + bestName + ' ' + (bestPct > 0 ? '+' : '') + bestPct.toFixed(2) + '% > 0% → 95% 투자'
      : '모든 위험자산 모멘텀 ≤ 0% → KODEX 단기채권 95% 대피';
    let note;
    if (e.type === '자산교체') {
      note = sell
        ? ('자산교체 — ' + sell.name + ' 전량 매도 후 ' + CODES[target] + ' 95% 매수')
        : ('최초 진입 — 현금에서 ' + CODES[target] + ' 95% 매수');
    } else {
      note = e.buy_qty > 0
        ? ('동일자산 적립매수 — 95% 목표까지 ' + e.buy_qty + '주 추가 매수')
        : '보유 비중 이미 95% 초과 — 추가 매수 없음(적립금 현금 유보)';
    }
    const closePrice = e.holding_code_after ? closeOn(e.holding_code_after, e.exec_date) : null;
    const momPct = c => (mom[c] === null || mom[c] === undefined) ? '' : f2(mom[c] * 100);
    rows.push({
      '회차': idx + 1,
      '체결일': e.exec_date,
      '신호일': sig.signal_date,
      '구분': e.type,
      '목표자산': CODES[target],
      '매도자산코드': sell ? sell.code : '',
      '매도자산': sell ? sell.name : '',
      '매도수량': sell ? sell.qty : '',
      '매도가': sell ? f2(sell.price) : '',
      '매도금액': sell ? f2(sell.gross) : '',
      '매도수수료': sell ? f2(sell.fee) : '',
      '매수자산코드': e.buy_qty > 0 ? target : (e.type === '자산교체' ? target : ''),
      '매수자산': e.buy_qty > 0 ? CODES[target] : '',
      '매수수량': e.buy_qty,
      '매수가': f2(e.buy_price),
      '매수금액': f2(e.buy_gross),
      '매수수수료': f2(e.buy_fee),
      '당월입금': f0(e.deposit),
      '누적원금': f0(e.total_principal),
      '보유거래일': e.holding_days === null || e.holding_days === undefined ? '' : f0(e.holding_days),
      '보유달력일': e.holding_cal_days === null || e.holding_cal_days === undefined ? '' : f0(e.holding_cal_days),
      '구간손익금': e.pnl === null || e.pnl === undefined ? '' : f2(e.pnl),
      '구간수익률(%)': e.pnl_pct === null || e.pnl_pct === undefined ? '' : f2(e.pnl_pct),
      '모멘텀_기준일': sig.signal_date,
      '모멘텀_KODEX200(%)': momPct('069500'),
      '모멘텀_나스닥100(%)': momPct('133690'),
      '모멘텀_골드(%)': momPct(goldCode),
      '모멘텀_최고자산': bestName,
      '모멘텀_최고(%)': f2(bestPct),
      '목표판정': judge,
      '체결후현금': f2(e.cash_after),
      '체결후보유수량': e.holding_qty_after,
      '당일종가': f2(closePrice),
      '당일종가_보유평가액': f2(e.holding_value_close),
      '당일종가_총평가액': f2(e.equity_close),
      '보유비중(%)': e.equity_close > 0 ? f2(e.holding_value_close / e.equity_close * 100) : '',
      '비고': note,
    });
  });

  const last = dm.curve[dm.curve.length - 1];
  const endCode = last.holding_code;
  const endClose = closeOn(endCode, last.date);
  rows.push({
    '회차': '기말', '체결일': last.date, '신호일': '', '구분': '기말평가', '목표자산': CODES[endCode],
    '누적원금': f0(last.total_principal),
    '체결후현금': f2(last.cash),
    '체결후보유수량': last.holding_qty,
    '당일종가': f2(endClose),
    '당일종가_보유평가액': f2(last.invested),
    '당일종가_총평가액': f2(last.equity),
    '보유비중(%)': last.equity > 0 ? f2(last.invested / last.equity * 100) : '',
    '비고': '기말 평가(' + last.date + ' 종가) — 평가액 ' + wonTeX(last.equity) + '원, 누적원금 대비 ' +
      (last.total_principal > 0 ? ((last.equity / last.total_principal - 1) * 100 > 0 ? '+' : '') + ((last.equity / last.total_principal - 1) * 100).toFixed(2) + '%' : '—'),
  });

  const lines = [csvLine(CSV_HEADERS)];
  for (const r of rows) lines.push(csvLine(CSV_HEADERS.map(h => r[h] === undefined ? '' : r[h])));
  const csv = '\uFEFF' + lines.join('\r\n') + '\r\n';
  const filename = 'dual-momentum-dca-' + Math.round(initial) + '-' + Math.round(monthly) + '-' + goldCode + '.csv';
  return { ok: true, csv, rowCount: rows.length, filename, initial, monthly, gold: goldCode };
}

module.exports = {
  CODES, GOLD_OPTIONS, GOLD_CODES, DEFAULT_GOLD, BASE_RISK, RISK, SAFE, BENCH, NASDAQ, SP500, MIX_WEIGHTS, ACCOUNT_ASSUMPTION,
  LOOKBACK, INVEST_PCT, BUY_FEE, SELL_FEE, TAX,
  DEFAULT_INITIAL, DEFAULT_MONTHLY, MAX_INITIAL, MAX_MONTHLY,
  BACKTEST_DAYS, FETCH_BARS, CURVE_STEP, RET_1M_BARS, DISCLAIMER, RULES,
  RF_FALLBACK_NOTE, TRAIL_STOP_PCT, DEFENSE_REFERENCE,
  parseGold, riskCodesForGold,
  clampParams, normalizeSeries, unionCalendar, momentumAt, signalAt, xirr,
  runDualMomentum, runBenchmarkDca, runBenchmarkKodex200, runGlobalMix, curveSampleIndices, safeHoldingSpans,
  buildYearly, buildSwitches, buildTodayGuide, buildMonthAttribution, buildGlobalMixGuide, monthEndDates, buildPayload, buildCsv,
  MONTH_EXAMPLE_AMOUNT,
  normalizeRfQuote, buildRfFilter, buildTrailStop15, buildDefenseSignals,
  CSV_HEADERS,
};
