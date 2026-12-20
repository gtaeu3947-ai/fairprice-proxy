/**
 * 글로벌 듀얼 모멘텀 적립식(초기 자본 + 매월 첫 거래일 시가 직전 적립) ·
 * 오늘의 매수 가이드 · CSV 매매 일지 계산 모듈 (서버 전용, 순수 함수).
 *
 * 규칙(기존 jelly-strategy.js backtestDualMomentum 과 동일):
 *  · 자산 풀: KODEX 200(069500) · TIGER 미국나스닥100(133690) · KODEX 골드선물(H)(132030)
 *    vs 안전자산 KODEX 단기채권(153130)
 *  · 매월 마지막 거래일 종가에 각 위험자산의 최근 126거래일 수익률을 계산
 *    → 최고 모멘텀 > 0%면 그 자산에 총자산의 95% 투자(5% 현금), ≤ 0%면 153130(단기채)에 95% 대피
 *  · 현재 보유와 목표가 같으면 전량 매도/재매수 없이 새로 들어온 현금만 매수해 95% 비중 유지
 *  · 목표가 바뀌면 다음 거래일 시가에 전량 매도 → 전량 매수 (매수 0.015% · 매도 0.015% · 거래세 0%)
 *  · 매월 첫 거래일 시가 직전에 월 적립금 입금(2016-11 ~ )
 *  · 비교군: 같은 초기 자본 + 월 적립금을 KODEX 200 단순 적립식(매수 0.015%)으로 매수
 *  · 미래 참조 금지: i일(월말) 종가 신호 → i+1일 시가 체결
 *
 * 모든 숫자는 공개 일봉 실데이터 계산값이다. 실제 주문 API는 호출하지 않는다.
 */
'use strict';

const CODES = {
  '069500': 'KODEX 200',
  '133690': 'TIGER 미국나스닥100',
  '132030': 'KODEX 골드선물(H)',
  '153130': 'KODEX 단기채권',
};
const RISK = ['069500', '133690', '132030'];
const SAFE = '153130';
const BENCH = '069500';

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
  safeAsset: { code: SAFE, name: CODES[SAFE] },
  benchmark: { code: BENCH, name: CODES[BENCH] },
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

/** seriesByCode → { code: { code, name, bars, idx: Map(date→index) } } (날짜 오름차순·중복 제거) */
function normalizeSeries(seriesByCode) {
  const out = {};
  for (const code of Object.keys(CODES)) {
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
      if (!(bar.close > 0) || !(bar.open > 0) || !isFinite(bar.close) || !isFinite(bar.open)) continue;
      byDate.set(bar.date, bar);
    }
    const bars = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (!bars.length) continue;
    const idx = new Map();
    bars.forEach((b, i) => idx.set(b.date, i));
    out[code] = { code, name: src.name || CODES[code], bars, idx };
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
function signalAt(data, date) {
  const mom = [];
  let bestCode = null, bestM = -Infinity;
  for (const code of RISK) {
    const m = momentumAt(data[code], date);
    mom.push({ code, name: CODES[code], momentum: m });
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
      pending = signalAt(data, date);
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

/* ───────────── 비교군: KODEX 200 단순 적립식 ───────────── */

function runBenchmarkKodex200(data, calendar, opts) {
  opts = opts || {};
  const initial = Number.isFinite(Number(opts.initial)) ? Number(opts.initial) : DEFAULT_INITIAL;
  const monthly = Number.isFinite(Number(opts.monthly)) ? Number(opts.monthly) : DEFAULT_MONTHLY;
  const a = data[BENCH];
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
    initial, monthly,
    final_equity: finalEquity,
    total_principal: totalPrincipal,
    net_profit: finalEquity - totalPrincipal,
    return_on_principal_pct: pctOf(finalEquity, totalPrincipal),
    xirr_pct: xirrRate === null ? null : xirrRate * 100,
    mdd_nav_pct: mddNav,
    mdd_raw_pct: mddRaw,
    total_fees: totalFees,
    deposit_count: events.filter(e => e.type === '적립매수').length,
    events, curve,
    end_qty: qty,
    end_cash: cash,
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

/** 연도별 원금·평가액·수익률 (2016~2026) — 일봉 전체 곡선 기준, export.py와 동일 공식. */
function buildYearly(dmCurve, bmCurve) {
  const years = Array.from(new Set(dmCurve.map(p => p.date.slice(0, 4)))).sort();
  const dmByDate = new Map(dmCurve.map(p => [p.date, p]));
  const bmByDate = new Map(bmCurve.map(p => [p.date, p]));
  const rows = [];
  let prevDmNav = 1.0, prevBmNav = 1.0;
  for (const y of years) {
    const inYear = dmCurve.filter(p => p.date.startsWith(y));
    if (!inYear.length) continue;
    const endD = inYear[inYear.length - 1].date;
    const pDm = dmByDate.get(endD);
    const pBm = bmByDate.get(endD) || pDm;
    rows.push({
      year: y, date: endD,
      principal: pDm.total_principal,
      dmEquity: pDm.equity,
      dmYearRetPct: r2((pDm.nav / prevDmNav - 1) * 100),
      dmCumRetPct: r2(pctOf(pDm.equity, pDm.total_principal)),
      bmEquity: pBm.equity,
      bmYearRetPct: r2((pBm.nav / prevBmNav - 1) * 100),
      bmCumRetPct: r2(pctOf(pBm.equity, pBm.total_principal)),
      dmHolding: pDm.holding_code,
      dmHoldingName: pDm.holding_code ? CODES[pDm.holding_code] : null,
      partial: y === years[0] || y === years[years.length - 1],
    });
    prevDmNav = pDm.nav;
    prevBmNav = pBm.nav;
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
function buildTodayGuide(data, fullCal) {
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
  const sig = signalAt(data, lastSignalDate);
  const sigCode = sig.target;
  const sigBest = sig.best_code ? { code: sig.best_code, name: CODES[sig.best_code], momPct: r2(sig.best_m * 100) } : null;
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
  const rows = RISK.map(code => {
    const a = data[code];
    const bi = a.idx.get(asOf);
    const price = bi === undefined ? null : a.bars[bi].close;
    const m = momentumAt(a, asOf);
    let ret1m = null;
    if (bi !== undefined && bi >= RET_1M_BARS) {
      const c0 = a.bars[bi - RET_1M_BARS].close, c1 = a.bars[bi].close;
      if (c0 > 0) ret1m = c1 / c0 - 1;
    }
    return {
      code, name: CODES[code], price,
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
    code: liveCode, name: CODES[liveCode], isSafe: liveCode === SAFE,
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
    signalTarget,
    liveTarget,
    differs,
    diffNotice,
    nextRebalanceHint,
    buyFeePct: BUY_FEE_PCT,
  };
}

/* ───────────── 전체 응답 조립 ───────────── */

function requireAllAssets(data) {
  const missing = Object.keys(CODES).filter(code => !data[code]);
  if (missing.length) {
    throw new Error('듀얼 모멘텀 ETF 일봉이 없습니다: ' + missing.map(c => c + ' ' + CODES[c]).join(', '));
  }
}

function buildCurveOut(dm, bm, fullCalLen) {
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
  return { dmCurve, dmDd, bmCurve, bmDd, points: dmIdx.length, fullPoints: dm.curve.length };
}

/**
 * buildPayload(seriesByCode, { initial, monthly }) — GET /api/dual-momentum 응답 본문.
 */
function buildPayload(seriesByCode, opts) {
  opts = opts || {};
  const params = clampParams(
    opts.initial === undefined ? undefined : opts.initial,
    opts.monthly === undefined ? undefined : opts.monthly
  );
  const initial = params.initial;
  const monthly = params.monthly;
  const data = normalizeSeries(seriesByCode);
  requireAllAssets(data);

  const fullCal = unionCalendar(data);
  const calendar = fullCal.slice(-BACKTEST_DAYS);
  if (calendar.length < LOOKBACK + 10) {
    throw new Error('공통 거래일이 부족합니다 (' + calendar.length + '일)');
  }

  const dm = runDualMomentum(data, calendar, { initial, monthly });
  const bm = runBenchmarkKodex200(data, calendar, { initial, monthly });
  const curves = buildCurveOut(dm, bm);

  const endDate = calendar[calendar.length - 1];
  const endHold = dm.end_holding;
  const endHoldPx = endHold ? data[endHold.code].bars[data[endHold.code].idx.get(endDate)].close : null;
  const endHoldVal = endHold ? endHold.qty * endHoldPx : 0;
  const bmEndPx = data[BENCH].bars[data[BENCH].idx.get(endDate)].close;
  const bmEndVal = bm.end_qty * bmEndPx;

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
    finalHoldings: endHold ? {
      code: endHold.code, name: CODES[endHold.code], qty: endHold.qty,
      price: endHoldPx, value: endHoldVal,
      weightPct: dm.final_equity > 0 ? r2(endHoldVal / dm.final_equity * 100) : null,
    } : null,
    endCash: r2(dm.end_cash),
    curve: curves.dmCurve,
    ddCurve: curves.dmDd,
    safeSpans: safeHoldingSpans(dm.curve),
    yearly: buildYearly(dm.curve, bm.curve),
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

  const diff = {
    finalEquityDiff: dm.final_equity - bm.final_equity,
    finalEquityDiffPct: bm.final_equity > 0 ? r2((dm.final_equity / bm.final_equity - 1) * 100) : null,
    returnPctDiff: (dm.return_on_principal_pct === null || bm.return_on_principal_pct === null) ? null : r2(dm.return_on_principal_pct - bm.return_on_principal_pct),
    xirrDiffPctp: (dm.xirr_pct === null || bm.xirr_pct === null) ? null : r2(dm.xirr_pct - bm.xirr_pct),
    mddDiffPctp: r2(dm.mdd_nav_pct - bm.mdd_nav_pct),
  };

  const todayGuide = buildTodayGuide(data, fullCal);

  const barInfo = {};
  for (const code of Object.keys(CODES)) {
    const a = data[code];
    barInfo[code] = {
      name: CODES[code], bars: a.bars.length,
      startDate: a.bars[0].date, endDate: a.bars[a.bars.length - 1].date,
    };
  }

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    asOf: endDate,
    params: {
      initial, monthly,
      initialClamped: params.initialClamped, monthlyClamped: params.monthlyClamped, clamped: params.clamped,
      initialRange: [MIN_INITIAL, MAX_INITIAL], monthlyRange: [MIN_MONTHLY, MAX_MONTHLY],
      defaults: { initial: DEFAULT_INITIAL, monthly: DEFAULT_MONTHLY },
    },
    todayGuide,
    simulation: {
      initial, monthly,
      periodStart: calendar[0],
      periodEnd: endDate,
      tradingDays: calendar.length,
      totalPrincipal: dm.total_principal,
      depositCount: dm.deposit_count,
      depositTotal: dm.total_principal - initial,
      depositFirstDate: dm.deposit_events.length ? dm.deposit_events[0].date : null,
      depositLastDate: dm.deposit_events.length ? dm.deposit_events[dm.deposit_events.length - 1].date : null,
      dualMomentum,
      kodex200,
      diff,
    },
    strategy: {
      name: '글로벌 듀얼 모멘텀 적립식',
      benchmarkName: 'KODEX 200 단순 적립식',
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
 * buildCsv(seriesByCode, { initial, monthly }) — UTF-8 BOM 포함 전체 매매 일지 CSV
 * (초기자본 + 월별 적립/교체 이벤트 + 기말평가). 열 구성은 export.py의 CSV와 동일.
 */
function buildCsv(seriesByCode, opts) {
  opts = opts || {};
  const params = clampParams(opts.initial, opts.monthly);
  const initial = params.initial, monthly = params.monthly;
  const data = normalizeSeries(seriesByCode);
  requireAllAssets(data);
  const fullCal = unionCalendar(data);
  const calendar = fullCal.slice(-BACKTEST_DAYS);
  if (calendar.length < LOOKBACK + 10) throw new Error('공통 거래일이 부족합니다 (' + calendar.length + '일)');

  const dm = runDualMomentum(data, calendar, { initial, monthly });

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
      '모멘텀_골드(%)': momPct('132030'),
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
  const filename = 'dual-momentum-dca-' + Math.round(initial) + '-' + Math.round(monthly) + '.csv';
  return { ok: true, csv, rowCount: rows.length, filename, initial, monthly };
}

module.exports = {
  CODES, RISK, SAFE, BENCH, LOOKBACK, INVEST_PCT, BUY_FEE, SELL_FEE, TAX,
  DEFAULT_INITIAL, DEFAULT_MONTHLY, MAX_INITIAL, MAX_MONTHLY,
  BACKTEST_DAYS, FETCH_BARS, CURVE_STEP, RET_1M_BARS, DISCLAIMER, RULES,
  clampParams, normalizeSeries, unionCalendar, momentumAt, signalAt, xirr,
  runDualMomentum, runBenchmarkKodex200, curveSampleIndices, safeHoldingSpans,
  buildYearly, buildSwitches, buildTodayGuide, monthEndDates, buildPayload, buildCsv,
  CSV_HEADERS,
};
