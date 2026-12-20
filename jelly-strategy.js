/**
 * jelly-strategy.js — 젤리 100만 원 전략 (가상 모의투자 · 공개 일봉 실데이터 백테스트)
 *
 * ⚠ 실제 주문 API는 어디에서도 호출하지 않는다. 이 파일의 모든 금액·수익률·승률·MDD는
 *    공개 일봉(OHLCV) 실데이터로 과거를 되돌려 본 백테스트와 가상 시뮬레이션일 뿐이며
 *    미래 수익을 보장하지 않는다.
 *
 *  · 초기 자금 1,000,000원
 *  · 수수료·세금: 매수 수수료 0.015%, 매도 수수료 0.015% + 증권거래세 0.15% (왕복 약 0.18%)
 *  · 엔진 A (60% · 스윙): 1주 200,000원 이하 종목만, 최대 3종목 × 약 200,000원
 *      진입: 추세 필터(종가 > SMA120 또는 SMA60 > SMA120, 데이터 부족 시 SMA60)
 *            AND 타이밍(RSI(14) ≤ 42 또는 Squeeze turnUp1/zeroCrossUp/fireUp 또는 UT Bot BUY)
 *      청산: 칼손절 -4%(또는 -1.8×ATR(14) 중 먼저 닿는 쪽) · 1차 익절 +6%(절반 + 손절가 본절)
 *            · 2차 익절 +14% 또는 SuperTrend 하락 전환 · 시간 손절 12거래일 종가 청산
 *  · 계좌 방어: 월 누적 손실 -6% → 3거래일 매수 쿨다운, 예비 현금 10%(100,000원) 항상 유보
 *  · 미래 참조 금지: i일 종가로 낸 신호는 i+1일 시가에 체결한다.
 *
 *  · v2 ① 저회전 추세추종 (trendSwing): 1주 200,000원 이하 · 최대 3종목 · 투입 상한 90%(슬롯당 약 300,000원)
 *      · 예비 현금 10%(100,000원) 유보
 *      · 진입: 종가 > SMA120 AND SMA60 > SMA120 AND (직전 20거래일 최고가 돌파 OR Squeeze turnUp1/zeroCrossUp/fireUp OR UT Bot BUY)
 *      · 청산: 여유 손절 -8% 또는 -2.5×ATR(14) 중 먼저 닿는 쪽(장중 저가, 갭 시가) · 종가 < SMA60 2거래일 연속 → 다음 거래일 시가
 *      · 시간 손절·고정 익절 없음 (추세를 끝까지 추종)
 *  · v2 ② 지수(KODEX 200, 069500) + 현금 스위칭 (indexSwitch): 단일 종목
 *      · 종가 > SMA60 → ON(가용 현금의 90% 매수, 100,000원 예비 현금 유보, 정수 주수)
 *      · 종가 < SMA60 2거래일 연속 → OFF(다음 거래일 시가 전량 매도 → 현금 대기, 가짜 이자 없음)
 *      · 비용: 국내 주식형 ETF 수수료만 반영(매수 0.015% · 매도 0.015% · 증권거래세 0%)
 *  · v1(위 엔진 A 스윙)은 그대로 보존한다.
 *
 * UMD — Node(server.js·테스트 require)와 브라우저(window.JellyStrategy) 양쪽에서 쓴다.
 * 브라우저에서는 indicators.js(FairPriceIndicators)를 먼저 불러와야 한다.
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.JellyStrategy = mod;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  /* ───────────────────────── 상수 ───────────────────────── */

  const INITIAL_CAPITAL = 1000000;

  /** 수수료·세금(%). 왕복 = 매수 0.015 + 매도 0.015 + 증권거래세 0.15 = 0.18% */
  const FEES = {
    buyPct: 0.015,
    sellPct: 0.015,
    taxPct: 0.15,
    roundTripPct: 0.18,
  };

  const RULES = {
    // 대상 필터 · 자금 배분
    maxUnitPrice: 200000,         // 1주 가격 상한(원) — 100만 원 계좌에서 분할 매수 가능한 현실적 단가
    maxPositions: 3,              // 엔진 A 최대 보유 종목 수
    slotBudget: 200000,           // 슬롯 1개당 약 200,000원 (3 × 20% = 60%)
    engineAPct: 60,               // 엔진 A(스윙) 60%
    standbyPct: 30,               // 예비 투입 여력 30% (규칙상 대기 현금)
    reservePct: 10,               // 절대 유보 현금 10%
    reserveCash: 100000,          // 1,000,000 × 10%
    // 추세 필터
    smaShort: 60,
    smaLong: 120,
    // 진입 타이밍
    rsiPeriod: 14,
    rsiEntryMax: 42,
    utKeyValue: 1,
    utAtrPeriod: 10,
    // 청산
    stopLossPct: 4,               // 칼손절 -4%
    atrPeriod: 14,
    atrMult: 1.8,                 // 또는 -1.8 × ATR(14) (둘 중 먼저 닿는 쪽)
    tp1Pct: 6,                    // 1차 익절 +6% — 수량 절반, 손절가 본절(0%)로 이동
    tp2Pct: 14,                   // 2차 익절 +14%
    maxHoldDays: 12,              // 시간 손절 — 12거래일 경과 시 종가 청산
    stPeriod: 10,
    stMult: 3,
    // 계좌 방어(서킷브레이커)
    breakerLossPct: 6,            // 월 누적 손실 -6% 도달 시
    breakerCooldownDays: 3,       // 3거래일 신규 매수 쿨다운
    // 백테스트
    backtestDays: 250,            // 최근 약 1년(250거래일)
  };

  const DISCLAIMER = '실제 주문이 아닌 가상 100만 원 전략 시뮬레이션·참고용 백테스트이며 미래 수익을 보장하지 않습니다.';

  /* ───────────────────────── 유틸 ───────────────────────── */

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }
  function r2(v) { return Math.round(v * 100) / 100; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function getIndicators() {
    if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
      try { return require('./public/indicators.js'); } catch (e) { /* 번들 환경 */ }
      try { return require('./indicators.js'); } catch (e) { /* public 사본에서 실행 */ }
    }
    const g = typeof window !== 'undefined' ? window : globalThis;
    return (g && g.FairPriceIndicators) ? g.FairPriceIndicators : null;
  }

  /* ───────────────────────── 수수료·세금 ───────────────────────── */

  /** 매수 비용: 체결금액 + 매수 수수료 0.015% */
  function calcBuy(price, qty) {
    const p = num(price), q = Math.floor(num(qty) || 0);
    if (!(p > 0) || !(q > 0)) return { qty: 0, price: p > 0 ? p : 0, gross: 0, fee: 0, total: 0 };
    const gross = p * q;
    const fee = gross * FEES.buyPct / 100;
    return { qty: q, price: p, gross, fee, total: gross + fee };
  }

  /** 매도 정산: 체결금액 − 매도 수수료 0.015% − 증권거래세 0.15% */
  function calcSell(price, qty) {
    const p = num(price), q = Math.floor(num(qty) || 0);
    if (!(p > 0) || !(q > 0)) return { qty: 0, price: p > 0 ? p : 0, gross: 0, fee: 0, tax: 0, proceeds: 0 };
    const gross = p * q;
    const fee = gross * FEES.sellPct / 100;
    const tax = gross * FEES.taxPct / 100;
    return { qty: q, price: p, gross, fee, tax, proceeds: gross - fee - tax };
  }

  /** 왕복 비용(%) = 매수 수수료 + 매도 수수료 + 증권거래세 = 0.18 */
  function roundTripCostPct() { return FEES.buyPct + FEES.sellPct + FEES.taxPct; }

  /* ───────────────────────── 지표 ───────────────────────── */

  /** Wilder ATR — 첫 p개 TR의 단순평균으로 시드, 이후 (이전 ATR × (p−1) + TR) ÷ p */
  function atrWilder(bars, period) {
    const p = Math.max(1, Math.round(Number(period) || RULES.atrPeriod));
    const len = Array.isArray(bars) ? bars.length : 0;
    const out = new Array(len).fill(null);
    if (!len) return out;
    const tr = new Array(len).fill(null);
    for (let i = 0; i < len; i++) {
      const b = bars[i] || {};
      const h = num(b.high), l = num(b.low), c = num(b.close);
      if (h === null || l === null || c === null) continue;
      if (i === 0) { tr[i] = h - l; continue; }
      const pc = num(bars[i - 1] && bars[i - 1].close);
      tr[i] = pc === null ? (h - l) : Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
    let prev = null, sum = 0, cnt = 0;
    for (let i = 0; i < len; i++) {
      if (tr[i] === null) continue;
      if (prev === null) {
        sum += tr[i]; cnt++;
        if (cnt === p) { prev = sum / p; out[i] = prev; }
      } else {
        prev = (prev * (p - 1) + tr[i]) / p;
        out[i] = prev;
      }
    }
    return out;
  }

  /**
   * 한 종목의 일봉 전체에 대해 전략이 쓰는 지표를 한 번만 계산한다.
   * 모든 지표는 과거 봉만 사용하는 인과적(causal) 계산이라 미래 참조가 없다.
   */
  function computeIndicators(bars) {
    const IND = getIndicators();
    const list = Array.isArray(bars) ? bars : [];
    const closes = list.map(b => num(b && b.close) ?? 0);
    const empty = {
      closes, sma60: [], sma120: [], rsi14: [], atr14: [],
      squeeze: null, utBuy: new Set(), stSell: new Set(), stBuy: new Set(), stDir: [],
    };
    if (!IND || !list.length) return empty;
    const sma60 = IND.sma(closes, RULES.smaShort);
    const sma120 = IND.sma(closes, RULES.smaLong);
    const rsi14 = IND.rsi(list, RULES.rsiPeriod);
    const atr14 = atrWilder(list, RULES.atrPeriod);
    let squeeze = null;
    try { squeeze = IND.squeezeMomentum(list, 20, 2, 20, 1.5); } catch (e) { squeeze = null; }
    let ut = null;
    try { ut = IND.utBot(list, RULES.utKeyValue, RULES.utAtrPeriod); } catch (e) { ut = null; }
    let st = null;
    try { st = IND.supertrend(list, RULES.stPeriod, RULES.stMult); } catch (e) { st = null; }
    const utBuy = new Set();
    if (ut && Array.isArray(ut.signals)) for (const s of ut.signals) if (s && s.side === 'buy') utBuy.add(s.idx);
    const stSell = new Set();
    const stBuy = new Set();
    if (st && Array.isArray(st.signals)) {
      for (const s of st.signals) {
        if (!s) continue;
        if (s.side === 'sell') stSell.add(s.idx);
        else if (s.side === 'buy') stBuy.add(s.idx);
      }
    }
    return {
      closes, sma60, sma120, rsi14, atr14,
      squeeze, ut, st,
      utBuy, stSell, stBuy,
      stDir: (st && Array.isArray(st.dir)) ? st.dir : [],
    };
  }

  /* ───────────────────────── 진입 조건 판정 ───────────────────────── */

  /** 추세 필터 — 종가 > SMA120 또는 SMA60 > SMA120. SMA120 워밍업 중이면 종가 > SMA60. */
  function evalTrend(ind, idx) {
    const close = ind.closes[idx];
    const s60 = ind.sma60[idx];
    const s120 = ind.sma120[idx];
    if (s120 != null) {
      if (close > s120) return { ok: true, rule: 'close>SMA120', label: '종가 > SMA120' };
      if (s60 != null && s60 > s120) return { ok: true, rule: 'SMA60>SMA120', label: 'SMA60 > SMA120' };
      return { ok: false, rule: 'below', label: '종가 ≤ SMA120 · SMA60 ≤ SMA120' };
    }
    if (s60 != null) {
      if (close > s60) return { ok: true, rule: 'close>SMA60', label: '종가 > SMA60 (SMA120 워밍업)' };
      return { ok: false, rule: 'below', label: '종가 ≤ SMA60' };
    }
    return { ok: false, rule: 'warmup', label: '이동평균 워밍업 부족' };
  }

  /** 타이밍 조건 — RSI(14) ≤ 42 또는 Squeeze turnUp1 / zeroCrossUp / fireUp 또는 UT Bot BUY */
  function evalTiming(ind, idx) {
    const out = [];
    const rsi = ind.rsi14 ? ind.rsi14[idx] : null;
    if (rsi != null && rsi <= RULES.rsiEntryMax) {
      out.push({ key: 'rsi', label: 'RSI ' + rsi.toFixed(1) + ' ≤ ' + RULES.rsiEntryMax });
    }
    const sq = ind.squeeze;
    if (sq) {
      if (sq.turnUp1 && sq.turnUp1[idx]) out.push({ key: 'sqzTurnUp1', label: 'Squeeze turnUp1 (하늘색 전환)' });
      if (sq.zeroCrossUp && sq.zeroCrossUp[idx]) out.push({ key: 'sqzZeroCrossUp', label: 'Squeeze zeroCrossUp (0선 상향)' });
      if (sq.fireUp && sq.fireUp[idx]) out.push({ key: 'sqzFireUp', label: 'Squeeze fireUp (응축 해제 발산)' });
    }
    if (ind.utBuy && ind.utBuy.has(idx)) out.push({ key: 'utBuy', label: 'UT Bot BUY' });
    return out;
  }

  function entryScore(trend, timing) {
    let s = 0;
    const keys = new Set(timing.map(t => t.key));
    if (keys.has('utBuy')) s += 20;
    if (keys.has('sqzFireUp')) s += 20;
    if (keys.has('sqzZeroCrossUp')) s += 20;
    if (keys.has('sqzTurnUp1')) s += 16;
    if (keys.has('rsi')) s += 10;
    s += trend && trend.rule === 'close>SMA120' ? 10 : 5;
    return s;
  }

  function compareCandidates(a, b) {
    if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
    const ra = a.rsi14 == null ? 999 : a.rsi14;
    const rb = b.rsi14 == null ? 999 : b.rsi14;
    if (ra !== rb) return ra - rb;
    return String(a.code || '').localeCompare(String(b.code || ''));
  }

  /**
   * 종목 하나의 idx 봉(종가 확정) 시점 진입 조건을 판정한다.
   * stock: { code, name, bars, ind } — ind는 computeIndicators(bars) 결과.
   * 반환: { pass, excluded?, price, trend, timing, reasons, score, rsi14, atr14, sma60, sma120 }
   */
  function evaluateEntry(stock, idx) {
    const ind = stock && stock.ind;
    const bars = stock && stock.bars;
    if (!ind || !bars || idx < 0 || idx >= bars.length) {
      return { pass: false, reason: '데이터 없음', price: null, trend: null, timing: [], reasons: [], score: 0 };
    }
    const price = ind.closes[idx];
    if (!(price > 0)) {
      return { pass: false, reason: '가격 없음', price: null, trend: null, timing: [], reasons: [], score: 0 };
    }
    if (price > RULES.maxUnitPrice) {
      return {
        pass: false, excluded: true, reasonCode: 'highPrice', price,
        reason: '1주 ' + Math.round(price).toLocaleString('ko-KR') + '원 > 200,000원 필터',
        trend: null, timing: [], reasons: [], score: 0,
      };
    }
    const trend = evalTrend(ind, idx);
    const timing = evalTiming(ind, idx);
    const pass = trend.ok && timing.length > 0;
    return {
      pass,
      price,
      trend,
      timing,
      reasons: timing.map(t => t.label),
      score: pass ? entryScore(trend, timing) : 0,
      rsi14: ind.rsi14 ? ind.rsi14[idx] : null,
      atr14: ind.atr14 ? ind.atr14[idx] : null,
      sma60: ind.sma60 ? ind.sma60[idx] : null,
      sma120: ind.sma120 ? ind.sma120[idx] : null,
      stDir: ind.stDir ? ind.stDir[idx] : null,
    };
  }

  /** 손절 비율(%) — 칼손절 -4% 또는 -1.8 × ATR(14)% 중 먼저 닿는(더 타이트한) 쪽 */
  function stopPctFor(price, atr14) {
    const atr = num(atr14);
    if (atr != null && atr > 0 && price > 0) {
      const atrPct = (atr / price) * 100;
      if (atrPct > 0) return Math.min(RULES.stopLossPct, RULES.atrMult * atrPct);
    }
    return RULES.stopLossPct;
  }

  function buildPricePlan(entryPrice, atr14) {
    const sp = stopPctFor(entryPrice, atr14);
    return {
      stopPct: r2(sp),
      stopPrice: r2(entryPrice * (1 - sp / 100)),
      tp1Pct: RULES.tp1Pct,
      tp1Price: r2(entryPrice * (1 + RULES.tp1Pct / 100)),
      tp2Pct: RULES.tp2Pct,
      tp2Price: r2(entryPrice * (1 + RULES.tp2Pct / 100)),
    };
  }

  /* ───────────────────────── 입력 정규화 ───────────────────────── */

  function normalizeSeries(seriesByCode) {
    const map = new Map();
    if (!seriesByCode || typeof seriesByCode !== 'object') return map;
    for (const key of Object.keys(seriesByCode)) {
      const raw = seriesByCode[key];
      let code = String(key), name = null, bars = null;
      if (Array.isArray(raw)) bars = raw;
      else if (raw && typeof raw === 'object') {
        if (raw.code) code = String(raw.code);
        name = raw.name ? String(raw.name) : null;
        bars = Array.isArray(raw.bars) ? raw.bars : (Array.isArray(raw.series) ? raw.series : null);
      }
      if (!Array.isArray(bars) || !bars.length) continue;
      const clean = [];
      for (const b of bars) {
        if (!b || typeof b.date !== 'string') continue;
        const o = num(b.open), h = num(b.high), l = num(b.low), c = num(b.close);
        if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
        clean.push({ date: b.date, open: o, high: h, low: l, close: c, volume: num(b.volume) || 0 });
      }
      if (!clean.length) continue;
      clean.sort((a, b) => a.date.localeCompare(b.date));
      map.set(code, { code, name: name || code, bars: clean });
    }
    return map;
  }

  /* ───────────────────────── 백테스트 ───────────────────────── */

  /**
   * 거래 달력 자르기 — 최근에서 periodOffset 거래일을 건너뛴 뒤 그 앞의 backtestDays 거래일을 검증 구간으로 고른다.
   *  · periodOffset 0   → 최신 구간(기존 allDates.slice(-backtestDays)와 완전히 동일)
   *  · offset 250, days 250 → 최근 1년 직전의 1년(직전 1년 구간)
   *  · 지표(SMA60/120·ATR·SuperTrend 등)는 구간 이전 봉까지 포함한 전체 일봉으로 계산되므로
   *    warmupBars(= start, 구간 시작 전에 확보된 거래일 수)가 워밍업 여유다.
   */
  function sliceCalendar(allDates, backtestDays, periodOffset) {
    const len = Array.isArray(allDates) ? allDates.length : 0;
    const days = Math.max(1, Math.round(num(backtestDays) || RULES.backtestDays));
    const offset = Math.max(0, Math.round(num(periodOffset) || 0));
    const end = Math.max(0, len - offset);
    const start = Math.max(0, end - days);
    return { calendar: allDates.slice(start, end), start, end, offset, days, warmupBars: start };
  }

  /**
   * 연도별 수익률 — 일봉 전체 자산 곡선에서 해마다 수익률(%)과 KODEX 200 대비(%p)를 계산한다.
   *  · 각 해 수익률 = (그 해 마지막 거래일 자산 ÷ 직전 해 마지막 거래일 자산 − 1) × 100
   *    (첫 해의 직전 자산은 초기 자본 initialCapital)
   *  · dates: 공통 거래일 배열(YYYY-MM-DD 오름차순)
   *  · seriesByKey: { v1, trendSwing, indexSwitch, benchmark } — 각 값은 [{ date, equity }] 배열 또는 숫자 배열
   *    (숫자 배열일 때는 dates와 같은 순서. benchmark는 KODEX 200 단순 보유 평가액 곡선)
   *  · 다운샘플링 전 일봉 전체 곡선을 그대로 넣어야 한다.
   * 반환: { ok, initialCapital, years, rows, strategies, note }
   */
  function computeYearlyReturns(dates, seriesByKey, initialCapital) {
    const cap = num(initialCapital) > 0 ? num(initialCapital) : INITIAL_CAPITAL;
    const ds = Array.isArray(dates) ? dates : [];
    // 기존 4키(v1·trendSwing·indexSwitch·benchmark)는 그대로 두고, 새 전략 시리즈가 들어오면 그 키도 함께 계산한다.
    // 새 전략이 없는 호출(기존 4키만 넘기는 호출)은 키 순서·반환값이 이전과 완전히 동일하다.
    const KEYS = ['v1', 'trendSwing', 'indexSwitch']
      .concat(['dualMomentum', 'coreSatellite', 'meanReversion', 'turtleAdx'].filter(k => seriesByKey && Object.prototype.hasOwnProperty.call(seriesByKey, k)))
      .concat(['benchmark']);
    const values = {};
    for (const k of KEYS) {
      const raw = seriesByKey ? seriesByKey[k] : null;
      const arr = Array.isArray(raw) ? raw.map(x => (x && typeof x === 'object') ? num(x.equity) : num(x)) : [];
      values[k] = arr;
    }

    // 연도별 첫/마지막 인덱스 (날짜 순서 그대로)
    const years = [];
    const yearSpan = new Map();
    for (let i = 0; i < ds.length; i++) {
      const y = String(ds[i] || '').slice(0, 4);
      if (!/^\d{4}$/.test(y)) continue;
      if (!yearSpan.has(y)) { yearSpan.set(y, { year: y, first: i, last: i }); years.push(y); }
      else yearSpan.get(y).last = i;
    }

    const strategies = {};
    for (const k of KEYS) strategies[k] = { key: k, byYear: {} };
    const rows = [];
    const prev = {};
    for (const k of KEYS) prev[k] = cap;
    const lastYear = years.length ? years[years.length - 1] : null;

    for (const y of years) {
      const span = yearSpan.get(y);
      const startDate = ds[span.first];
      const endDate = ds[span.last];
      const tradingDays = span.last - span.first + 1;
      const returns = {}, diffs = {}, startEqs = {}, endEqs = {};
      for (const k of KEYS) {
        const arr = values[k];
        let lastEquity = null;
        for (let i = Math.min(span.last, arr.length - 1); i >= span.first; i--) {
          const v = arr[i];
          if (v !== null && v !== undefined && isFinite(v)) { lastEquity = v; break; }
        }
        const startEq = prev[k];
        startEqs[k] = startEq;
        endEqs[k] = lastEquity;
        returns[k] = (lastEquity != null && startEq > 0) ? r2((lastEquity / startEq - 1) * 100) : null;
        if (lastEquity != null) prev[k] = lastEquity;
      }
      const bm = returns.benchmark;
      for (const k of KEYS) {
        diffs[k] = (returns[k] != null && bm != null) ? r2(returns[k] - bm) : null;
      }
      let winner = null, best = -Infinity;
      for (const k of KEYS) {
        if (returns[k] == null) continue;
        if (returns[k] > best) { best = returns[k]; winner = k; }
      }
      const partial = (y === lastYear && String(endDate || '') < y + '-12-31') || tradingDays < 200;
      rows.push({
        year: y, startDate, endDate, tradingDays, partial,
        returns, diffs, winner,
        winnerReturnPct: winner ? returns[winner] : null,
      });
      for (const k of KEYS) {
        strategies[k].byYear[y] = {
          returnPct: returns[k], diffPct: diffs[k],
          startEquity: r2(startEqs[k]), endEquity: endEqs[k] != null ? r2(endEqs[k]) : null,
          startDate, endDate, tradingDays, partial,
        };
      }
    }

    return {
      ok: true,
      initialCapital: cap,
      years,
      rows,
      strategies,
      note: '연도별 수익률은 각 해 첫 거래일 전일 자산(첫 해는 초기 1,000,000원) 대비 그 해 마지막 거래일 종가 자산 기준이며 일봉 전체 자산 곡선에서 계산합니다. 표본이 200거래일 미만이거나 진행 중인 해는 부분 연도입니다. 벤치마크 대비(%p)는 같은 해 KODEX 200 단순 보유 수익률과의 차이입니다.',
    };
  }

  /**
   * backtestJellyPortfolio(seriesByCode, opts)
   *
   * seriesByCode: { '005930': { code, name, bars:[{date,open,high,low,close,volume}] }, ..., '069500': {...} }
   *               (배열을 바로 넣어도 된다)
   * opts: { capital=1,000,000, backtestDays=250, periodOffset=0, benchmarkCode='069500' }
   *   periodOffset: 최신 봉에서 건너뛸 거래일 수(0=최근 구간, 250=직전 1년 구간)
   *
   * 미래 참조 없음:
   *   · 진입·SuperTrend 청산 신호는 i일 종가 확정 후 판단 → i+1일 시가 체결
   *   · 손절·1차/2차 익절은 진입 시 미리 정한 가격이 당일 고가/저가에 닿으면 체결(갭은 시가 체결)
   *   · 시간 손절은 12거래일 경과한 날 종가에 청산
   *   · 서킷브레이커는 i일 종가 기준 월 누적 손익으로 판단해 다음 3거래일 신규 매수를 막는다
   */
  function backtestJellyPortfolio(seriesByCode, opts) {
    opts = opts || {};
    const IND = getIndicators();
    if (!IND) return { ok: false, error: '지표 모듈(indicators.js)을 불러오지 못했습니다.' };

    const initialCapital = num(opts.capital) > 0 ? num(opts.capital) : INITIAL_CAPITAL;
    const reserveCash = initialCapital * (RULES.reservePct / 100);
    const engineCap = initialCapital * (RULES.engineAPct / 100);
    const slotBudget = initialCapital * (RULES.slotBudget / INITIAL_CAPITAL); // 1,000,000 → 200,000
    const backtestDays = Math.max(5, Math.round(num(opts.backtestDays) || RULES.backtestDays));
    const benchmarkCode = String(opts.benchmarkCode || '069500');

    const map = normalizeSeries(seriesByCode);
    const benchmarkSource = map.get(benchmarkCode) || null;
    const stocks = [...map.values()].filter(s => s.code !== benchmarkCode);
    if (!stocks.length) return { ok: false, error: '백테스트할 종목 일봉이 없습니다.' };

    for (const st of stocks) {
      st.ind = computeIndicators(st.bars);
      st.idxByDate = new Map();
      st.bars.forEach((b, i) => st.idxByDate.set(b.date, i));
    }
    let benchIdxByDate = null;
    if (benchmarkSource) {
      benchIdxByDate = new Map();
      benchmarkSource.bars.forEach((b, i) => benchIdxByDate.set(b.date, i));
    }

    // 거래 달력: 전체 종목(벤치마크 포함) 날짜 합집합에서 periodOffset 건너뛴 뒤의 backtestDays일
    const dateSet = new Set();
    for (const st of stocks) for (const b of st.bars) dateSet.add(b.date);
    if (benchmarkSource) for (const b of benchmarkSource.bars) dateSet.add(b.date);
    const allDates = [...dateSet].sort();
    const cal = sliceCalendar(allDates, backtestDays, opts.periodOffset);
    const calendar = cal.calendar;
    if (calendar.length < 2) return { ok: false, error: '공통 거래일이 부족합니다.' };

    // 벤치마크 단순 보유 곡선 (같은 기간, 첫날 종가 매수 → 마지막날 종가 평가 · 수수료 미반영)
    let benchmark = null;
    let benchStartClose = null;
    if (benchmarkSource) {
      const aligned = [];
      let lastClose = null;
      for (const d of calendar) {
        const bi = benchIdxByDate.get(d);
        if (bi !== undefined) lastClose = benchmarkSource.bars[bi].close;
        aligned.push(lastClose);
      }
      benchStartClose = aligned[0] || null;
      benchmark = { code: benchmarkSource.code, name: benchmarkSource.name, source: 'kodex200' };
      benchmark._aligned = aligned;
    } else {
      benchmark = { code: null, name: '유니버스 동일가중 단순 보유', source: 'equalWeight' };
      benchmark._aligned = null;
    }

    /* ── 상태 ── */
    let cash = initialCapital;
    let positions = [];
    const closedPositions = [];   // 청산 완료 포지션(부분 익절 포함 합산)
    const exitLog = [];           // 청산 체결 이벤트(부분 익절 포함)
    const breakers = [];
    const curve = [];
    let pendingEntries = [];      // 전일 종가에 낸 내일 시가 매수 후보
    let monthKey = null;
    let monthStartEquity = initialCapital;
    let breakerFiredMonth = null;
    let entryBlockedThroughCloseT = -1; // 이 인덱스 이하의 날짜 종가에서는 신규 매수 판단 금지
    let totalFees = 0, totalTax = 0;
    let peakEquity = initialCapital;

    const findStock = (code) => stocks.find(s => s.code === code);

    /** 부분/전량 매도 기록 */
    function sellLeg(pos, qty, price, date, reason, t, phase) {
      if (!(qty > 0)) return;
      qty = Math.min(qty, pos.qty);
      const sell = calcSell(price, qty);
      cash += sell.proceeds;
      totalFees += sell.fee;
      totalTax += sell.tax;

      const entryGross = pos.entryPrice * qty;
      const buyFeePart = entryGross * (FEES.buyPct / 100);
      const pnl = sell.proceeds - entryGross - buyFeePart;
      const pnlPct = (entryGross + buyFeePart) > 0 ? (pnl / (entryGross + buyFeePart)) * 100 : 0;

      pos.qty -= qty;
      pos.realizedPnl += pnl;
      pos.sellFees += sell.fee;
      pos.realizedTax += sell.tax;
      pos.proceeds += sell.proceeds;

      const leg = {
        date, code: pos.code, name: pos.name,
        entryDate: pos.entryDate, entryPrice: r2(pos.entryPrice),
        exitPrice: r2(price), qty,
        pnl: r2(pnl), pnlPct: r2(pnlPct),
        reason, phase,
        holdingDays: t - pos.entryT,
        partial: pos.qty > 0,
        remainingQty: pos.qty,
      };
      exitLog.push(leg);
      pos.legs.push(leg);

      if (pos.qty === 0) {
        const totalPnl = pos.realizedPnl;
        const pnlPctAll = pos.costBasis > 0 ? (totalPnl / pos.costBasis) * 100 : 0;
        closedPositions.push({
          code: pos.code, name: pos.name,
          entryDate: pos.entryDate, exitDate: date,
          entryPrice: r2(pos.entryPrice), exitPrice: r2(price),
          qty: pos.initQty,
          pnl: r2(totalPnl),
          pnlPct: r2(pnlPctAll),
          costBasis: r2(pos.costBasis),
          proceeds: r2(pos.proceeds),
          fees: r2(pos.buyFee + pos.sellFees),
          tax: r2(pos.realizedTax),
          finalReason: reason,
          legs: pos.legs,
          holdingDays: t - pos.entryT,
          signals: pos.signals,
        });
        positions = positions.filter(p => p !== pos);
      }
    }

    /* ── 일별 시뮬레이션 ── */
    for (let t = 0; t < calendar.length; t++) {
      const date = calendar[t];
      const mk = date.slice(0, 7);

      // 월이 바뀌면 그 달 시작 자산 = 전일 종가 자산(첫날은 초기 자금)
      if (mk !== monthKey) {
        monthKey = mk;
        monthStartEquity = t === 0 ? initialCapital : curve[t - 1].equity;
      }

      /* 1) 시가 — 전일 종가에 예약된 SuperTrend 하락 전환 청산 */
      for (const pos of positions.slice()) {
        if (!pos.pendingExit) continue;
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue; // 거래 정지 등으로 오늘 봉이 없으면 다음 날로 이월
        const bar = st.bars[bi];
        sellLeg(pos, pos.qty, bar.open, date, pos.pendingExit.reason, t, 'open');
      }

      /* 2) 시가 — 전일 종가에 낸 매수 신호를 오늘 시가에 체결 (최대 3종목 · 슬롯 20만 원 · 유보현금 10%) */
      const entriesToday = pendingEntries;
      pendingEntries = [];
      for (const cand of entriesToday) {
        if (positions.length >= RULES.maxPositions) break;
        if (positions.some(p => p.code === cand.code)) continue;
        const st = cand.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue;
        const bar = st.bars[bi];
        const entryPx = bar.open;
        if (!(entryPx > 0) || entryPx > RULES.maxUnitPrice) continue;

        const investedCost = positions.reduce((s, p) => s + p.costBasis, 0);
        const budget = Math.min(slotBudget, engineCap - investedCost, cash - reserveCash);
        if (!(budget > 0)) break;
        const qty = Math.floor(budget / (entryPx * (1 + FEES.buyPct / 100)));
        if (qty < 1) continue;
        const buy = calcBuy(entryPx, qty);
        if (buy.total > cash - reserveCash + 1e-6) continue;

        cash -= buy.total;
        totalFees += buy.fee;
        const plan = buildPricePlan(entryPx, cand.atr14);
        positions.push({
          code: st.code, name: st.name, stock: st,
          qty, initQty: qty,
          entryPrice: entryPx, entryDate: date, entryT: t,
          costBasis: buy.total,
          stopPrice: plan.stopPrice, initialStop: plan.stopPrice, stopPct: plan.stopPct,
          tp1Price: plan.tp1Price, tp2Price: plan.tp2Price,
          tp1Done: false,
          // realizedPnl은 각 매도 구간에서 매수 수수료 비례분을 빼고 누적한다(매수 수수료 이중 계산 금지).
          realizedPnl: 0, buyFee: buy.fee, sellFees: 0, realizedTax: 0, proceeds: 0,
          legs: [], pendingExit: null,
          signals: cand.reasons, score: cand.score,
          lastPrice: entryPx, lastBarIdx: bi,
        });
      }

      /* 3) 장중 — 손절(저가) → 1차 익절(고가) → 2차 익절(고가) 순서로 확인 (보수적: 같은 날 양쪽이면 손절 먼저) */
      for (const pos of positions.slice()) {
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue;
        const bar = st.bars[bi];

        // 3-1) 손절 — -4% 또는 -1.8×ATR 중 먼저 닿는 가격. 시가가 이미 아래면 시가 체결(갭)
        if (bar.low <= pos.stopPrice) {
          const fill = bar.open <= pos.stopPrice ? bar.open : pos.stopPrice;
          const reason = pos.tp1Done && fill >= pos.entryPrice ? '본절' : '손절';
          sellLeg(pos, pos.qty, fill, date, reason, t, 'intraday');
          continue;
        }

        // 3-2) 1차 익절 +6% — 보유 수량 절반(2주 이상일 때) 매도 + 손절가 본절(0%) 이동
        if (!pos.tp1Done && pos.qty >= 2 && bar.high >= pos.tp1Price) {
          const fill = bar.open >= pos.tp1Price ? bar.open : pos.tp1Price;
          const half = Math.floor(pos.qty / 2);
          sellLeg(pos, half, fill, date, '1차익절', t, 'intraday');
          pos.tp1Done = true;
          pos.stopPrice = Math.max(pos.stopPrice, pos.entryPrice);
        }

        // 3-3) 2차 익절 +14% — 남은 수량 전량
        if (pos.qty > 0 && bar.high >= pos.tp2Price) {
          const fill = bar.open >= pos.tp2Price ? bar.open : pos.tp2Price;
          sellLeg(pos, pos.qty, fill, date, '2차익절', t, 'intraday');
        }
      }

      /* 4) 종가 — 시간 손절 12거래일 경과 시 종가 청산 */
      for (const pos of positions.slice()) {
        if (t - pos.entryT < RULES.maxHoldDays) continue;
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue;
        sellLeg(pos, pos.qty, st.bars[bi].close, date, '시간손절', t, 'close');
      }

      /* 5) 종가 — SuperTrend 하락 전환 봉이면 다음 거래일 시가 청산 예약 */
      for (const pos of positions) {
        if (pos.pendingExit) continue;
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue;
        const flippedDown = (st.ind.stSell && st.ind.stSell.has(bi)) ||
          (st.ind.stDir[bi] === -1 && bi > 0 && st.ind.stDir[bi - 1] === 1);
        if (flippedDown) pos.pendingExit = { reason: 'ST하락', signalDate: date };
      }

      /* 6) 당일 종가 평가 */
      let investedValue = 0;
      for (const pos of positions) {
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi !== undefined) { pos.lastPrice = st.bars[bi].close; pos.lastBarIdx = bi; }
        investedValue += pos.qty * pos.lastPrice;
      }
      const equity = cash + investedValue;
      if (equity > peakEquity) peakEquity = equity;
      const drawdownPct = peakEquity > 0 ? (equity / peakEquity - 1) * 100 : 0;

      let benchEquity = null;
      if (benchmarkSource && benchStartClose > 0) {
        const bc = benchmark._aligned[t];
        if (bc > 0) benchEquity = r2(initialCapital * (bc / benchStartClose));
      }
      curve.push({
        date,
        equity: r2(equity),
        cash: r2(cash),
        invested: r2(investedValue),
        positions: positions.length,
        drawdownPct: r2(drawdownPct),
        benchmark: benchEquity,
      });

      /* 7) 서킷브레이커 — 월 누적 손실 -6% 도달 시 다음 3거래일 신규 매수 쿨다운 */
      const mtdPct = monthStartEquity > 0 ? (equity / monthStartEquity - 1) * 100 : 0;
      if (mtdPct <= -RULES.breakerLossPct && breakerFiredMonth !== monthKey) {
        breakerFiredMonth = monthKey;
        // 종가 t에 발동 → t+1·t+2·t+3 거래일 시가 매수 금지 (종가 t·t+1·t+2의 매수 판단 차단)
        entryBlockedThroughCloseT = t + RULES.breakerCooldownDays - 1;
        breakers.push({
          month: monthKey,
          triggerDate: date,
          monthStartEquity: r2(monthStartEquity),
          triggerEquity: r2(equity),
          lossPct: r2(mtdPct),
          cooldownDays: RULES.breakerCooldownDays,
          cooldownFrom: calendar[t + 1] || null,
          cooldownTo: calendar[Math.min(calendar.length - 1, t + RULES.breakerCooldownDays)] || null,
        });
      }

      /* 8) 종가 — 내일 시가 매수 후보 산출 (쿨다운 중이거나 마지막 날이면 하지 않음) */
      const canDecide = t < calendar.length - 1 && t > entryBlockedThroughCloseT;
      if (canDecide) {
        const heldCodes = new Set(positions.map(p => p.code));
        const staying = positions.filter(p => !p.pendingExit).length;
        const slots = RULES.maxPositions - staying;
        if (slots > 0) {
          const cands = [];
          for (const st of stocks) {
            if (heldCodes.has(st.code)) continue;
            const bi = st.idxByDate.get(date);
            if (bi === undefined) continue;
            const ev = evaluateEntry({ code: st.code, name: st.name, bars: st.bars, ind: st.ind }, bi);
            if (!ev || !ev.pass) continue;
            cands.push({
              stock: st, code: st.code, name: st.name,
              score: ev.score, reasons: ev.reasons, atr14: ev.atr14, rsi14: ev.rsi14,
              price: ev.price, trend: ev.trend.label, signalDate: date,
            });
          }
          cands.sort(compareCandidates);
          pendingEntries = cands.slice(0, slots + 2);
        }
      }
    }

    /* ── 최종 성과 ── */
    const endT = calendar.length - 1;
    const endDate = calendar[endT];
    const finalEquity = curve[endT].equity;
    const totalReturnPct = initialCapital > 0 ? (finalEquity / initialCapital - 1) * 100 : 0;
    const mddPct = curve.reduce((m, p) => Math.min(m, p.drawdownPct), 0);

    // 벤치마크: KODEX 200이 있으면 단순 보유, 없으면 유니버스 동일가중 단순 보유
    let benchmarkOut;
    if (benchmarkSource && benchStartClose > 0) {
      const lastBenchEquity = curve[endT].benchmark;
      let peak = initialCapital, bmdd = 0;
      const bcurve = curve.map(p => {
        const eq = p.benchmark;
        if (eq == null) return null;
        if (eq > peak) peak = eq;
        const dd = (eq / peak - 1) * 100;
        if (dd < bmdd) bmdd = dd;
        return r2(eq);
      });
      benchmarkOut = {
        code: benchmarkSource.code, name: benchmarkSource.name, source: 'kodex200',
        label: benchmarkSource.name + ' 단순 보유(같은 기간, 수수료 미반영)',
        finalEquity: r2(lastBenchEquity != null ? lastBenchEquity : initialCapital),
        totalReturnPct: lastBenchEquity != null ? r2((lastBenchEquity / initialCapital - 1) * 100) : null,
        mddPct: r2(bmdd),
        curve: bcurve,
      };
    } else {
      // 유니버스 동일가중 단순 보유: 각 종목 첫날 종가 대비 현재 종가 수익률의 평균
      const retByStock = [];
      for (const st of stocks) {
        const bi0 = st.idxByDate.get(calendar[0]);
        const bi1 = st.idxByDate.get(endDate);
        if (bi0 === undefined) continue;
        const p0 = st.bars[bi0].close;
        const p1 = bi1 !== undefined ? st.bars[bi1].close : st.bars[st.bars.length - 1].close;
        if (p0 > 0 && p1 > 0) retByStock.push({ st, p0, last: p1 });
      }
      const bcurve = [];
      let peak = initialCapital, bmdd = 0;
      for (let t = 0; t < calendar.length; t++) {
        const d = calendar[t];
        let sum = 0, n = 0;
        for (const r of retByStock) {
          const bi = r.st.idxByDate.get(d);
          const px = bi !== undefined ? r.st.bars[bi].close : null;
          if (px != null && r.p0 > 0) { sum += px / r.p0; n++; }
        }
        const eq = n ? initialCapital * (sum / n) : null;
        if (eq != null) {
          if (eq > peak) peak = eq;
          const dd = (eq / peak - 1) * 100;
          if (dd < bmdd) bmdd = dd;
        }
        bcurve.push(eq != null ? r2(eq) : null);
      }
      const lastEq = bcurve[endT];
      benchmarkOut = {
        code: null, name: '유니버스 동일가중 단순 보유', source: 'equalWeight',
        label: '유니버스 동일가중 단순 보유(같은 기간, 수수료 미반영)',
        finalEquity: r2(lastEq != null ? lastEq : initialCapital),
        totalReturnPct: lastEq != null ? r2((lastEq / initialCapital - 1) * 100) : null,
        mddPct: r2(bmdd),
        curve: bcurve,
      };
    }

    /* ── 거래 통계 (청산 완료 포지션 기준 · 부분 익절은 포지션 손익에 합산) ── */
    const wins = closedPositions.filter(p => p.pnl > 0);
    const losses = closedPositions.filter(p => p.pnl < 0);
    const flat = closedPositions.filter(p => p.pnl === 0);
    const grossProfit = wins.reduce((s, p) => s + p.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, p) => s + p.pnl, 0));
    const tradeCount = closedPositions.length;
    const winRatePct = tradeCount > 0 ? r2((wins.length / tradeCount) * 100) : null;
    const profitFactor = grossLoss > 0 ? r2(grossProfit / grossLoss) : null;
    const avgWinPct = wins.length ? r2(wins.reduce((s, p) => s + p.pnlPct, 0) / wins.length) : null;
    const avgLossPct = losses.length ? r2(losses.reduce((s, p) => s + p.pnlPct, 0) / losses.length) : null;
    const bestTrade = closedPositions.reduce((b, p) => (!b || p.pnlPct > b.pnlPct ? p : b), null);
    const worstTrade = closedPositions.reduce((w, p) => (!w || p.pnlPct < w.pnlPct ? p : w), null);

    const totalReturn = finalEquity - initialCapital;
    const benchmarkDiffPct = (benchmarkOut.totalReturnPct != null) ? r2(totalReturnPct - benchmarkOut.totalReturnPct) : null;

    /* ── 현재(마지막 봉) 가상 포트폴리오 상태 ── */
    const openPositions = positions.map(p => {
      const lastClose = p.lastPrice;
      const holdDays = endT - p.entryT;
      const unrealPct = p.entryPrice > 0 ? (lastClose / p.entryPrice - 1) * 100 : 0;
      return {
        code: p.code, name: p.name,
        qty: p.qty, initQty: p.initQty,
        entryDate: p.entryDate, entryPrice: r2(p.entryPrice),
        costBasis: r2(p.costBasis),
        lastDate: endDate, lastClose: r2(lastClose),
        value: r2(p.qty * lastClose),
        unrealizedPnl: r2((lastClose - p.entryPrice) * p.qty),
        unrealizedPnlPct: r2(unrealPct),
        holdingDays: holdDays,
        daysToTimeStop: Math.max(0, RULES.maxHoldDays - holdDays),
        stopPrice: r2(p.stopPrice), stopPct: r2(p.stopPct),
        tp1Price: r2(p.tp1Price), tp2Price: r2(p.tp2Price),
        tp1Done: p.tp1Done,
        pendingExit: p.pendingExit || null,
        signals: p.signals || [],
      };
    });
    const cooldownDaysLeft = endT <= entryBlockedThroughCloseT
      ? (entryBlockedThroughCloseT + 1 - endT)
      : 0;

    const state = {
      asOf: endDate,
      initialCapital,
      cash: r2(cash),
      invested: r2(curve[endT].invested),
      equity: finalEquity,
      reserveCash: r2(reserveCash),
      engineCap: r2(engineCap),
      slotBudget: r2(slotBudget),
      freeSlots: Math.max(0, RULES.maxPositions - openPositions.filter(p => !p.pendingExit).length),
      cooldownDaysLeft,
      positions: openPositions,
    };

    const tradeLog = exitLog.slice(-30).reverse();

    return {
      ok: true,
      initialCapital,
      startDate: calendar[0],
      endDate,
      tradingDays: calendar.length,
      periodOffset: cal.offset,
      warmupBars: cal.warmupBars,
      finalEquity: r2(finalEquity),
      totalReturn: r2(totalReturn),
      totalReturnPct: r2(totalReturnPct),
      mddPct: r2(mddPct),
      // 거래 통계(청산 완료 포지션 기준)
      trades: tradeCount,
      wins: wins.length,
      losses: losses.length,
      flat: flat.length,
      winRatePct,
      profitFactor,
      profitFactorInfinite: grossLoss === 0 && grossProfit > 0,
      avgWinPct,
      avgLossPct,
      bestTradePct: bestTrade ? r2(bestTrade.pnlPct) : null,
      worstTradePct: worstTrade ? r2(worstTrade.pnlPct) : null,
      totalFees: r2(totalFees),
      totalTax: r2(totalTax),
      exitEvents: exitLog.length,
      equityCurve: curve,
      benchmark: benchmarkOut,
      benchmarkDiffPct,
      tradeLog,
      closedTrades: closedPositions.slice().reverse(),
      breakers,
      openPositions,
      state,
      disclaimer: DISCLAIMER,
    };
  }

  /* ───────────────────────── 다음 거래일 장전 주문 계획 ───────────────────────── */

  /**
   * buildNextDayPlan(seriesByCode, backtest, opts)
   *  - backtest.openPositions/state는 백테스트가 끝난 마지막 봉 시점의 가상 포트폴리오.
   *  - 마지막 봉(종가 확정) 기준 신호로 "다음 거래일 시가" 가상 주문 후보를 만든다.
   *  - 실제 주문이 아니라 가상 주문표다. 권장 매수가는 전일 종가 기준(체결은 다음 거래일 시가 가정).
   */
  function buildNextDayPlan(seriesByCode, backtest, opts) {
    opts = opts || {};
    const benchmarkCode = String(opts.benchmarkCode || '069500');
    const map = normalizeSeries(seriesByCode);
    const bt = backtest && backtest.ok ? backtest : null;
    const state = (bt && bt.state) || {};
    const openPositions = (bt && bt.openPositions) || [];
    const held = new Set(openPositions.map(p => p.code));
    const reserveCash = state.reserveCash != null ? state.reserveCash : RULES.reserveCash;
    const engineCap = state.engineCap != null ? state.engineCap : 600000;
    const slotBudget = state.slotBudget != null ? state.slotBudget : RULES.slotBudget;
    const cashNow = state.cash != null ? state.cash : INITIAL_CAPITAL;
    const cooldownDaysLeft = state.cooldownDaysLeft || 0;

    const staying = openPositions.filter(p => !p.pendingExit);
    const investedCost = staying.reduce((s, p) => s + (p.entryPrice * p.qty * (1 + FEES.buyPct / 100)), 0);
    const availableCash = Math.max(0, cashNow - reserveCash);
    const budgetLeft = Math.max(0, Math.min(engineCap - investedCost, availableCash));
    const perSlotBudget = Math.min(slotBudget, budgetLeft);
    const freeSlotsRaw = Math.max(0, RULES.maxPositions - staying.length);
    const freeSlots = cooldownDaysLeft > 0 ? 0 : freeSlotsRaw;

    const excluded = [];
    const screened = [];
    const passing = [];
    let asOf = state.asOf || (bt && bt.endDate) || null;

    for (const [code, st] of map) {
      if (code === benchmarkCode) continue;
      const stock = { code, name: st.name, bars: st.bars, ind: computeIndicators(st.bars) };
      const bi = st.bars.length - 1;
      const ev = evaluateEntry(stock, bi);
      const price = ev.price != null ? r2(ev.price) : null;
      if (!asOf) asOf = st.bars[bi].date;

      if (ev.excluded) {
        excluded.push({
          code, name: st.name, price,
          reasonCode: 'highPrice',
          reason: ev.reason,
        });
        continue;
      }
      if (held.has(code)) {
        screened.push({
          code, name: st.name, price, status: 'held',
          trend: ev.trend ? ev.trend.label : null, trendOk: !!(ev.trend && ev.trend.ok),
          reasons: ev.reasons || [], timingCount: (ev.timing || []).length,
          rsi14: ev.rsi14 != null ? r2(ev.rsi14) : null,
        });
        continue;
      }
      if (!ev.pass) {
        screened.push({
          code, name: st.name, price, status: 'noSignal',
          trend: ev.trend ? ev.trend.label : null,
          trendOk: !!(ev.trend && ev.trend.ok),
          timingCount: (ev.timing || []).length,
          timing: (ev.timing || []).map(t => t.label),
          reasons: ev.reasons || [],
          rsi14: ev.rsi14 != null ? r2(ev.rsi14) : null,
          atr14: ev.atr14 != null ? r2(ev.atr14) : null,
          note: (ev.trend && ev.trend.ok)
            ? '추세 충족 · 타이밍 신호 없음'
            : ((ev.timing && ev.timing.length) ? '타이밍 충족 · 추세 미충족(' + (ev.trend ? ev.trend.label : '—') + ')' : '추세·타이밍 모두 미충족'),
        });
        continue;
      }
      const plan = buildPricePlan(ev.price, ev.atr14);
      passing.push({
        stock, code, name: st.name,
        price: ev.price,
        score: ev.score,
        reasons: ev.reasons,
        trend: ev.trend.label,
        rsi14: ev.rsi14 != null ? r2(ev.rsi14) : null,
        atr14: ev.atr14 != null ? r2(ev.atr14) : null,
        sma60: ev.sma60 != null ? r2(ev.sma60) : null,
        sma120: ev.sma120 != null ? r2(ev.sma120) : null,
        ...plan,
        lastDate: st.bars[bi].date,
      });
    }

    passing.sort(compareCandidates);

    const orders = [];
    const standby = [];
    for (const c of passing) {
      const qty = perSlotBudget > 0 ? Math.floor(perSlotBudget / (c.price * (1 + FEES.buyPct / 100))) : 0;
      const amount = qty > 0 ? r2(c.price * qty * (1 + FEES.buyPct / 100)) : 0;
      const item = {
        code: c.code, name: c.name, price: r2(c.price),
        qty, amount,
        budgetPerSlot: r2(perSlotBudget),
        stopPct: c.stopPct, stopPrice: c.stopPrice,
        tp1Pct: c.tp1Pct, tp1Price: c.tp1Price,
        tp2Pct: c.tp2Pct, tp2Price: c.tp2Price,
        reasons: c.reasons, trend: c.trend,
        score: c.score, rsi14: c.rsi14, atr14: c.atr14,
        sma60: c.sma60, sma120: c.sma120,
        lastDate: c.lastDate,
      };
      if (orders.length < freeSlots && qty >= 1) {
        item.orderable = true;
        orders.push(item);
      } else {
        item.orderable = false;
        item.blockReason = qty < 1 ? (perSlotBudget <= 0 ? '투입 가능 예산 없음(유보 현금 10%·엔진 A 한도)' : '1주 가격이 슬롯 예산을 초과') : '보유 슬롯 한도(최대 3종목)';
        standby.push(item);
      }
    }

    let noOrderReason = null;
    if (!orders.length) {
      if (cooldownDaysLeft > 0) noOrderReason = '서킷브레이커 쿨다운 ' + cooldownDaysLeft + '거래일 남음 — 신규 매수 중단';
      else if (freeSlots <= 0) noOrderReason = '보유 슬롯 3/3 — 새 매수 없음 (기존 포지션 청산·익절 관리)';
      else if (perSlotBudget < 1) noOrderReason = '투입 가능 예산 없음 (예비 현금 10% 유보 · 엔진 A 60% 한도)';
      else if (passing.length) noOrderReason = '후보가 슬롯 예산(약 ' + Math.round(perSlotBudget).toLocaleString('ko-KR') + '원)보다 비싸 1주도 매수 불가';
      else noOrderReason = '오늘 종가 기준 진입 조건(추세 + RSI≤42·Squeeze 전환·UT BUY)을 모두 충족한 종목 없음';
    }

    // 기존 보유 — 다음 거래일 행동 안내
    const exitOrders = openPositions.map(p => {
      const actions = [];
      if (p.pendingExit) actions.push({ type: 'sellOpen', label: '다음 시가 전량 청산 예정 — ' + (p.pendingExit.reason === 'ST하락' ? 'SuperTrend 하락 전환' : p.pendingExit.reason), reason: p.pendingExit.reason });
      if (p.holdingDays != null && p.holdingDays >= RULES.maxHoldDays) actions.push({ type: 'timeStop', label: '시간 손절 12거래일 도달 — 종가 청산 대상' });
      return {
        code: p.code, name: p.name, qty: p.qty,
        entryDate: p.entryDate, entryPrice: p.entryPrice,
        lastClose: p.lastClose,
        unrealizedPnlPct: p.unrealizedPnlPct,
        stopPrice: p.stopPrice, stopPct: p.stopPct,
        tp1Price: p.tp1Price, tp2Price: p.tp2Price, tp1Done: p.tp1Done,
        holdingDays: p.holdingDays, daysToTimeStop: p.daysToTimeStop,
        pendingExit: p.pendingExit || null,
        actions,
      };
    });

    const initialCapital = state.initialCapital != null ? state.initialCapital : INITIAL_CAPITAL;

    return {
      asOf,
      nextSessionNote: '다음 거래일 장전 가상 주문 계획 — 기준일 ' + (asOf || '—') + ' 종가, 체결은 다음 거래일 시가 가정(가상)',
      budget: {
        total: initialCapital,
        engineA: r2(initialCapital * RULES.engineAPct / 100),
        standby: r2(initialCapital * RULES.standbyPct / 100),
        reserveCash: r2(initialCapital * RULES.reservePct / 100),
        perSlotBudget: r2(perSlotBudget),
        availableCash: r2(availableCash),
        budgetLeft: r2(budgetLeft),
        engineAPct: RULES.engineAPct, standbyPct: RULES.standbyPct, reservePct: RULES.reservePct,
      },
      portfolio: {
        asOf,
        cash: r2(cashNow),
        equity: bt ? bt.finalEquity : null,
        invested: state.invested != null ? state.invested : null,
        reserveCash: r2(reserveCash),
        freeSlots,
        freeSlotsRaw,
        maxPositions: RULES.maxPositions,
        cooldownDaysLeft,
        positions: exitOrders,
      },
      orders,
      standby,
      exitOrders,
      excluded,
      screened,
      passingCount: passing.length,
      noOrderReason,
      disclaimer: DISCLAIMER,
    };
  }

  /* ═════════════════════════ v2 전략 — 저회전 추세추종 · 지수+현금 스위칭 ═════════════════════════ */

  /** v2 비용(%) — 주식 0.015/0.015/0.15 · 국내 주식형 ETF 0.015/0.015/0 (증권거래세 0%) */
  const V2_FEES = {
    stock: { buyPct: 0.015, sellPct: 0.015, taxPct: 0.15 },
    etf: { buyPct: 0.015, sellPct: 0.015, taxPct: 0 },
  };

  const V2_RULES = {
    trendSwing: {
      maxUnitPrice: 200000,       // 1주 가격 상한(원) — v1과 동일 필터
      maxPositions: 3,            // 최대 보유 종목 수
      investPct: 90,              // 투입 상한 90% (900,000원)
      slotBudget: 300000,         // 슬롯 1개당 약 300,000원
      reservePct: 10,             // 예비 현금 10% 유보
      reserveCash: 100000,        // 1,000,000 × 10%
      smaShort: 60,
      smaLong: 120,
      breakoutLookback: 20,       // 직전 20거래일 최고가 돌파
      stopLossPct: 8,             // 여유 손절 최대 -8%
      atrPeriod: 14,
      atrMult: 2.5,               // 또는 -2.5 × ATR(14) 중 먼저 닿는 쪽
      trendExitDays: 2,           // 종가 < SMA60 2거래일 연속 → 다음 거래일 시가 청산
      buyPct: 0.015,
      sellPct: 0.015,
      taxPct: 0.15,
    },
    indexSwitch: {
      code: '069500',
      name: 'KODEX 200',
      smaPeriod: 60,
      investPct: 90,              // 신호 ON 시 가용 현금의 90% 매수
      reservePct: 10,
      reserveCash: 100000,        // 100,000원 예비 현금 유보
      exitBelowDays: 2,           // 종가 < SMA60 2거래일 연속 → OFF(다음 거래일 시가 매도)
      buyPct: 0.015,
      sellPct: 0.015,
      taxPct: 0,                  // 국내 주식형 ETF: 증권거래세 0%
    },
  };

  /**
   * v3(8전략 비교) 규칙 상수 — 기존 v1·v2 규칙(V2_RULES)은 손대지 않는다.
   *  · 모든 전략: 초기 1,000,000원 · 국내 상장 ETF 매수 0.015% / 매도 0.015% / 증권거래세 0% · 미래 참조 금지(i일 종가 신호 → i+1일 시가 체결)
   */
  const V3_RULES = {
    dualMomentum: {
      lookbackDays: 126,          // 최근 126거래일(약 6개월) 수익률
      investPct: 95,              // 최고 자산에 총자산의 95% 투자
      reservePct: 5,              // 5% 현금 유보
      riskAssets: [
        { key: 'korea', code: '069500', name: 'KODEX 200', label: '한국 주식(KODEX 200)' },
        { key: 'us', code: '133690', name: 'TIGER 미국나스닥100', label: '미국 주식(TIGER 미국나스닥100)' },
        { key: 'gold', code: '132030', name: 'KODEX 골드선물(H)', label: '금(KODEX 골드선물(H))' },
      ],
      safeAsset: { key: 'bond', code: '153130', name: 'KODEX 단기채권', label: '단기채(KODEX 단기채권)' },
      buyPct: 0.015,
      sellPct: 0.015,
      taxPct: 0,                  // 국내 상장 ETF: 증권거래세 0%
    },
    coreSatellite: {
      corePct: 70,                // 핵심: v2 ② 지수+현금 스위칭
      satellitePct: 30,           // 위성: v2 ① 저회전 추세추종
      rebalanceFeePct: 0.015,     // 리밸런싱 매도·매수 각 1회 수수료(증권거래세 0%)
    },
    meanReversion: {
      code: '069500', name: 'KODEX 200',
      bbPeriod: 20, bbMult: 2,    // Bollinger Bands(20, 2)
      rsiPeriod: 14, rsiEntryMax: 35, rsiExitMin: 60,
      adxPeriod: 14, adxMax: 35,  // ADX(14) < 35 일 때만 진입
      stopLossPct: 5,             // -5% 손절(장중 저가/갭 시가)
      investPct: 90,              // 가용 현금의 90% 매수
      reservePct: 10,
      reserveCash: 100000,        // 1,000,000 × 10%
      buyPct: 0.015,
      sellPct: 0.015,
      taxPct: 0,
    },
    turtleAdx: {
      assets: [
        { key: 'korea', code: '069500', name: 'KODEX 200' },
        { key: 'us', code: '133690', name: 'TIGER 미국나스닥100' },
      ],
      donchianEntry: 20,          // 직전 20거래일 고가 돌파
      donchianExit: 10,           // 직전 10거래일 저가 이탈
      stPeriod: 10, stMult: 3,    // SuperTrend(10, 3)
      adxPeriod: 14, adxMin: 20,  // ADX(14) ≥ 20
      slotPct: 45,                // 슬롯 1개 최대 45%(450,000원)
      totalPct: 90,               // 총 투입 상한 90%(900,000원)
      reservePct: 10,
      reserveCash: 100000,        // 1,000,000 × 10%
      buyPct: 0.015,
      sellPct: 0.015,
      taxPct: 0,
    },
  };

  const RULE_TEXT = {
    v1: [
      '초기 1,000,000원 · 매수 수수료 0.015% + 매도 수수료 0.015% + 증권거래세 0.15% (왕복 0.18%)',
      '대상: 1주 200,000원 이하 종목 · 최대 3종목 × 약 200,000원(엔진 A 60% = 600,000원 상한) · 예비 현금 10%(100,000원) 유보',
      '진입: 추세(종가 > SMA120 또는 SMA60 > SMA120) AND 타이밍(RSI(14) ≤ 42 · Squeeze turnUp1/zeroCrossUp/fireUp · UT Bot BUY) → 다음 거래일 시가',
      '청산: 손절 -4% 또는 -1.8×ATR(14) 중 먼저 닿는 쪽 · 1차 익절 +6%(절반 매도·본절 이동) · 2차 익절 +14% · SuperTrend 하락 전환 다음날 시가 · 시간 손절 12거래일 종가',
      '방어: 월 누적 손실 -6% → 3거래일 신규 매수 쿨다운',
    ],
    trendSwing: [
      '초기 1,000,000원 · 매수 수수료 0.015% + 매도 수수료 0.015% + 증권거래세 0.15%',
      '대상: 1주 200,000원 이하 종목 · 최대 3종목 · 투입 상한 90%(900,000원, 슬롯당 약 300,000원) · 예비 현금 10%(100,000원) 유보',
      '진입(종가 확정): 종가 > SMA120 AND SMA60 > SMA120 AND [직전 20거래일 최고가 돌파 OR Squeeze turnUp1/zeroCrossUp/fireUp OR UT Bot BUY] → 다음 거래일 시가',
      '청산: 여유 손절 -8% 또는 -2.5×ATR(14) 중 먼저 닿는 쪽(장중 저가 기준, 갭은 시가) · 추세 이탈: 종가 < SMA60 2거래일 연속 → 다음 거래일 시가 전량',
      '고정 익절·시간 손절 없음 — 추세를 끝까지 따라갑니다. 미래 참조 금지: i일 종가 신호는 i+1일 시가 체결',
    ],
    indexSwitch: [
      '초기 1,000,000원 · 대상: KODEX 200(069500) 단일 종목 · 국내 주식형 ETF 기준 수수료만 반영(매수 0.015% · 매도 0.015% · 증권거래세 0%)',
      '신호 ON: 종가 > SMA60 → 다음 거래일 시가 가용 현금의 90% 매수(100,000원 예비 현금 유보, 정수 주수)',
      '신호 OFF: 종가 < SMA60 2거래일 연속 → 다음 거래일 시가 전량 매도 → 현금 대기(가짜 이자·단기채 수익 없음)',
      '보유 중 종가 > SMA60이면 계속 보유(ON 유지). 종가 = SMA60은 이탈로 세지 않음. 미래 참조 금지: i일 종가 신호는 i+1일 시가 체결',
    ],
    dualMomentum: [
      '초기 1,000,000원 · 자산 풀: KODEX 200(069500) · TIGER 미국나스닥100(133690) · KODEX 골드선물(H)(132030) vs 안전자산 KODEX 단기채권(153130) · 국내 상장 ETF 매수 0.015%·매도 0.015%·증권거래세 0%',
      '매월 마지막 거래일 종가에 각 위험자산의 최근 126거래일(약 6개월) 수익률을 계산 → 최고 자산이 > 0%면 그 자산에 총자산의 95% 투자(5% 현금 유보, 정수 주수)',
      '최고 모멘텀이 ≤ 0%면 KODEX 단기채권으로 대피(단기채 데이터가 없으면 현금) · 현재 보유 자산과 목표 자산이 같으면 매매를 생략해 비용을 줄임',
      '신호는 i일(월말) 종가 확정 후 판단 → i+1일(다음 거래일) 시가 체결. 미래 참조 금지 · 실데이터 그대로 표시',
    ],
    coreSatellite: [
      '초기 1,000,000원 · 핵심 70%: v2 ② 지수+현금 스위칭(KODEX 200 · SMA60 2일 이탈) · 위성 30%: v2 ① 저회전 추세추종(개별주 3종목)',
      '두 구성 전략의 일봉 수익률을 70:30으로 가중 합성 · 매년 첫 거래일 70:30으로 리밸런싱(드리프트가 있으면 그만큼 매매)',
      '리밸런싱 비용: 회전금액(매도=매수) × 0.015% × 2(매도·매수 각 1회, 국내 ETF 증권거래세 0%)을 합성 자산에서 차감',
      '구성 전략의 거래 비용·세금은 각 전략 수익률에 이미 반영 · 표의 수수료+세금은 70:30 가중 근사 + 리밸런싱 비용 · 미래 참조 금지',
    ],
    meanReversion: [
      '초기 1,000,000원 · 대상: KODEX 200(069500) 단일 · 지표: Bollinger Bands(20, 2) + RSI(14) + ADX(14) · 국내 상장 ETF 매수 0.015%·매도 0.015%·증권거래세 0%',
      '진입(종가): 종가 < BB 하단 AND RSI(14) < 35 AND ADX(14) < 35(강한 폭락장 칼날 회피) → 다음 거래일 시가 가용 현금의 90% 매수(10% 예비 현금 유보)',
      '청산(종가): 종가 ≥ BB 중심(SMA20) OR RSI(14) > 60 → 다음 거래일 시가 전량 매도',
      '손절: 진입가 대비 -5% — 장중 저가가 닿으면 그 가격, 갭 하락이면 시가에 즉시 청산 · 미래 참조 금지: i일 종가 신호 → i+1일 시가 체결',
    ],
    turtleAdx: [
      '초기 1,000,000원 · 대상: KODEX 200(069500) + TIGER 미국나스닥100(133690) · 슬롯당 최대 45%(450,000원) · 총 투입 90% · 예비 현금 10%(100,000원) · 각 슬롯 독립 진입/청산',
      '지표: Donchian 20일 고가 돌파 + SuperTrend(10, 3) 상승 + ADX(14) ≥ 20',
      '진입(종가): 종가 > 직전 20거래일 고가 AND SuperTrend 상승 AND ADX(14) ≥ 20 → 다음 거래일 시가 슬롯 예산 매수',
      '청산(종가): SuperTrend 하락 전환 OR 종가 < 직전 10거래일 저가 → 다음 거래일 시가 전량 매도 · 별도 손절 없음(추세 지표 청산) · 미래 참조 금지',
    ],
  };

  /** 직전 lookback 거래일의 최고가(오늘 봉 제외) — 20일 고가 돌파 판정용 */
  function priorHigh(bars, idx, lookback) {
    if (!Array.isArray(bars) || idx < lookback || lookback < 1) return null;
    let hi = -Infinity;
    for (let k = idx - lookback; k < idx; k++) {
      const h = num(bars[k] && bars[k].high);
      if (h != null && h > hi) hi = h;
    }
    return isFinite(hi) ? hi : null;
  }

  /** v2 ① 여유 손절 비율(%) — -8% 또는 -2.5 × ATR(14)% 중 먼저 닿는(더 타이트한) 쪽 */
  function trendStopPct(price, atr14) {
    const atr = num(atr14);
    const R = V2_RULES.trendSwing;
    if (atr != null && atr > 0 && price > 0) {
      const atrPct = (atr / price) * 100;
      if (atrPct > 0) return Math.min(R.stopLossPct, R.atrMult * atrPct);
    }
    return R.stopLossPct;
  }

  /**
   * v2 ① 진입 조건 판정 (i일 종가 확정 시점).
   *  · 1주 200,000원 초과는 제외(excluded)
   *  · 추세: 종가 > SMA120 AND SMA60 > SMA120
   *  · 트리거: 직전 20거래일 최고가 돌파 OR Squeeze turnUp1/zeroCrossUp/fireUp OR UT Bot BUY
   */
  function evaluateTrendSwingEntry(stock, idx) {
    const ind = stock && stock.ind;
    const bars = stock && stock.bars;
    const R = V2_RULES.trendSwing;
    if (!ind || !bars || idx < 0 || idx >= bars.length) {
      return { pass: false, reason: '데이터 없음', price: null, signals: [], reasons: [], score: 0, excluded: false };
    }
    const price = ind.closes[idx];
    if (!(price > 0)) {
      return { pass: false, reason: '가격 없음', price: null, signals: [], reasons: [], score: 0, excluded: false };
    }
    if (price > R.maxUnitPrice) {
      return {
        pass: false, excluded: true, reasonCode: 'highPrice', price,
        reason: '1주 ' + Math.round(price).toLocaleString('ko-KR') + '원 > 200,000원 필터',
        signals: [], reasons: [], score: 0, trendOk: false, atr14: ind.atr14 ? ind.atr14[idx] : null,
      };
    }
    const sma60 = ind.sma60 ? ind.sma60[idx] : null;
    const sma120 = ind.sma120 ? ind.sma120[idx] : null;
    const trendOk = sma60 != null && sma120 != null && price > sma120 && sma60 > sma120;
    const ph = priorHigh(bars, idx, R.breakoutLookback);
    const breakout = ph != null && price > ph;

    const signals = [];
    let score = 0;
    if (breakout) { signals.push('20일 고가 돌파'); score += 30; }
    const sq = ind.squeeze;
    if (sq) {
      if (sq.fireUp && sq.fireUp[idx]) { signals.push('Squeeze fireUp'); score += 25; }
      if (sq.zeroCrossUp && sq.zeroCrossUp[idx]) { signals.push('Squeeze zeroCrossUp'); score += 20; }
      if (sq.turnUp1 && sq.turnUp1[idx]) { signals.push('Squeeze turnUp1'); score += 16; }
    }
    if (ind.utBuy && ind.utBuy.has(idx)) { signals.push('UT Bot BUY'); score += 20; }

    const pass = trendOk && signals.length > 0;
    const trendLabel = (price > (sma120 != null ? sma120 : Infinity) ? '종가 > SMA120' : '종가 ≤ SMA120') + ' · ' +
      (sma60 != null && sma120 != null && sma60 > sma120 ? 'SMA60 > SMA120' : 'SMA60 ≤ SMA120');
    return {
      pass, excluded: false, price, trendOk, trend: trendLabel,
      sma60, sma120, breakout, priorHigh: ph,
      signals, reasons: signals, timing: signals,
      score: pass ? score + 10 : 0,
      atr14: ind.atr14 ? ind.atr14[idx] : null,
    };
  }

  function compareTrendCandidates(a, b) {
    if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
    return String(a.code || '').localeCompare(String(b.code || ''));
  }

  /**
   * 같은 기간 단순 보유 벤치마크 곡선 — KODEX 200이 있으면 단순 보유, 없으면 유니버스 동일가중.
   * 반환: { benchmarkOut, benchEquity:[일별 평가액|null] }
   */
  function buildSimpleBenchmark(calendar, benchmarkSource, benchIdxByDate, stocks, initialCapital) {
    if (benchmarkSource) {
      const aligned = [];
      let lastClose = null;
      for (const d of calendar) {
        const bi = benchIdxByDate.get(d);
        if (bi !== undefined) lastClose = benchmarkSource.bars[bi].close;
        aligned.push(lastClose);
      }
      const startClose = aligned[0] || null;
      const benchEquity = [];
      const bcurve = [];
      let peak = initialCapital, bmdd = 0;
      for (let t = 0; t < calendar.length; t++) {
        const c = aligned[t];
        if (startClose > 0 && c > 0) {
          const eq = r2(initialCapital * (c / startClose));
          if (eq > peak) peak = eq;
          const dd = (eq / peak - 1) * 100;
          if (dd < bmdd) bmdd = dd;
          benchEquity.push(eq);
          bcurve.push(eq);
        } else {
          benchEquity.push(null);
          bcurve.push(null);
        }
      }
      const lastEq = bcurve[bcurve.length - 1];
      return {
        benchEquity,
        benchmarkOut: {
          code: benchmarkSource.code, name: benchmarkSource.name, source: 'kodex200',
          label: benchmarkSource.name + ' 단순 보유(같은 기간, 수수료 미반영)',
          finalEquity: r2(lastEq != null ? lastEq : initialCapital),
          totalReturnPct: lastEq != null ? r2((lastEq / initialCapital - 1) * 100) : null,
          mddPct: r2(bmdd),
          curve: bcurve,
        },
      };
    }
    // 유니버스 동일가중 단순 보유(벤치마크 없을 때)
    const retByStock = [];
    const endDate = calendar[calendar.length - 1];
    for (const st of stocks) {
      const bi0 = st.idxByDate.get(calendar[0]);
      if (bi0 === undefined) continue;
      const bi1 = st.idxByDate.get(endDate);
      const p0 = st.bars[bi0].close;
      const p1 = bi1 !== undefined ? st.bars[bi1].close : st.bars[st.bars.length - 1].close;
      if (p0 > 0 && p1 > 0) retByStock.push({ st, p0 });
    }
    const bcurve = [];
    const benchEquity = [];
    let peak = initialCapital, bmdd = 0;
    for (let t = 0; t < calendar.length; t++) {
      const d = calendar[t];
      let sum = 0, n = 0;
      for (const r of retByStock) {
        const bi = r.st.idxByDate.get(d);
        const px = bi !== undefined ? r.st.bars[bi].close : null;
        if (px != null && r.p0 > 0) { sum += px / r.p0; n++; }
      }
      const eq = n ? r2(initialCapital * (sum / n)) : null;
      if (eq != null) {
        if (eq > peak) peak = eq;
        const dd = (eq / peak - 1) * 100;
        if (dd < bmdd) bmdd = dd;
      }
      benchEquity.push(eq);
      bcurve.push(eq);
    }
    const lastEq = bcurve[bcurve.length - 1];
    return {
      benchEquity,
      benchmarkOut: {
        code: null, name: '유니버스 동일가중 단순 보유', source: 'equalWeight',
        label: '유니버스 동일가중 단순 보유(같은 기간, 수수료 미반영)',
        finalEquity: r2(lastEq != null ? lastEq : initialCapital),
        totalReturnPct: lastEq != null ? r2((lastEq / initialCapital - 1) * 100) : null,
        mddPct: r2(bmdd),
        curve: bcurve,
      },
    };
  }

  /**
   * v2 ① 저회전 추세추종 백테스트.
   *  · 초기 1,000,000원 · 최대 3종목 · 투입 상한 90%(900,000원, 슬롯당 약 300,000원) · 예비 현금 10%(100,000원)
   *  · 진입: 종가 > SMA120 AND SMA60 > SMA120 AND (20일 고가 돌파 OR Squeeze 전환 OR UT Bot BUY) → 다음 거래일 시가
   *  · 청산: 여유 손절 -8% 또는 -2.5×ATR(14) 중 먼저 닿는 쪽(장중 저가, 갭은 시가) · 종가 < SMA60 2거래일 연속 → 다음 거래일 시가
   *  · 시간 손절·고정 익절 없음. 미래 참조 금지: i일 종가 신호 → i+1일 시가 체결.
   */
  function backtestTrendSwing(seriesByCode, opts) {
    opts = opts || {};
    const IND = getIndicators();
    if (!IND) return { ok: false, error: '지표 모듈(indicators.js)을 불러오지 못했습니다.' };
    const R = V2_RULES.trendSwing;
    const initialCapital = num(opts.capital) > 0 ? num(opts.capital) : INITIAL_CAPITAL;
    const reserveCash = initialCapital * (R.reservePct / 100);
    const investCap = initialCapital * (R.investPct / 100);
    const slotBudget = investCap / R.maxPositions;
    const backtestDays = Math.max(5, Math.round(num(opts.backtestDays) || RULES.backtestDays));
    const benchmarkCode = String(opts.benchmarkCode || '069500');

    const map = normalizeSeries(seriesByCode);
    const benchmarkSource = map.get(benchmarkCode) || null;
    const stocks = [...map.values()].filter(s => s.code !== benchmarkCode);
    if (!stocks.length) return { ok: false, error: '백테스트할 종목 일봉이 없습니다.' };

    for (const st of stocks) {
      st.ind = computeIndicators(st.bars);
      st.idxByDate = new Map();
      st.bars.forEach((b, i) => st.idxByDate.set(b.date, i));
    }
    let benchIdxByDate = null;
    if (benchmarkSource) {
      benchIdxByDate = new Map();
      benchmarkSource.bars.forEach((b, i) => benchIdxByDate.set(b.date, i));
    }

    const dateSet = new Set();
    for (const st of stocks) for (const b of st.bars) dateSet.add(b.date);
    if (benchmarkSource) for (const b of benchmarkSource.bars) dateSet.add(b.date);
    const allDates = [...dateSet].sort();
    const cal = sliceCalendar(allDates, backtestDays, opts.periodOffset);
    const calendar = cal.calendar;
    if (calendar.length < 2) return { ok: false, error: '공통 거래일이 부족합니다.' };

    const bench = buildSimpleBenchmark(calendar, benchmarkSource, benchIdxByDate, stocks, initialCapital);
    const benchmarkOut = bench.benchmarkOut;
    const benchEquity = bench.benchEquity;

    let cash = initialCapital;
    let positions = [];
    const closedPositions = [];
    const exitLog = [];
    const curve = [];
    let pendingEntries = [];
    let totalFees = 0, totalTax = 0;
    let peakEquity = initialCapital;

    function sellLeg(pos, qty, price, date, reason, t, phase) {
      if (!(qty > 0)) return;
      qty = Math.min(qty, pos.qty);
      const sell = calcSell(price, qty);
      cash += sell.proceeds;
      totalFees += sell.fee;
      totalTax += sell.tax;

      const entryGross = pos.entryPrice * qty;
      const buyFeePart = entryGross * (R.buyPct / 100);
      const pnl = sell.proceeds - entryGross - buyFeePart;
      const pnlPct = (entryGross + buyFeePart) > 0 ? (pnl / (entryGross + buyFeePart)) * 100 : 0;

      pos.qty -= qty;
      pos.realizedPnl += pnl;
      pos.sellFees += sell.fee;
      pos.realizedTax += sell.tax;
      pos.proceeds += sell.proceeds;

      const leg = {
        date, code: pos.code, name: pos.name,
        entryDate: pos.entryDate, entryPrice: r2(pos.entryPrice),
        exitPrice: r2(price), qty,
        pnl: r2(pnl), pnlPct: r2(pnlPct),
        reason, phase,
        holdingDays: t - pos.entryT,
        partial: pos.qty > 0,
        remainingQty: pos.qty,
      };
      exitLog.push(leg);
      pos.legs.push(leg);

      if (pos.qty === 0) {
        const totalPnl = pos.realizedPnl;
        const pnlPctAll = pos.costBasis > 0 ? (totalPnl / pos.costBasis) * 100 : 0;
        closedPositions.push({
          code: pos.code, name: pos.name,
          entryDate: pos.entryDate, exitDate: date,
          entryPrice: r2(pos.entryPrice), exitPrice: r2(price),
          qty: pos.initQty,
          pnl: r2(totalPnl),
          pnlPct: r2(pnlPctAll),
          costBasis: r2(pos.costBasis),
          proceeds: r2(pos.proceeds),
          fees: r2(pos.buyFee + pos.sellFees),
          tax: r2(pos.realizedTax),
          finalReason: reason,
          legs: pos.legs,
          holdingDays: t - pos.entryT,
          signals: pos.signals,
        });
        positions = positions.filter(p => p !== pos);
      }
    }

    for (let t = 0; t < calendar.length; t++) {
      const date = calendar[t];

      /* 1) 시가 — 전일 종가에 예약된 추세 이탈(SMA60 2일 연속 하회) 청산 */
      for (const pos of positions.slice()) {
        if (!pos.pendingExit) continue;
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue;
        const bar = st.bars[bi];
        sellLeg(pos, pos.qty, bar.open, date, pos.pendingExit.reason, t, 'open');
      }

      /* 2) 시가 — 전일 종가 매수 신호 체결 (최대 3종목 · 슬롯 약 300,000원 · 투입 상한 900,000원 · 유보 현금 100,000원) */
      const entriesToday = pendingEntries;
      pendingEntries = [];
      for (const cand of entriesToday) {
        if (positions.length >= R.maxPositions) break;
        if (positions.some(p => p.code === cand.code)) continue;
        const st = cand.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue;
        const bar = st.bars[bi];
        const entryPx = bar.open;
        if (!(entryPx > 0) || entryPx > R.maxUnitPrice) continue;

        const investedCost = positions.reduce((s, p) => s + p.costBasis, 0);
        const budget = Math.min(slotBudget, investCap - investedCost, cash - reserveCash);
        if (!(budget > 0)) break;
        const qty = Math.floor(budget / (entryPx * (1 + R.buyPct / 100)));
        if (qty < 1) continue;
        const buy = calcBuy(entryPx, qty);
        if (buy.total > cash - reserveCash + 1e-6) continue;

        cash -= buy.total;
        totalFees += buy.fee;
        const sp = trendStopPct(entryPx, cand.atr14);
        positions.push({
          code: st.code, name: st.name, stock: st,
          qty, initQty: qty,
          entryPrice: entryPx, entryDate: date, entryT: t,
          costBasis: buy.total,
          stopPct: r2(sp),
          stopPrice: r2(entryPx * (1 - sp / 100)),
          belowSma60Days: 0,
          realizedPnl: 0, buyFee: buy.fee, sellFees: 0, realizedTax: 0, proceeds: 0,
          legs: [], pendingExit: null,
          signals: cand.reasons, score: cand.score, atr14: cand.atr14,
          lastPrice: entryPx, lastBarIdx: bi,
        });
      }

      /* 3) 장중 — 여유 손절(-8% 또는 -2.5×ATR 중 먼저 닿는 쪽, 갭은 시가). 고정 익절 없음 */
      for (const pos of positions.slice()) {
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue;
        const bar = st.bars[bi];
        if (bar.low <= pos.stopPrice) {
          const fill = bar.open <= pos.stopPrice ? bar.open : pos.stopPrice;
          sellLeg(pos, pos.qty, fill, date, '손절', t, 'intraday');
        }
      }

      /* 4) 종가 — 추세 이탈: 종가 < SMA60 2거래일 연속이면 다음 거래일 시가 청산 예약 */
      for (const pos of positions) {
        if (pos.pendingExit) continue;
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi === undefined) continue;
        const sma60 = st.ind.sma60 ? st.ind.sma60[bi] : null;
        const close = st.bars[bi].close;
        if (sma60 != null && close < sma60) pos.belowSma60Days = (pos.belowSma60Days || 0) + 1;
        else pos.belowSma60Days = 0;
        if (pos.belowSma60Days >= R.trendExitDays) {
          pos.pendingExit = { reason: '추세이탈', signalDate: date, sma60: r2(sma60) };
        }
      }

      /* 5) 당일 종가 평가 */
      let investedValue = 0;
      for (const pos of positions) {
        const st = pos.stock;
        const bi = st.idxByDate.get(date);
        if (bi !== undefined) { pos.lastPrice = st.bars[bi].close; pos.lastBarIdx = bi; }
        investedValue += pos.qty * pos.lastPrice;
      }
      const equity = cash + investedValue;
      if (equity > peakEquity) peakEquity = equity;
      const drawdownPct = peakEquity > 0 ? (equity / peakEquity - 1) * 100 : 0;
      const benchEq = benchEquity[t] != null ? benchEquity[t] : null;
      curve.push({
        date,
        equity: r2(equity),
        cash: r2(cash),
        invested: r2(investedValue),
        positions: positions.length,
        drawdownPct: r2(drawdownPct),
        benchmark: benchEq,
      });

      /* 6) 종가 — 내일 시가 매수 후보 산출 */
      if (t < calendar.length - 1) {
        const heldCodes = new Set(positions.map(p => p.code));
        const staying = positions.filter(p => !p.pendingExit).length;
        const slots = R.maxPositions - staying;
        if (slots > 0) {
          const cands = [];
          for (const st of stocks) {
            if (heldCodes.has(st.code)) continue;
            const bi = st.idxByDate.get(date);
            if (bi === undefined) continue;
            const ev = evaluateTrendSwingEntry({ code: st.code, name: st.name, bars: st.bars, ind: st.ind }, bi);
            if (!ev || !ev.pass) continue;
            cands.push({
              stock: st, code: st.code, name: st.name,
              score: ev.score, reasons: ev.reasons, atr14: ev.atr14,
              price: ev.price, trend: ev.trend, signalDate: date,
              priorHigh: ev.priorHigh, sma60: ev.sma60, sma120: ev.sma120,
            });
          }
          cands.sort(compareTrendCandidates);
          pendingEntries = cands.slice(0, slots + 2);
        }
      }
    }

    const endT = calendar.length - 1;
    const endDate = calendar[endT];
    const finalEquity = curve[endT].equity;
    const totalReturn = finalEquity - initialCapital;
    const totalReturnPct = initialCapital > 0 ? (finalEquity / initialCapital - 1) * 100 : 0;
    const mddPct = curve.reduce((m, p) => Math.min(m, p.drawdownPct), 0);

    const wins = closedPositions.filter(p => p.pnl > 0);
    const losses = closedPositions.filter(p => p.pnl < 0);
    const flat = closedPositions.filter(p => p.pnl === 0);
    const grossProfit = wins.reduce((s, p) => s + p.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, p) => s + p.pnl, 0));
    const tradeCount = closedPositions.length;
    const winRatePct = tradeCount > 0 ? r2((wins.length / tradeCount) * 100) : null;
    const profitFactor = grossLoss > 0 ? r2(grossProfit / grossLoss) : null;
    const avgWinPct = wins.length ? r2(wins.reduce((s, p) => s + p.pnlPct, 0) / wins.length) : null;
    const avgLossPct = losses.length ? r2(losses.reduce((s, p) => s + p.pnlPct, 0) / losses.length) : null;
    const bestTrade = closedPositions.reduce((b, p) => (!b || p.pnlPct > b.pnlPct ? p : b), null);
    const worstTrade = closedPositions.reduce((w, p) => (!w || p.pnlPct < w.pnlPct ? p : w), null);
    const benchmarkDiffPct = (benchmarkOut.totalReturnPct != null) ? r2(totalReturnPct - benchmarkOut.totalReturnPct) : null;

    const openPositions = positions.map(p => {
      const lastClose = p.lastPrice;
      return {
        code: p.code, name: p.name,
        qty: p.qty, initQty: p.initQty,
        entryDate: p.entryDate, entryPrice: r2(p.entryPrice),
        costBasis: r2(p.costBasis),
        lastDate: endDate, lastClose: r2(lastClose),
        value: r2(p.qty * lastClose),
        unrealizedPnl: r2((lastClose - p.entryPrice) * p.qty),
        unrealizedPnlPct: r2(p.entryPrice > 0 ? (lastClose / p.entryPrice - 1) * 100 : 0),
        holdingDays: endT - p.entryT,
        stopPrice: r2(p.stopPrice), stopPct: r2(p.stopPct),
        sma60: (p.stock && p.stock.ind && p.stock.ind.sma60 && p.stock.ind.sma60[p.lastBarIdx] != null) ? r2(p.stock.ind.sma60[p.lastBarIdx]) : null,
        belowSma60Days: p.belowSma60Days || 0,
        pendingExit: p.pendingExit || null,
        signals: p.signals || [],
      };
    });
    const state = {
      asOf: endDate,
      initialCapital,
      cash: r2(cash),
      invested: r2(curve[endT].invested),
      equity: finalEquity,
      reserveCash: r2(reserveCash),
      investCap: r2(investCap),
      slotBudget: r2(slotBudget),
      maxPositions: R.maxPositions,
      freeSlots: Math.max(0, R.maxPositions - openPositions.filter(p => !p.pendingExit).length),
      positions: openPositions,
    };

    return {
      ok: true,
      key: 'trendSwing',
      initialCapital,
      startDate: calendar[0],
      endDate,
      tradingDays: calendar.length,
      periodOffset: cal.offset,
      warmupBars: cal.warmupBars,
      finalEquity: r2(finalEquity),
      totalReturn: r2(totalReturn),
      totalReturnPct: r2(totalReturnPct),
      mddPct: r2(mddPct),
      trades: tradeCount,
      wins: wins.length,
      losses: losses.length,
      flat: flat.length,
      winRatePct,
      profitFactor,
      profitFactorInfinite: grossLoss === 0 && grossProfit > 0,
      avgWinPct,
      avgLossPct,
      bestTradePct: bestTrade ? r2(bestTrade.pnlPct) : null,
      worstTradePct: worstTrade ? r2(worstTrade.pnlPct) : null,
      totalFees: r2(totalFees),
      totalTax: r2(totalTax),
      exitEvents: exitLog.length,
      equityCurve: curve,
      benchmark: benchmarkOut,
      benchmarkDiffPct,
      tradeLog: exitLog.slice(-30).reverse(),
      closedTrades: closedPositions.slice().reverse(),
      openPositions,
      state,
      disclaimer: DISCLAIMER,
    };
  }

  /**
   * v2 ① 다음 거래일 장전 가상 주문 계획.
   *  - 마지막 봉 종가 기준 진입 조건 충족 종목은 다음 거래일 시가 매수 후보(최대 남은 슬롯).
   *  - 추세 이탈(SMA60 2일 연속 하회)이 확정된 보유 종목은 다음 거래일 시가 전량 청산 예정.
   */
  function buildNextDayTrendSwingPlan(seriesByCode, backtest, opts) {
    opts = opts || {};
    const R = V2_RULES.trendSwing;
    const benchmarkCode = String(opts.benchmarkCode || '069500');
    const map = normalizeSeries(seriesByCode);
    const bt = backtest && backtest.ok ? backtest : null;
    const state = (bt && bt.state) || {};
    const openPositions = (bt && bt.openPositions) || [];
    const held = new Set(openPositions.map(p => p.code));
    const reserveCash = state.reserveCash != null ? state.reserveCash : R.reserveCash;
    const investCap = state.investCap != null ? state.investCap : 900000;
    const slotBudget = state.slotBudget != null ? state.slotBudget : R.slotBudget;
    const cashNow = state.cash != null ? state.cash : INITIAL_CAPITAL;

    const staying = openPositions.filter(p => !p.pendingExit);
    const investedCost = staying.reduce((s, p) => s + (p.entryPrice * p.qty * (1 + R.buyPct / 100)), 0);
    const availableCash = Math.max(0, cashNow - reserveCash);
    const budgetLeft = Math.max(0, Math.min(investCap - investedCost, availableCash));
    const perSlotBudget = Math.min(slotBudget, budgetLeft);
    const freeSlots = Math.max(0, R.maxPositions - staying.length);

    const excluded = [];
    const screened = [];
    const passing = [];
    let asOf = state.asOf || (bt && bt.endDate) || null;

    for (const [code, st] of map) {
      if (code === benchmarkCode) continue;
      const ind = computeIndicators(st.bars);
      const stock = { code, name: st.name, bars: st.bars, ind };
      const bi = st.bars.length - 1;
      const ev = evaluateTrendSwingEntry(stock, bi);
      const price = ev.price != null ? r2(ev.price) : null;
      if (!asOf) asOf = st.bars[bi].date;

      if (ev.excluded) {
        excluded.push({ code, name: st.name, price, reasonCode: 'highPrice', reason: ev.reason });
        continue;
      }
      if (held.has(code)) {
        screened.push({
          code, name: st.name, price, status: 'held',
          trend: ev.trend || null, trendOk: !!ev.trendOk,
          reasons: ev.reasons || [], timingCount: (ev.signals || []).length,
          note: '보유 중',
        });
        continue;
      }
      if (!ev.pass) {
        screened.push({
          code, name: st.name, price, status: 'noSignal',
          trend: ev.trend || null, trendOk: !!ev.trendOk,
          timingCount: (ev.signals || []).length,
          timing: (ev.signals || []).slice(),
          reasons: ev.reasons || [],
          atr14: ev.atr14 != null ? r2(ev.atr14) : null,
          note: (ev.trendOk && !(ev.signals || []).length)
            ? '추세 충족 · 돌파·신호 없음'
            : ((ev.signals || []).length ? '돌파·신호 충족 · 추세 미충족(' + (ev.trend || '—') + ')' : '추세·신호 모두 미충족'),
        });
        continue;
      }
      const sp = trendStopPct(ev.price, ev.atr14);
      passing.push({
        stock, code, name: st.name,
        price: ev.price,
        score: ev.score,
        reasons: ev.reasons,
        trend: ev.trend,
        atr14: ev.atr14 != null ? r2(ev.atr14) : null,
        sma60: ev.sma60 != null ? r2(ev.sma60) : null,
        sma120: ev.sma120 != null ? r2(ev.sma120) : null,
        priorHigh: ev.priorHigh != null ? r2(ev.priorHigh) : null,
        stopPct: r2(sp),
        stopPrice: r2(ev.price * (1 - sp / 100)),
        lastDate: st.bars[bi].date,
      });
    }

    passing.sort(compareTrendCandidates);

    const orders = [];
    const standby = [];
    for (const c of passing) {
      const qty = perSlotBudget > 0 ? Math.floor(perSlotBudget / (c.price * (1 + R.buyPct / 100))) : 0;
      const amount = qty > 0 ? r2(c.price * qty * (1 + R.buyPct / 100)) : 0;
      const item = {
        code: c.code, name: c.name, price: r2(c.price),
        qty, amount,
        budgetPerSlot: r2(perSlotBudget),
        stopPct: c.stopPct, stopPrice: c.stopPrice,
        sma60: c.sma60, sma120: c.sma120, priorHigh: c.priorHigh,
        reasons: c.reasons, trend: c.trend,
        score: c.score, atr14: c.atr14,
        lastDate: c.lastDate,
      };
      if (orders.length < freeSlots && qty >= 1) {
        item.orderable = true;
        orders.push(item);
      } else {
        item.orderable = false;
        item.blockReason = qty < 1 ? (perSlotBudget <= 0 ? '투입 가능 예산 없음(유보 현금 10%·투입 상한 90%)' : '1주 가격이 슬롯 예산을 초과') : '보유 슬롯 한도(최대 3종목)';
        standby.push(item);
      }
    }

    let noOrderReason = null;
    if (!orders.length) {
      if (freeSlots <= 0) noOrderReason = '보유 슬롯 3/3 — 새 매수 없음 (기존 포지션 추세 관리)';
      else if (perSlotBudget < 1) noOrderReason = '투입 가능 예산 없음 (예비 현금 10% 유보 · 투입 상한 90%)';
      else if (passing.length) noOrderReason = '후보가 슬롯 예산(약 ' + Math.round(perSlotBudget).toLocaleString('ko-KR') + '원)보다 비싸 1주도 매수 불가';
      else noOrderReason = '오늘 종가 기준 진입 조건(종가 > SMA120 · SMA60 > SMA120 + 20일 고가 돌파·Squeeze 전환·UT Bot BUY)을 모두 충족한 종목 없음';
    }

    const exitOrders = openPositions.map(p => {
      const actions = [];
      if (p.pendingExit) actions.push({ type: 'sellOpen', label: '다음 시가 전량 청산 예정 — 종가 < SMA60 2거래일 연속(추세이탈)', reason: p.pendingExit.reason });
      else if (p.belowSma60Days === 1) actions.push({ type: 'warn', label: '종가 < SMA60 1일째 — 내일도 하회하면 모레 시가 청산' });
      return {
        code: p.code, name: p.name, qty: p.qty,
        entryDate: p.entryDate, entryPrice: p.entryPrice,
        lastClose: p.lastClose,
        unrealizedPnlPct: p.unrealizedPnlPct,
        stopPrice: p.stopPrice, stopPct: p.stopPct,
        sma60: p.sma60 != null ? p.sma60 : null,
        belowSma60Days: p.belowSma60Days || 0,
        holdingDays: p.holdingDays,
        pendingExit: p.pendingExit || null,
        actions,
      };
    });

    const lastStockBi = (code) => {
      const st = map.get(code); if (!st) return null;
      const bi = st.bars.length - 1;
      const a = computeIndicators(st.bars);
      return a.sma60 ? (a.sma60[bi] != null ? r2(a.sma60[bi]) : null) : null;
    };
    for (const e of exitOrders) {
      if (e.sma60 == null) e.sma60 = lastStockBi(e.code);
    }

    const initialCapital = state.initialCapital != null ? state.initialCapital : INITIAL_CAPITAL;

    return {
      asOf,
      nextSessionNote: '다음 거래일 장전 가상 주문 계획 — 기준일 ' + (asOf || '—') + ' 종가, 체결은 다음 거래일 시가 가정(가상)',
      budget: {
        total: initialCapital,
        investCap: r2(initialCapital * R.investPct / 100),
        reserveCash: r2(initialCapital * R.reservePct / 100),
        perSlotBudget: r2(perSlotBudget),
        availableCash: r2(availableCash),
        budgetLeft: r2(budgetLeft),
        investPct: R.investPct, reservePct: R.reservePct,
      },
      portfolio: {
        asOf,
        cash: r2(cashNow),
        equity: bt ? bt.finalEquity : null,
        invested: state.invested != null ? state.invested : null,
        reserveCash: r2(reserveCash),
        freeSlots,
        maxPositions: R.maxPositions,
        positions: exitOrders,
      },
      orders,
      standby,
      exitOrders,
      excluded,
      screened,
      passingCount: passing.length,
      noOrderReason,
      disclaimer: DISCLAIMER,
    };
  }

  /**
   * v2 ② 지수(KODEX 200, 069500) + 현금 스위칭 백테스트.
   *  · 종가 > SMA60 → ON(다음 거래일 시가 가용 현금의 90% 매수 · 100,000원 예비 현금 유보 · 정수 주수)
   *  · 종가 < SMA60 2거래일 연속 → OFF(다음 거래일 시가 전량 매도 → 현금 대기, 가짜 이자 없음)
   *  · 비용: 국내 주식형 ETF — 매수 0.015% · 매도 0.015% · 증권거래세 0%
   *  · 미래 참조 금지: i일 종가 신호 → i+1일 시가 체결.
   */
  function backtestIndexSwitch(seriesByCode, opts) {
    opts = opts || {};
    const IND = getIndicators();
    if (!IND) return { ok: false, error: '지표 모듈(indicators.js)을 불러오지 못했습니다.' };
    const R = V2_RULES.indexSwitch;
    const initialCapital = num(opts.capital) > 0 ? num(opts.capital) : INITIAL_CAPITAL;
    const reserveCash = initialCapital * (R.reservePct / 100);
    const backtestDays = Math.max(5, Math.round(num(opts.backtestDays) || RULES.backtestDays));
    const etfCode = String(opts.etfCode || R.code);

    const map = normalizeSeries(seriesByCode);
    const etf = map.get(etfCode);
    if (!etf || !etf.bars.length) return { ok: false, error: 'KODEX 200(' + etfCode + ') 일봉이 없습니다.' };

    const closes = etf.bars.map(b => b.close);
    const sma60 = IND.sma(closes, R.smaPeriod);
    const etfIdxByDate = new Map();
    etf.bars.forEach((b, i) => etfIdxByDate.set(b.date, i));

    // 거래 달력: v1과 같은 방식(제공된 종목 날짜 합집합에서 periodOffset 건너뛴 뒤의 N일)
    const dateSet = new Set();
    for (const s of map.values()) for (const b of s.bars) dateSet.add(b.date);
    const allDates = [...dateSet].sort();
    const cal = sliceCalendar(allDates, backtestDays, opts.periodOffset);
    const calendar = cal.calendar;
    if (calendar.length < 2) return { ok: false, error: '공통 거래일이 부족합니다.' };

    // 벤치마크: KODEX 200 단순 보유(첫날 종가 매수 → 마지막날 종가 평가, 수수료 미반영)
    const aligned = [];
    let prevClose = null;
    for (const d of calendar) {
      const bi = etfIdxByDate.get(d);
      if (bi !== undefined) prevClose = etf.bars[bi].close;
      aligned.push(prevClose);
    }
    const benchStartClose = aligned[0] || null;
    const benchEquity = [];
    const bcurve = [];
    let bpeak = initialCapital, bmdd = 0;
    for (let t = 0; t < calendar.length; t++) {
      const c = aligned[t];
      if (benchStartClose > 0 && c > 0) {
        const eq = r2(initialCapital * (c / benchStartClose));
        if (eq > bpeak) bpeak = eq;
        const dd = (eq / bpeak - 1) * 100;
        if (dd < bmdd) bmdd = dd;
        benchEquity.push(eq);
        bcurve.push(eq);
      } else { benchEquity.push(null); bcurve.push(null); }
    }
    const lastBenchEquity = bcurve[bcurve.length - 1];
    const benchmarkOut = {
      code: etf.code, name: etf.name, source: 'kodex200',
      label: etf.name + ' 단순 보유(같은 기간, 수수료 미반영)',
      finalEquity: r2(lastBenchEquity != null ? lastBenchEquity : initialCapital),
      totalReturnPct: lastBenchEquity != null ? r2((lastBenchEquity / initialCapital - 1) * 100) : null,
      mddPct: r2(bmdd),
      curve: bcurve,
    };

    let cash = initialCapital;
    let qty = 0;
    let entry = null;
    let belowDays = 0;
    let pending = null;            // 'buy' | 'sell' — 전일 종가 신호 → 오늘 시가 체결
    let lastClose = aligned[0] != null ? aligned[0] : closes[0];
    const closedPositions = [];
    const exitLog = [];
    const curve = [];
    let totalFees = 0, totalTax = 0;
    let peakEquity = initialCapital;

    for (let t = 0; t < calendar.length; t++) {
      const date = calendar[t];
      const bi = etfIdxByDate.get(date);
      const bar = bi !== undefined ? etf.bars[bi] : null;

      /* 1) 시가 — 전일 종가 신호 체결 */
      if (bar) {
        if (pending === 'sell' && qty > 0) {
          const px = bar.open;
          const gross = px * qty;
          const fee = gross * (R.sellPct / 100);
          const tax = gross * (R.taxPct / 100);   // ETF 증권거래세 0%
          const proceeds = gross - fee - tax;
          cash += proceeds; totalFees += fee; totalTax += tax;
          const pnl = proceeds - entry.costBasis;
          const pnlPct = entry.costBasis > 0 ? (pnl / entry.costBasis) * 100 : 0;
          const leg = {
            date, code: etf.code, name: etf.name,
            entryDate: entry.date, entryPrice: r2(entry.price),
            exitPrice: r2(px), qty,
            pnl: r2(pnl), pnlPct: r2(pnlPct),
            reason: 'SMA60이탈', phase: 'open',
            holdingDays: t - entry.t, partial: false, remainingQty: 0,
          };
          exitLog.push(leg);
          closedPositions.push({
            code: etf.code, name: etf.name,
            entryDate: entry.date, exitDate: date,
            entryPrice: r2(entry.price), exitPrice: r2(px),
            qty, pnl: r2(pnl), pnlPct: r2(pnlPct),
            costBasis: r2(entry.costBasis), proceeds: r2(proceeds),
            fees: r2(entry.fee + fee), tax: r2(tax),
            finalReason: 'SMA60이탈', legs: [leg],
            holdingDays: t - entry.t, signals: ['종가 < SMA60 2거래일 연속'],
          });
          qty = 0; entry = null; pending = null;
        } else if (pending === 'buy' && qty === 0) {
          const px = bar.open;
          const budget = Math.min(cash - reserveCash, cash * (R.investPct / 100));
          const buyQty = budget > 0 ? Math.floor(budget / (px * (1 + R.buyPct / 100))) : 0;
          if (buyQty >= 1) {
            const gross = px * buyQty;
            const fee = gross * (R.buyPct / 100);
            const total = gross + fee;
            if (total <= cash - reserveCash + 1e-6) {
              cash -= total; totalFees += fee; qty = buyQty;
              entry = { date, price: px, t, costBasis: total, fee };
            }
          }
          pending = null;
        } else if (pending === 'sell' && qty === 0) {
          pending = null;
        } else if (pending === 'buy' && qty > 0) {
          pending = null;
        }
      }

      /* 2) 종가 — 보유 중이면 종가 < SMA60 연속 일수, 미보유면 종가 > SMA60(ON) 매수 신호 */
      if (bar) {
        const c = bar.close;
        lastClose = c;
        const ma = sma60[bi];
        if (ma != null) {
          if (c > ma) {
            belowDays = 0;
            if (qty === 0) pending = 'buy';
          } else if (c < ma) {
            belowDays += 1;
            if (qty > 0 && belowDays >= R.exitBelowDays) pending = 'sell';
          } else {
            belowDays = 0;
          }
        }
      }

      /* 3) 종가 평가 */
      const investedValue = qty * lastClose;
      const equity = cash + investedValue;
      if (equity > peakEquity) peakEquity = equity;
      const drawdownPct = peakEquity > 0 ? (equity / peakEquity - 1) * 100 : 0;
      curve.push({
        date,
        equity: r2(equity),
        cash: r2(cash),
        invested: r2(investedValue),
        positions: qty > 0 ? 1 : 0,
        drawdownPct: r2(drawdownPct),
        benchmark: benchEquity[t] != null ? benchEquity[t] : null,
        belowSma60Days: belowDays,
      });
    }

    const endT = calendar.length - 1;
    const endDate = calendar[endT];
    const finalEquity = curve[endT].equity;
    const totalReturn = finalEquity - initialCapital;
    const totalReturnPct = initialCapital > 0 ? (finalEquity / initialCapital - 1) * 100 : 0;
    const mddPct = curve.reduce((m, p) => Math.min(m, p.drawdownPct), 0);

    const wins = closedPositions.filter(p => p.pnl > 0);
    const losses = closedPositions.filter(p => p.pnl < 0);
    const flat = closedPositions.filter(p => p.pnl === 0);
    const grossProfit = wins.reduce((s, p) => s + p.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, p) => s + p.pnl, 0));
    const tradeCount = closedPositions.length;
    const winRatePct = tradeCount > 0 ? r2((wins.length / tradeCount) * 100) : null;
    const profitFactor = grossLoss > 0 ? r2(grossProfit / grossLoss) : null;
    const avgWinPct = wins.length ? r2(wins.reduce((s, p) => s + p.pnlPct, 0) / wins.length) : null;
    const avgLossPct = losses.length ? r2(losses.reduce((s, p) => s + p.pnlPct, 0) / losses.length) : null;
    const bestTrade = closedPositions.reduce((b, p) => (!b || p.pnlPct > b.pnlPct ? p : b), null);
    const worstTrade = closedPositions.reduce((w, p) => (!w || p.pnlPct < w.pnlPct ? p : w), null);
    const benchmarkDiffPct = (benchmarkOut.totalReturnPct != null) ? r2(totalReturnPct - benchmarkOut.totalReturnPct) : null;

    const lastBi = etf.bars.length - 1;
    const lastMa = sma60[lastBi] != null ? r2(sma60[lastBi]) : null;
    const signalOn = lastMa != null && lastClose > lastMa;
    const pendingSell = qty > 0 && belowDays >= R.exitBelowDays;
    let nextAction;
    if (pendingSell) nextAction = 'sell';
    else if (qty > 0) nextAction = 'hold';
    else if (signalOn) nextAction = 'buy';
    else nextAction = 'cash';

    const openPositions = qty > 0 && entry ? [{
      code: etf.code, name: etf.name,
      qty, entryDate: entry.date, entryPrice: r2(entry.price),
      costBasis: r2(entry.costBasis),
      lastDate: endDate, lastClose: r2(lastClose),
      value: r2(qty * lastClose),
      unrealizedPnl: r2((lastClose - entry.price) * qty),
      unrealizedPnlPct: r2(entry.price > 0 ? (lastClose / entry.price - 1) * 100 : 0),
      holdingDays: endT - entry.t,
      stopPrice: null, sma60: lastMa,
      belowSma60Days: belowDays,
      pendingExit: pendingSell ? { reason: 'SMA60이탈', signalDate: endDate } : null,
      signals: ['종가 > SMA60 (지수 스위칭 ON)'],
    }] : [];

    const state = {
      asOf: endDate,
      initialCapital,
      cash: r2(cash),
      invested: r2(curve[endT].invested),
      equity: finalEquity,
      reserveCash: r2(reserveCash),
      qty, belowSma60Days: belowDays,
      lastClose: r2(lastClose), sma60: lastMa,
      signalOn, nextAction,
      positions: openPositions,
    };

    return {
      ok: true,
      key: 'indexSwitch',
      initialCapital,
      startDate: calendar[0],
      endDate,
      tradingDays: calendar.length,
      periodOffset: cal.offset,
      warmupBars: cal.warmupBars,
      finalEquity: r2(finalEquity),
      totalReturn: r2(totalReturn),
      totalReturnPct: r2(totalReturnPct),
      mddPct: r2(mddPct),
      trades: tradeCount,
      wins: wins.length,
      losses: losses.length,
      flat: flat.length,
      winRatePct,
      profitFactor,
      profitFactorInfinite: grossLoss === 0 && grossProfit > 0,
      avgWinPct,
      avgLossPct,
      bestTradePct: bestTrade ? r2(bestTrade.pnlPct) : null,
      worstTradePct: worstTrade ? r2(worstTrade.pnlPct) : null,
      totalFees: r2(totalFees),
      totalTax: r2(totalTax),
      exitEvents: exitLog.length,
      equityCurve: curve,
      benchmark: benchmarkOut,
      benchmarkDiffPct,
      tradeLog: exitLog.slice(-30).reverse(),
      closedTrades: closedPositions.slice().reverse(),
      openPositions,
      state,
      disclaimer: DISCLAIMER,
    };
  }

  /**
   * v2 ② 다음 거래일 장전 가상 주문 계획 — 마지막 봉 종가 기준 SMA60 스위칭 상태.
   */
  function buildNextDayIndexSwitchPlan(seriesByCode, backtest, opts) {
    opts = opts || {};
    const R = V2_RULES.indexSwitch;
    const etfCode = String(opts.etfCode || R.code);
    const map = normalizeSeries(seriesByCode);
    const etf = map.get(etfCode);
    const bt = backtest && backtest.ok ? backtest : null;
    const state = (bt && bt.state) || {};
    const IND = getIndicators();
    if (!etf || !etf.bars.length || !IND) {
      return {
        asOf: state.asOf || null, signal: null, action: 'none', actionLabel: '데이터 없음',
        orders: [], exitOrders: [], portfolio: { positions: [] }, noOrderReason: 'KODEX 200 일봉 데이터가 없습니다.',
        disclaimer: DISCLAIMER,
      };
    }
    const closes = etf.bars.map(b => b.close);
    const smaArr = IND.sma(closes, R.smaPeriod);
    const asOf = state.asOf || etf.bars[etf.bars.length - 1].date;
    let bi = etf.bars.findIndex(b => b.date === asOf);
    if (bi < 0) bi = etf.bars.length - 1;
    const bar = etf.bars[bi];
    const close = bar.close;
    const ma = smaArr[bi] != null ? r2(smaArr[bi]) : null;
    const signalOn = ma != null && close > ma;
    const qty = state.qty || 0;
    const cashNow = state.cash != null ? state.cash : (bt ? bt.finalEquity : INITIAL_CAPITAL);
    const reserveCash = state.reserveCash != null ? state.reserveCash : R.reserveCash;
    const belowDays = state.belowSma60Days || 0;
    const pendingSell = qty > 0 && belowDays >= R.exitBelowDays;
    const op = (bt && bt.openPositions && bt.openPositions[0]) || null;
    const abovePct = ma ? r2((close / ma - 1) * 100) : null;

    let action, actionLabel, orders = [], exitOrders = [], noOrderReason = null;
    if (pendingSell) {
      action = 'sell'; actionLabel = '다음 거래일 시가 전량 매도 → 현금 대기 (신호 OFF)';
      exitOrders = [{
        code: etf.code, name: etf.name, qty,
        entryDate: op ? op.entryDate : null, entryPrice: op ? op.entryPrice : null,
        lastClose: r2(close), unrealizedPnlPct: op ? op.unrealizedPnlPct : null,
        stopPrice: null, sma60: ma, belowSma60Days: belowDays,
        holdingDays: op ? op.holdingDays : null,
        pendingExit: { reason: 'SMA60이탈', signalDate: asOf },
        actions: [{ type: 'sellOpen', label: '다음 시가 전량 매도 예정 — 종가 < SMA60 2거래일 연속(지수 스위칭 OFF)', reason: 'SMA60이탈' }],
      }];
    } else if (qty > 0) {
      action = 'hold';
      actionLabel = signalOn
        ? '보유 유지 (신호 ON — 종가 > SMA60)'
        : '보유 유지 (종가 < SMA60 ' + belowDays + '일째 — 2일 연속 하회 시 다음 거래일 시가 매도)';
      exitOrders = [{
        code: etf.code, name: etf.name, qty,
        entryDate: op ? op.entryDate : null, entryPrice: op ? op.entryPrice : null,
        lastClose: r2(close), unrealizedPnlPct: op ? op.unrealizedPnlPct : null,
        stopPrice: null, sma60: ma, belowSma60Days: belowDays,
        holdingDays: op ? op.holdingDays : null,
        pendingExit: null,
        actions: belowDays === 1 ? [{ type: 'warn', label: '종가 < SMA60 1일째 — 내일도 하회하면 모레 시가 전량 매도' }] : [],
      }];
    } else if (signalOn) {
      action = 'buy'; actionLabel = '다음 거래일 시가 가용 현금의 90% 매수 (신호 ON)';
      const budget = Math.max(0, Math.min(cashNow - reserveCash, cashNow * (R.investPct / 100)));
      const qtyEst = budget > 0 ? Math.floor(budget / (close * (1 + R.buyPct / 100))) : 0;
      if (qtyEst >= 1) {
        orders = [{
          code: etf.code, name: etf.name, side: 'BUY', price: r2(close),
          qty: qtyEst, amount: r2(close * qtyEst * (1 + R.buyPct / 100)),
          budget: r2(budget), orderable: true,
          reasons: ['종가 > SMA60 (지수 스위칭 ON)'],
          trend: '종가 > SMA60',
          sma60: ma, stopPrice: null, stopPct: null,
          lastDate: asOf,
        }];
      } else {
        noOrderReason = '가용 현금이 1주 가격보다 적어 매수 불가';
      }
    } else {
      action = 'cash'; actionLabel = '현금 대기 (신호 OFF — 종가 ≤ SMA60, 가짜 이자 없음)';
      noOrderReason = belowDays > 0
        ? '지수 스위칭 OFF — 종가 < SMA60 ' + belowDays + '일째 · 현금 대기 (다음 ON 신호까지 매수 없음)'
        : '지수 스위칭 OFF — 종가 ≤ SMA60 · 현금 대기 (다음 ON 신호까지 매수 없음)';
    }

    return {
      asOf,
      nextSessionNote: '다음 거래일 장전 가상 주문 계획 — 기준일 ' + asOf + ' 종가, 체결은 다음 거래일 시가 가정(가상)',
      signal: signalOn ? 'ON' : 'OFF',
      action, actionLabel,
      close: r2(close), sma60: ma, abovePct,
      belowSma60Days: belowDays,
      orders, exitOrders, noOrderReason,
      budget: {
        total: state.initialCapital != null ? state.initialCapital : INITIAL_CAPITAL,
        investPct: R.investPct, reservePct: R.reservePct,
        reserveCash: r2(reserveCash),
        availableCash: r2(Math.max(0, cashNow - reserveCash)),
      },
      portfolio: {
        asOf,
        cash: r2(cashNow),
        equity: bt ? bt.finalEquity : null,
        invested: state.invested != null ? state.invested : null,
        reserveCash: r2(reserveCash),
        qty, maxPositions: 1, freeSlots: qty > 0 ? 0 : 1,
        positions: exitOrders,
      },
      disclaimer: DISCLAIMER,
    };
  }

  /* ═════════════════════════ v3 전략 — 듀얼 모멘텀 · 핵심+위성 70:30 · 볼린저/RSI/ADX 역추세 · 터틀/ADX 추세추종 ═════════════════════════ */

  /** 직전 lookback 거래일의 최저가(오늘 봉 제외) — 10일 저가 이탈 판정용 */
  function priorLow(bars, idx, lookback) {
    if (!Array.isArray(bars) || idx < lookback || lookback < 1) return null;
    let lo = Infinity;
    for (let k = idx - lookback; k < idx; k++) {
      const l = num(bars[k] && bars[k].low);
      if (l != null && l < lo) lo = l;
    }
    return isFinite(lo) ? lo : null;
  }

  /** 청산 완료 포지션 목록에서 거래 통계를 계산한다(신규 전략 공통). */
  function closedStats(closedPositions) {
    const wins = closedPositions.filter(p => p.pnl > 0);
    const losses = closedPositions.filter(p => p.pnl < 0);
    const flat = closedPositions.filter(p => p.pnl === 0);
    const grossProfit = wins.reduce((s, p) => s + p.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, p) => s + p.pnl, 0));
    const tradeCount = closedPositions.length;
    return {
      wins, losses, flat, tradeCount, grossProfit, grossLoss,
      winRatePct: tradeCount > 0 ? r2((wins.length / tradeCount) * 100) : null,
      profitFactor: grossLoss > 0 ? r2(grossProfit / grossLoss) : null,
      avgWinPct: wins.length ? r2(wins.reduce((s, p) => s + p.pnlPct, 0) / wins.length) : null,
      avgLossPct: losses.length ? r2(losses.reduce((s, p) => s + p.pnlPct, 0) / losses.length) : null,
      bestTrade: closedPositions.reduce((b, p) => (!b || p.pnlPct > b.pnlPct ? p : b), null),
      worstTrade: closedPositions.reduce((w, p) => (!w || p.pnlPct < w.pnlPct ? p : w), null),
    };
  }

  /** 전체 일봉에서 공통 거래 달력(다른 전략과 같은 합집합 슬라이싱)을 만든다. */
  function sharedCalendar(map, backtestDays, periodOffset) {
    const dateSet = new Set();
    for (const s of map.values()) for (const b of s.bars) dateSet.add(b.date);
    const allDates = [...dateSet].sort();
    return sliceCalendar(allDates, backtestDays, periodOffset);
  }

  /** 자산 ETF의 일봉·날짜 인덱스를 만든다(없으면 null). */
  function assetFromMap(map, code, fallbackName) {
    const s = map.get(String(code));
    if (!s || !s.bars.length) return null;
    const idxByDate = new Map();
    s.bars.forEach((b, i) => idxByDate.set(b.date, i));
    return { code: s.code, name: s.name || fallbackName || s.code, bars: s.bars, idxByDate };
  }

  /**
   * v3 A. 글로벌 듀얼 모멘텀 (월 1회 리밸런싱) — backtestDualMomentum(seriesByCode, opts)
   *  · 자산 풀: KODEX 200(069500) + 미국 주식 ETF(133690) + 금 ETF(132030) vs 안전자산 KODEX 단기채권(153130, 없으면 현금)
   *  · 매월 마지막 거래일 종가에 최근 126거래일 수익률 계산 → 최고 자산 > 0%면 그 자산에 총자산 95% 투자, ≤ 0%면 단기채(또는 현금)로 대피
   *  · 현재 보유 자산과 목표가 같으면 매매 생략(비용 절감). i일 종가 신호 → i+1일 시가 체결 (미래 참조 금지)
   *  · 비용: 국내 상장 ETF 매수 0.015% · 매도 0.015% · 증권거래세 0%
   */
  function backtestDualMomentum(seriesByCode, opts) {
    opts = opts || {};
    const R = V3_RULES.dualMomentum;
    const initialCapital = num(opts.capital) > 0 ? num(opts.capital) : INITIAL_CAPITAL;
    const backtestDays = Math.max(5, Math.round(num(opts.backtestDays) || RULES.backtestDays));
    const benchmarkCode = String(opts.benchmarkCode || '069500');
    const codeOf = spec => String((opts.codes && opts.codes[spec.key]) || spec.code);
    const map = normalizeSeries(seriesByCode);
    const benchmarkSource = map.get(benchmarkCode) || map.get('069500');

    const riskAssets = [];
    for (const spec of (R.riskAssets || [])) {
      const a = assetFromMap(map, codeOf(spec), spec.name);
      if (a) { a.key = spec.key; a.label = spec.label || a.name; riskAssets.push(a); }
    }
    const safeRaw = assetFromMap(map, codeOf(R.safeAsset), R.safeAsset.name);
    const safeAsset = safeRaw ? Object.assign(safeRaw, { key: R.safeAsset.key, label: R.safeAsset.label || safeRaw.name }) : null;
    if (!riskAssets.length && !safeAsset) return { ok: false, error: '듀얼 모멘텀 자산 ETF 일봉이 없습니다.' };

    const cal = sharedCalendar(map, backtestDays, opts.periodOffset);
    const calendar = cal.calendar;
    if (calendar.length < 2) return { ok: false, error: '공통 거래일이 부족합니다.' };

    // 벤치마크 — KODEX 200 단순 보유(기존 전략과 같은 계산)
    let benchIdxByDate = null;
    if (benchmarkSource) {
      benchIdxByDate = new Map();
      benchmarkSource.bars.forEach((b, i) => benchIdxByDate.set(b.date, i));
    }
    const benchStocks = riskAssets.concat(safeAsset ? [safeAsset] : []).map(a => ({
      code: a.code, name: a.name, bars: a.bars, idxByDate: a.idxByDate,
    }));
    const bench = buildSimpleBenchmark(calendar, benchmarkSource, benchIdxByDate, benchStocks, initialCapital);
    const benchmarkOut = bench.benchmarkOut;
    const benchEquity = bench.benchEquity;

    let cash = initialCapital;
    let holding = null;          // { asset, qty, entryDate, entryPrice, entryT, costBasis, fee, signals, lastClose }
    let pending = null;          // { targetAsset|null, signalDate, momentum, bestCode, bestMomentumPct, signals }
    let lastSignal = null;
    const closedPositions = [];
    const exitLog = [];
    const curve = [];
    let totalFees = 0, totalTax = 0;
    let peakEquity = initialCapital;

    function momentumAt(asset, date) {
      const bi = asset.idxByDate.get(date);
      if (bi === undefined || bi < R.lookbackDays) return null;
      const c0 = asset.bars[bi - R.lookbackDays].close;
      const c1 = asset.bars[bi].close;
      if (!(c0 > 0) || !(c1 > 0)) return null;
      return c1 / c0 - 1;
    }

    function closeHolding(price, date, t, reason) {
      if (!holding) return;
      const gross = price * holding.qty;
      const fee = gross * (R.sellPct / 100);
      const tax = gross * (R.taxPct / 100);
      const proceeds = gross - fee - tax;
      cash += proceeds; totalFees += fee; totalTax += tax;
      const costBasis = holding.costBasis;
      const pnl = proceeds - costBasis;
      const pnlPct = costBasis > 0 ? (pnl / costBasis) * 100 : 0;
      const hd = t - holding.entryT;
      const leg = {
        date, code: holding.asset.code, name: holding.asset.name,
        entryDate: holding.entryDate, entryPrice: r2(holding.entryPrice),
        exitPrice: r2(price), qty: holding.qty,
        pnl: r2(pnl), pnlPct: r2(pnlPct), reason, phase: 'open',
        holdingDays: hd, partial: false, remainingQty: 0,
      };
      exitLog.push(leg);
      closedPositions.push({
        code: holding.asset.code, name: holding.asset.name,
        entryDate: holding.entryDate, exitDate: date,
        entryPrice: r2(holding.entryPrice), exitPrice: r2(price), qty: holding.qty,
        pnl: r2(pnl), pnlPct: r2(pnlPct),
        costBasis: r2(costBasis), proceeds: r2(proceeds),
        fees: r2(holding.fee + fee), tax: r2(tax),
        finalReason: reason, legs: [leg], holdingDays: hd, signals: holding.signals || [],
      });
      holding = null;
    }

    for (let t = 0; t < calendar.length; t++) {
      const date = calendar[t];
      const month = String(date).slice(0, 7);

      /* 1) 시가 — 지난 달말 종가 신호를 오늘 시가에 체결 (목표가 현재 보유와 같으면 매매 생략) */
      if (pending) {
        const target = pending.targetAsset || null;
        const curCode = holding ? holding.asset.code : null;
        const targetCode = target ? target.code : null;
        if (curCode === targetCode) {
          pending = null;
        } else {
          let canExecute = true;
          let holdOpenPx = null, targetOpenPx = null;
          if (holding) {
            const hbi = holding.asset.idxByDate.get(date);
            if (hbi === undefined) canExecute = false; else holdOpenPx = holding.asset.bars[hbi].open;
          }
          if (canExecute && target) {
            const tbi = target.idxByDate.get(date);
            if (tbi === undefined) canExecute = false; else targetOpenPx = target.bars[tbi].open;
          }
          if (canExecute) {
            if (holding) {
              const reasonOut = target
                ? (target.key === R.safeAsset.key ? '모멘텀≤0→안전자산' : '자산교체')
                : '모멘텀≤0→현금';
              closeHolding(holdOpenPx, date, t, reasonOut);
            }
            if (target && targetOpenPx > 0) {
              const budget = cash * (R.investPct / 100);
              const qty = budget > 0 ? Math.floor(budget / (targetOpenPx * (1 + R.buyPct / 100))) : 0;
              if (qty >= 1) {
                const gross = targetOpenPx * qty;
                const fee = gross * (R.buyPct / 100);
                const total = gross + fee;
                if (total <= cash + 1e-6) {
                  cash -= total; totalFees += fee;
                  holding = {
                    asset: target, qty, entryDate: date, entryPrice: targetOpenPx, entryT: t,
                    costBasis: total, fee, signals: pending.signals || [], lastClose: targetOpenPx,
                  };
                }
              }
            }
            pending = null;
          }
        }
      }

      /* 2) 종가 — 이번 거래일이 그 달의 마지막 거래일이면 다음 거래일 시가용 목표 자산을 결정 */
      if (t < calendar.length - 1) {
        const nextMonth = String(calendar[t + 1]).slice(0, 7);
        if (nextMonth !== month) {
          const momList = [];
          let bestAsset = null, bestM = -Infinity;
          for (const asset of riskAssets) {
            const m = momentumAt(asset, date);
            momList.push({ key: asset.key, code: asset.code, name: asset.name, momentumPct: m == null ? null : r2(m * 100) });
            if (m != null && m > bestM) { bestM = m; bestAsset = asset; }
          }
          const targetAsset = (bestAsset && bestM > 0) ? bestAsset : (safeAsset || null);
          const signals = [];
          if (bestAsset) signals.push('126일 모멘텀 1위 ' + bestAsset.name + ' ' + (bestM * 100).toFixed(2) + '%');
          if (bestAsset && bestM > 0) signals.push('최고 모멘텀 > 0% → ' + targetAsset.name + ' 95% 투자');
          else signals.push('모든 위험자산 모멘텀 ≤ 0% → ' + (targetAsset ? targetAsset.name + ' 대피' : '현금 대피'));
          pending = {
            targetAsset, signalDate: date, momentum: momList,
            bestCode: bestAsset ? bestAsset.code : null,
            bestMomentumPct: bestAsset ? r2(bestM * 100) : null,
            signals,
          };
          lastSignal = {
            signalDate: date, targetCode: targetAsset ? targetAsset.code : null,
            targetName: targetAsset ? targetAsset.name : '현금',
            bestCode: pending.bestCode, bestMomentumPct: pending.bestMomentumPct,
            momentum: momList, signals,
          };
        }
      }

      /* 3) 종가 평가 */
      let lastClose = null;
      if (holding) {
        const bi = holding.asset.idxByDate.get(date);
        if (bi !== undefined) holding.lastClose = holding.asset.bars[bi].close;
        lastClose = holding.lastClose != null ? holding.lastClose : holding.entryPrice;
      }
      const investedValue = holding ? holding.qty * lastClose : 0;
      const equity = cash + investedValue;
      if (equity > peakEquity) peakEquity = equity;
      const drawdownPct = peakEquity > 0 ? (equity / peakEquity - 1) * 100 : 0;
      curve.push({
        date, equity: r2(equity), cash: r2(cash), invested: r2(investedValue),
        positions: holding ? 1 : 0, drawdownPct: r2(drawdownPct),
        benchmark: benchEquity[t] != null ? benchEquity[t] : null,
        holdingCode: holding ? holding.asset.code : null,
      });
    }

    const endT = calendar.length - 1;
    const endDate = calendar[endT];
    const finalEquity = curve[endT].equity;
    const totalReturn = finalEquity - initialCapital;
    const totalReturnPct = initialCapital > 0 ? (finalEquity / initialCapital - 1) * 100 : 0;
    const mddPct = curve.reduce((m, p) => Math.min(m, p.drawdownPct), 0);
    const st = closedStats(closedPositions);
    const benchmarkDiffPct = (benchmarkOut.totalReturnPct != null) ? r2(totalReturnPct - benchmarkOut.totalReturnPct) : null;

    const lastHoldingClose = holding ? (holding.lastClose != null ? holding.lastClose : holding.entryPrice) : null;
    const openPositions = holding ? [{
      code: holding.asset.code, name: holding.asset.name,
      qty: holding.qty, entryDate: holding.entryDate, entryPrice: r2(holding.entryPrice),
      costBasis: r2(holding.costBasis),
      lastDate: endDate, lastClose: r2(lastHoldingClose),
      value: r2(holding.qty * lastHoldingClose),
      unrealizedPnl: r2((lastHoldingClose - holding.entryPrice) * holding.qty),
      unrealizedPnlPct: r2(holding.entryPrice > 0 ? (lastHoldingClose / holding.entryPrice - 1) * 100 : 0),
      holdingDays: endT - holding.entryT, signals: holding.signals || [],
    }] : [];
    const state = {
      asOf: endDate,
      initialCapital,
      cash: r2(cash),
      invested: r2(curve[endT].invested),
      equity: finalEquity,
      qty: holding ? holding.qty : 0,
      holdingCode: holding ? holding.asset.code : null,
      holdingName: holding ? holding.asset.name : null,
      lookbackDays: R.lookbackDays,
      investPct: R.investPct,
      lastSignal,
      pendingTarget: pending ? { code: pending.targetAsset ? pending.targetAsset.code : null, name: pending.targetAsset ? pending.targetAsset.name : '현금' } : null,
      riskAssets: riskAssets.map(a => ({ key: a.key, code: a.code, name: a.name })),
      safeAsset: safeAsset ? { key: safeAsset.key, code: safeAsset.code, name: safeAsset.name } : null,
    };

    return {
      ok: true,
      key: 'dualMomentum',
      initialCapital,
      startDate: calendar[0],
      endDate,
      tradingDays: calendar.length,
      periodOffset: cal.offset,
      warmupBars: cal.warmupBars,
      finalEquity: r2(finalEquity),
      totalReturn: r2(totalReturn),
      totalReturnPct: r2(totalReturnPct),
      mddPct: r2(mddPct),
      trades: st.tradeCount,
      wins: st.wins.length,
      losses: st.losses.length,
      flat: st.flat.length,
      winRatePct: st.winRatePct,
      profitFactor: st.profitFactor,
      profitFactorInfinite: st.grossLoss === 0 && st.grossProfit > 0,
      avgWinPct: st.avgWinPct,
      avgLossPct: st.avgLossPct,
      bestTradePct: st.bestTrade ? r2(st.bestTrade.pnlPct) : null,
      worstTradePct: st.worstTrade ? r2(st.worstTrade.pnlPct) : null,
      totalFees: r2(totalFees),
      totalTax: r2(totalTax),
      exitEvents: exitLog.length,
      equityCurve: curve,
      benchmark: benchmarkOut,
      benchmarkDiffPct,
      tradeLog: exitLog.slice(-30).reverse(),
      closedTrades: closedPositions.slice().reverse(),
      openPositions,
      state,
      disclaimer: DISCLAIMER,
    };
  }

  /**
   * v3 B. 핵심+위성 70:30 하이브리드 — backtestCoreSatellite(seriesByCode, opts)
   *  · 핵심 70%: v2 ② indexSwitch(KODEX 200 + SMA60 2일 이탈) · 위성 30%: v2 ① trendSwing(저회전 개별주)
   *  · 두 구성 전략의 일봉 수익률을 70:30 가중 합성하고, 매년 첫 거래일 70:30으로 리밸런싱한다.
   *  · 리밸런싱 비용: 회전금액(매도=매수) × 0.015% × 2(매도·매수 각 1회, 증권거래세 0%)을 합성 자산에서 차감.
   *  · 구성 전략의 수수료·세금은 각 전략의 일봉 수익률에 이미 반영돼 있고, 합성 손익에도 그대로 반영된다.
   */
  function backtestCoreSatellite(seriesByCode, opts) {
    opts = opts || {};
    const R = V3_RULES.coreSatellite;
    const wCore = R.corePct / 100;
    const wSat = R.satellitePct / 100;
    const idx = backtestIndexSwitch(seriesByCode, opts);
    if (!idx || idx.ok !== true) return { ok: false, error: '핵심(indexSwitch) 계산 실패: ' + ((idx && idx.error) || '데이터 없음') };
    const ts = backtestTrendSwing(seriesByCode, opts);
    if (!ts || ts.ok !== true) return { ok: false, error: '위성(trendSwing) 계산 실패: ' + ((ts && ts.error) || '데이터 없음') };
    const cI = idx.equityCurve || [];
    const cT = ts.equityCurve || [];
    if (cI.length !== cT.length || !cI.length) return { ok: false, error: '구성 전략 곡선 길이가 다릅니다.' };
    for (let i = 0; i < cI.length; i++) {
      if (cI[i].date !== cT[i].date) return { ok: false, error: '구성 전략 곡선 날짜가 다릅니다: ' + cI[i].date + ' / ' + cT[i].date };
    }

    const initialCapital = idx.initialCapital || INITIAL_CAPITAL;
    const N = cI.length;
    let V = initialCapital;
    let wI = wCore, wT = wSat;
    let peakEquity = initialCapital;
    const curve = [];
    const rebalances = [];
    let rebalanceCostTotal = 0;

    for (let t = 0; t < N; t++) {
      const date = cI[t].date;
      if (t > 0) {
        // 매년 첫 거래일 70:30 리밸런싱 — 전일 종가 기준으로 가중치가 드리프트한 만큼 매매하고 비용을 차감한다.
        if (String(date).slice(0, 4) !== String(cI[t - 1].date).slice(0, 4)) {
          const drift = Math.abs(wI - wCore);
          const turnover = drift * V;                              // 한쪽(매도=매수) 회전금액
          const cost = turnover * (R.rebalanceFeePct / 100) * 2;   // 매도 0.015% + 매수 0.015%
          if (cost > 0) { V -= cost; rebalanceCostTotal += cost; }
          rebalances.push({
            date, fromCorePct: r2(wI * 100), fromSatellitePct: r2(wT * 100),
            toCorePct: R.corePct, toSatellitePct: R.satellitePct,
            turnover: r2(turnover), cost: r2(cost),
          });
          wI = wCore; wT = wSat;
        }
        const eI0 = cI[t - 1].equity, eI1 = cI[t].equity;
        const eT0 = cT[t - 1].equity, eT1 = cT[t].equity;
        const rI = (eI0 > 0 && eI1 != null) ? (eI1 / eI0 - 1) : 0;
        const rT = (eT0 > 0 && eT1 != null) ? (eT1 / eT0 - 1) : 0;
        const pr = wI * rI + wT * rT;
        V = V * (1 + pr);
        const denom = 1 + pr;
        if (denom > 0) { wI = wI * (1 + rI) / denom; wT = wT * (1 + rT) / denom; }
      }
      if (V > peakEquity) peakEquity = V;
      const drawdownPct = peakEquity > 0 ? (V / peakEquity - 1) * 100 : 0;
      curve.push({
        date, equity: r2(V), cash: 0, invested: r2(V), positions: 2,
        drawdownPct: r2(drawdownPct),
        benchmark: cI[t].benchmark != null ? cI[t].benchmark : null,
        corePct: r2(wI * 100), satellitePct: r2(wT * 100),
      });
    }

    const endT = N - 1;
    const endDate = cI[endT].date;
    const finalEquity = curve[endT].equity;
    const totalReturn = finalEquity - initialCapital;
    const totalReturnPct = initialCapital > 0 ? (finalEquity / initialCapital - 1) * 100 : 0;
    const mddPct = curve.reduce((m, p) => Math.min(m, p.drawdownPct), 0);
    // 구성 전략 비용은 70:30 가중 근사(각 전략의 100만 원 기준 비용 × 가중치) + 리밸런싱 비용
    const totalFees = r2(wCore * (idx.totalFees || 0) + wSat * (ts.totalFees || 0) + rebalanceCostTotal);
    const totalTax = r2(wCore * (idx.totalTax || 0) + wSat * (ts.totalTax || 0));
    const benchmarkOut = idx.benchmark || null;
    const benchmarkDiffPct = (benchmarkOut && benchmarkOut.totalReturnPct != null) ? r2(totalReturnPct - benchmarkOut.totalReturnPct) : null;

    const state = {
      asOf: endDate,
      initialCapital,
      equity: finalEquity,
      corePct: r2(wI * 100),
      satellitePct: r2(wT * 100),
      rebalances: rebalances.length,
      rebalanceCostTotal: r2(rebalanceCostTotal),
      components: {
        core: { key: 'indexSwitch', finalEquity: idx.finalEquity, totalReturnPct: idx.totalReturnPct, trades: idx.trades, mddPct: idx.mddPct },
        satellite: { key: 'trendSwing', finalEquity: ts.finalEquity, totalReturnPct: ts.totalReturnPct, trades: ts.trades, mddPct: ts.mddPct },
      },
    };

    return {
      ok: true,
      key: 'coreSatellite',
      initialCapital,
      startDate: cI[0].date,
      endDate,
      tradingDays: N,
      periodOffset: idx.periodOffset,
      warmupBars: idx.warmupBars,
      finalEquity: r2(finalEquity),
      totalReturn: r2(totalReturn),
      totalReturnPct: r2(totalReturnPct),
      mddPct: r2(mddPct),
      trades: (idx.trades || 0) + (ts.trades || 0),   // 구성 전략의 실제 청산 거래 수 합(합성 자체의 승률·손익비는 없음)
      wins: null,
      losses: null,
      flat: null,
      winRatePct: null,
      profitFactor: null,
      profitFactorInfinite: false,
      avgWinPct: null,
      avgLossPct: null,
      bestTradePct: null,
      worstTradePct: null,
      totalFees,
      totalTax,
      exitEvents: (idx.exitEvents || 0) + (ts.exitEvents || 0),
      rebalances: rebalances.length,
      rebalanceCostTotal: r2(rebalanceCostTotal),
      rebalanceList: rebalances,
      equityCurve: curve,
      benchmark: benchmarkOut,
      benchmarkDiffPct,
      tradeLog: [],
      closedTrades: [],
      openPositions: [],
      state,
      disclaimer: DISCLAIMER,
    };
  }

  /** v3 C 진입 조건 — 종가 < BB 하한 AND RSI(14) < 35 AND ADX(14) < 35 (칼날 회피) */
  function meanReversionEntryOk(close, lower, rsi, adx) {
    const R = V3_RULES.meanReversion;
    return lower != null && rsi != null && adx != null &&
      close < lower && rsi < R.rsiEntryMax && adx < R.adxMax;
  }

  /** v3 C 종가 청산 조건 — 종가 ≥ BB 중심(SMA20) → '밴드중심회귀', RSI(14) > 60 → 'RSI과매수' (우선순위: 밴드 중심) */
  function meanReversionExitReason(close, mid, rsi) {
    if (mid != null && close >= mid) return '밴드중심회귀';
    if (rsi != null && rsi > V3_RULES.meanReversion.rsiExitMin) return 'RSI과매수';
    return null;
  }

  /** v3 D 진입 조건 — 종가 > 직전 20거래일 고가 AND SuperTrend 상승(dir=1) AND ADX(14) ≥ 20 */
  function turtleEntryOk(close, priorHigh20, stDir, adx) {
    return priorHigh20 != null && adx != null &&
      close > priorHigh20 && stDir === 1 && adx >= V3_RULES.turtleAdx.adxMin;
  }

  /** v3 D 청산 조건 — SuperTrend 하락(dir=−1) 전환 OR 종가 < 직전 10거래일 저가 */
  function turtleExitReason(close, priorLow10, stDir) {
    const stFlip = stDir === -1;
    const lowBreak = priorLow10 != null && close < priorLow10;
    if (!stFlip && !lowBreak) return null;
    if (stFlip && lowBreak) return 'ST하락·10일저가';
    return stFlip ? 'ST하락' : '10일저가이탈';
  }

  /**
   * v3 C. 볼린저·RSI·ADX 역추세 — backtestMeanReversion(seriesByCode, opts) · KODEX 200(069500) 단일
   *  · 진입(종가): 종가 < BB(20, 2) 하단 AND RSI(14) < 35 AND ADX(14) < 35 → 다음 거래일 시가 가용 현금의 90% 매수
   *  · 청산(종가): 종가 ≥ BB 중심(SMA20) OR RSI(14) > 60 → 다음 거래일 시가 전량 매도
   *  · 손절: 진입가 -5% — 장중 저가가 닿으면 그 가격(갭 하락이면 시가)에 즉시 청산
   *  · 비용: 국내 상장 ETF 매수 0.015% · 매도 0.015% · 증권거래세 0%
   */
  function backtestMeanReversion(seriesByCode, opts) {
    opts = opts || {};
    const IND = getIndicators();
    if (!IND) return { ok: false, error: '지표 모듈(indicators.js)을 불러오지 못했습니다.' };
    const R = V3_RULES.meanReversion;
    const initialCapital = num(opts.capital) > 0 ? num(opts.capital) : INITIAL_CAPITAL;
    const reserveCash = initialCapital * (R.reservePct / 100);
    const backtestDays = Math.max(5, Math.round(num(opts.backtestDays) || RULES.backtestDays));
    const etfCode = String(opts.etfCode || R.code);
    const benchmarkCode = String(opts.benchmarkCode || '069500');

    const map = normalizeSeries(seriesByCode);
    const etf = map.get(etfCode) || map.get('069500');
    if (!etf || !etf.bars.length) return { ok: false, error: 'KODEX 200(' + etfCode + ') 일봉이 없습니다.' };
    const bars = etf.bars;
    const closes = bars.map(b => b.close);
    const idxByDate = new Map();
    bars.forEach((b, i) => idxByDate.set(b.date, i));
    const bb = IND.bollinger(closes, R.bbPeriod, R.bbMult);
    const rsiArr = IND.rsi(bars, R.rsiPeriod);
    const adxObj = IND.adx(bars, R.adxPeriod);
    const adxArr = (adxObj && Array.isArray(adxObj.adx)) ? adxObj.adx : [];

    const cal = sharedCalendar(map, backtestDays, opts.periodOffset);
    const calendar = cal.calendar;
    if (calendar.length < 2) return { ok: false, error: '공통 거래일이 부족합니다.' };

    const benchmarkSource = map.get(benchmarkCode) || etf;
    let benchIdxByDate = null;
    if (benchmarkSource) {
      benchIdxByDate = new Map();
      benchmarkSource.bars.forEach((b, i) => benchIdxByDate.set(b.date, i));
    }
    const bench = buildSimpleBenchmark(calendar, benchmarkSource, benchIdxByDate, [], initialCapital);
    const benchmarkOut = bench.benchmarkOut;
    const benchEquity = bench.benchEquity;

    let cash = initialCapital;
    let qty = 0;
    let entry = null;
    let pending = null;          // 'buy' | 'sell'
    let pendingReason = null;
    let lastClose = null;
    const closedPositions = [];
    const exitLog = [];
    const curve = [];
    let totalFees = 0, totalTax = 0;
    let peakEquity = initialCapital;

    function sellAll(price, date, t, reason) {
      if (!(qty > 0) || !entry) return;
      const gross = price * qty;
      const fee = gross * (R.sellPct / 100);
      const tax = gross * (R.taxPct / 100);
      const proceeds = gross - fee - tax;
      cash += proceeds; totalFees += fee; totalTax += tax;
      const pnl = proceeds - entry.costBasis;
      const pnlPct = entry.costBasis > 0 ? (pnl / entry.costBasis) * 100 : 0;
      const hd = t - entry.t;
      const leg = {
        date, code: etf.code, name: etf.name,
        entryDate: entry.date, entryPrice: r2(entry.price),
        exitPrice: r2(price), qty,
        pnl: r2(pnl), pnlPct: r2(pnlPct), reason, phase: 'open',
        holdingDays: hd, partial: false, remainingQty: 0,
      };
      exitLog.push(leg);
      closedPositions.push({
        code: etf.code, name: etf.name,
        entryDate: entry.date, exitDate: date,
        entryPrice: r2(entry.price), exitPrice: r2(price), qty,
        pnl: r2(pnl), pnlPct: r2(pnlPct),
        costBasis: r2(entry.costBasis), proceeds: r2(proceeds),
        fees: r2(entry.fee + fee), tax: r2(tax),
        finalReason: reason, legs: [leg], holdingDays: hd, signals: entry.signals,
      });
      qty = 0; entry = null; pending = null; pendingReason = null;
    }

    for (let t = 0; t < calendar.length; t++) {
      const date = calendar[t];
      const bi = idxByDate.get(date);
      const bar = bi !== undefined ? bars[bi] : null;

      /* 1) 시가 — 전일 종가 신호 체결 */
      if (bar) {
        if (pending === 'sell' && qty > 0) {
          sellAll(bar.open, date, t, pendingReason || '신호청산');
        } else if (pending === 'buy' && qty === 0) {
          const px = bar.open;
          const budget = Math.min(cash - reserveCash, cash * (R.investPct / 100));
          const buyQty = budget > 0 ? Math.floor(budget / (px * (1 + R.buyPct / 100))) : 0;
          if (buyQty >= 1) {
            const gross = px * buyQty;
            const fee = gross * (R.buyPct / 100);
            const total = gross + fee;
            if (total <= cash - reserveCash + 1e-6) {
              cash -= total; totalFees += fee; qty = buyQty;
              entry = {
                date, price: px, t, costBasis: total, fee,
                stopPrice: r2(px * (1 - R.stopLossPct / 100)),
                signals: ['종가 < BB 하단', 'RSI(14) < 35', 'ADX(14) < 35'],
              };
            }
          }
          pending = null; pendingReason = null;
        } else if (pending) {
          pending = null; pendingReason = null;
        }
      }

      /* 2) 장중 — -5% 손절(저가 터치, 갭 하락은 시가 체결) */
      if (bar && qty > 0 && entry && bar.low <= entry.stopPrice) {
        const fill = bar.open <= entry.stopPrice ? bar.open : entry.stopPrice;
        sellAll(fill, date, t, '손절');
      }

      /* 3) 종가 — 진입/청산 신호 */
      if (bar) {
        const c = bar.close;
        lastClose = c;
        const mid = bb.mid ? bb.mid[bi] : null;
        const lower = bb.lower ? bb.lower[bi] : null;
        const rsiV = rsiArr[bi];
        const adxV = adxArr[bi];
        if (qty > 0 && entry && !pending) {
          var mrExit = meanReversionExitReason(c, mid, rsiV);
          if (mrExit) { pending = 'sell'; pendingReason = mrExit; }
        } else if (qty === 0) {
          if (meanReversionEntryOk(c, lower, rsiV, adxV)) {
            pending = 'buy'; pendingReason = null;
          }
        }
      }

      /* 4) 종가 평가 */
      const investedValue = qty > 0 && lastClose != null ? qty * lastClose : 0;
      const equity = cash + investedValue;
      if (equity > peakEquity) peakEquity = equity;
      const drawdownPct = peakEquity > 0 ? (equity / peakEquity - 1) * 100 : 0;
      curve.push({
        date, equity: r2(equity), cash: r2(cash), invested: r2(investedValue),
        positions: qty > 0 ? 1 : 0, drawdownPct: r2(drawdownPct),
        benchmark: benchEquity[t] != null ? benchEquity[t] : null,
      });
    }

    const endT = calendar.length - 1;
    const endDate = calendar[endT];
    const finalEquity = curve[endT].equity;
    const totalReturn = finalEquity - initialCapital;
    const totalReturnPct = initialCapital > 0 ? (finalEquity / initialCapital - 1) * 100 : 0;
    const mddPct = curve.reduce((m, p) => Math.min(m, p.drawdownPct), 0);
    const st = closedStats(closedPositions);
    const benchmarkDiffPct = (benchmarkOut.totalReturnPct != null) ? r2(totalReturnPct - benchmarkOut.totalReturnPct) : null;

    const openPositions = qty > 0 && entry ? [{
      code: etf.code, name: etf.name,
      qty, entryDate: entry.date, entryPrice: r2(entry.price),
      costBasis: r2(entry.costBasis),
      lastDate: endDate, lastClose: r2(lastClose),
      value: r2(qty * lastClose),
      unrealizedPnl: r2((lastClose - entry.price) * qty),
      unrealizedPnlPct: r2(entry.price > 0 ? (lastClose / entry.price - 1) * 100 : 0),
      holdingDays: endT - entry.t,
      stopPrice: r2(entry.stopPrice), stopPct: R.stopLossPct,
      signals: entry.signals,
    }] : [];
    const state = {
      asOf: endDate,
      initialCapital,
      cash: r2(cash),
      invested: r2(curve[endT].invested),
      equity: finalEquity,
      reserveCash: r2(reserveCash),
      qty, lastClose: lastClose != null ? r2(lastClose) : null,
      stopPrice: entry ? r2(entry.stopPrice) : null,
      positions: openPositions,
    };

    return {
      ok: true,
      key: 'meanReversion',
      initialCapital,
      startDate: calendar[0],
      endDate,
      tradingDays: calendar.length,
      periodOffset: cal.offset,
      warmupBars: cal.warmupBars,
      finalEquity: r2(finalEquity),
      totalReturn: r2(totalReturn),
      totalReturnPct: r2(totalReturnPct),
      mddPct: r2(mddPct),
      trades: st.tradeCount,
      wins: st.wins.length,
      losses: st.losses.length,
      flat: st.flat.length,
      winRatePct: st.winRatePct,
      profitFactor: st.profitFactor,
      profitFactorInfinite: st.grossLoss === 0 && st.grossProfit > 0,
      avgWinPct: st.avgWinPct,
      avgLossPct: st.avgLossPct,
      bestTradePct: st.bestTrade ? r2(st.bestTrade.pnlPct) : null,
      worstTradePct: st.worstTrade ? r2(st.worstTrade.pnlPct) : null,
      totalFees: r2(totalFees),
      totalTax: r2(totalTax),
      exitEvents: exitLog.length,
      equityCurve: curve,
      benchmark: benchmarkOut,
      benchmarkDiffPct,
      tradeLog: exitLog.slice(-30).reverse(),
      closedTrades: closedPositions.slice().reverse(),
      openPositions,
      state,
      disclaimer: DISCLAIMER,
    };
  }

  /**
   * v3 D. 돈키언·슈퍼트렌드·ADX 추세추종 — backtestTurtleAdx(seriesByCode, opts)
   *  · 대상: KODEX 200(069500) + 미국 주식 ETF(133690) — 슬롯당 최대 45%(450,000원) · 총 투입 90% · 예비 현금 10%
   *  · 진입(종가): 종가 > 직전 20거래일 고가 AND SuperTrend(10, 3) 상승 AND ADX(14) ≥ 20 → 다음 거래일 시가 매수
   *  · 청산(종가): SuperTrend 하락 전환 OR 종가 < 직전 10거래일 저가 → 다음 거래일 시가 전량 매도
   *  · 두 슬롯은 서로 독립적으로 진입/청산하고, 현금·투입 상한(900,000원)과 예비 현금(100,000원)만 공유한다.
   *  · 비용: 국내 상장 ETF 매수 0.015% · 매도 0.015% · 증권거래세 0%
   */
  function backtestTurtleAdx(seriesByCode, opts) {
    opts = opts || {};
    const IND = getIndicators();
    if (!IND) return { ok: false, error: '지표 모듈(indicators.js)을 불러오지 못했습니다.' };
    const R = V3_RULES.turtleAdx;
    const initialCapital = num(opts.capital) > 0 ? num(opts.capital) : INITIAL_CAPITAL;
    const reserveCash = initialCapital * (R.reservePct / 100);
    const investCap = initialCapital * (R.totalPct / 100);
    const slotBudget = initialCapital * (R.slotPct / 100);
    const backtestDays = Math.max(5, Math.round(num(opts.backtestDays) || RULES.backtestDays));
    const benchmarkCode = String(opts.benchmarkCode || '069500');
    const codeOf = spec => String((opts.codes && opts.codes[spec.key]) || spec.code);

    const map = normalizeSeries(seriesByCode);
    const benchmarkSource = map.get(benchmarkCode) || map.get('069500');
    const assets = [];
    for (const spec of (R.assets || [])) {
      const s = map.get(codeOf(spec));
      if (!s || !s.bars.length) continue;
      const idxByDate = new Map();
      s.bars.forEach((b, i) => idxByDate.set(b.date, i));
      let stObj = null, adxObj = null;
      try { stObj = IND.supertrend(s.bars, R.stPeriod, R.stMult); } catch (e) { stObj = null; }
      try { adxObj = IND.adx(s.bars, R.adxPeriod); } catch (e) { adxObj = null; }
      assets.push({
        key: spec.key, code: s.code, name: s.name || spec.name || s.code,
        bars: s.bars, idxByDate,
        stDir: (stObj && Array.isArray(stObj.dir)) ? stObj.dir : [],
        adx: (adxObj && Array.isArray(adxObj.adx)) ? adxObj.adx : [],
        pos: null, pendingEntry: null, pendingExit: null, lastClose: null,
      });
    }
    if (!assets.length) return { ok: false, error: '터틀+ADX 자산 ETF 일봉이 없습니다.' };

    const cal = sharedCalendar(map, backtestDays, opts.periodOffset);
    const calendar = cal.calendar;
    if (calendar.length < 2) return { ok: false, error: '공통 거래일이 부족합니다.' };

    let benchIdxByDate = null;
    if (benchmarkSource) {
      benchIdxByDate = new Map();
      benchmarkSource.bars.forEach((b, i) => benchIdxByDate.set(b.date, i));
    }
    const bench = buildSimpleBenchmark(calendar, benchmarkSource, benchIdxByDate, assets, initialCapital);
    const benchmarkOut = bench.benchmarkOut;
    const benchEquity = bench.benchEquity;

    let cash = initialCapital;
    const closedPositions = [];
    const exitLog = [];
    const curve = [];
    let totalFees = 0, totalTax = 0;
    let peakEquity = initialCapital;

    function sellSlot(a, price, date, t, reason) {
      const pos = a.pos;
      if (!pos || !(pos.qty > 0)) return;
      const gross = price * pos.qty;
      const fee = gross * (R.sellPct / 100);
      const tax = gross * (R.taxPct / 100);
      const proceeds = gross - fee - tax;
      cash += proceeds; totalFees += fee; totalTax += tax;
      const pnl = proceeds - pos.costBasis;
      const pnlPct = pos.costBasis > 0 ? (pnl / pos.costBasis) * 100 : 0;
      const hd = t - pos.t;
      const leg = {
        date, code: a.code, name: a.name,
        entryDate: pos.entryDate, entryPrice: r2(pos.entryPrice),
        exitPrice: r2(price), qty: pos.qty,
        pnl: r2(pnl), pnlPct: r2(pnlPct), reason, phase: 'open',
        holdingDays: hd, partial: false, remainingQty: 0,
      };
      exitLog.push(leg);
      closedPositions.push({
        code: a.code, name: a.name,
        entryDate: pos.entryDate, exitDate: date,
        entryPrice: r2(pos.entryPrice), exitPrice: r2(price), qty: pos.qty,
        pnl: r2(pnl), pnlPct: r2(pnlPct),
        costBasis: r2(pos.costBasis), proceeds: r2(proceeds),
        fees: r2(pos.fee + fee), tax: r2(tax),
        finalReason: reason, legs: [leg], holdingDays: hd, signals: pos.signals || [],
      });
      a.pos = null; a.pendingExit = null;
    }

    for (let t = 0; t < calendar.length; t++) {
      const date = calendar[t];

      /* 1) 시가 — 전일 종가 청산 신호 먼저 체결(현금 확보) → 진입 신호 체결 */
      for (const a of assets) {
        if (!a.pos || !a.pendingExit) continue;
        const bi = a.idxByDate.get(date);
        if (bi === undefined) continue;
        sellSlot(a, a.bars[bi].open, date, t, a.pendingExit.reason);
      }
      for (const a of assets) {
        if (a.pos || !a.pendingEntry) continue;
        const bi = a.idxByDate.get(date);
        if (bi === undefined) continue;
        const px = a.bars[bi].open;
        if (!(px > 0)) { a.pendingEntry = null; continue; }
        const investedCost = assets.reduce((s, x) => s + (x.pos ? x.pos.costBasis : 0), 0);
        const budget = Math.min(slotBudget, investCap - investedCost, cash - reserveCash);
        if (!(budget > 0)) { a.pendingEntry = null; continue; }
        const qty = Math.floor(budget / (px * (1 + R.buyPct / 100)));
        if (qty < 1) { a.pendingEntry = null; continue; }
        const buy = calcBuy(px, qty);
        if (buy.total > cash - reserveCash + 1e-6) { a.pendingEntry = null; continue; }
        cash -= buy.total; totalFees += buy.fee;
        a.pos = {
          qty, entryPrice: px, entryDate: date, t,
          costBasis: buy.total, fee: buy.fee,
          signals: a.pendingEntry.signals || [], lastClose: px,
        };
        a.pendingEntry = null;
      }

      /* 2) 종가 — 슬롯별 청산/진입 신호 판정 + 종가 평가 */
      let investedValue = 0;
      for (const a of assets) {
        const bi = a.idxByDate.get(date);
        if (bi !== undefined) {
          const bar = a.bars[bi];
          a.lastClose = bar.close;
          if (a.pos && !a.pendingExit) {
            const dir = a.stDir[bi];
            const low10 = priorLow(a.bars, bi, R.donchianExit);
            const exReason = turtleExitReason(bar.close, low10, dir);
            if (exReason) {
              a.pendingExit = {
                reason: exReason, signalDate: date, stDir: dir != null ? dir : null,
                priorLow10: low10 != null ? r2(low10) : null,
              };
            }
          } else if (!a.pos && !a.pendingEntry && t < calendar.length - 1) {
            const high20 = priorHigh(a.bars, bi, R.donchianEntry);
            const dir = a.stDir[bi];
            const adxV = a.adx[bi];
            if (turtleEntryOk(bar.close, high20, dir, adxV)) {
              a.pendingEntry = {
                signalDate: date, priorHigh20: r2(high20), adx: r2(adxV), stDir: dir,
                signals: ['Donchian 20일 고가 돌파', 'SuperTrend 상승', 'ADX(14) ≥ 20'],
              };
            }
          }
        }
        if (a.pos) investedValue += a.pos.qty * (a.lastClose != null ? a.lastClose : a.pos.entryPrice);
      }
      const equity = cash + investedValue;
      if (equity > peakEquity) peakEquity = equity;
      const drawdownPct = peakEquity > 0 ? (equity / peakEquity - 1) * 100 : 0;
      curve.push({
        date, equity: r2(equity), cash: r2(cash), invested: r2(investedValue),
        positions: assets.filter(a => a.pos).length,
        drawdownPct: r2(drawdownPct),
        benchmark: benchEquity[t] != null ? benchEquity[t] : null,
      });
    }

    const endT = calendar.length - 1;
    const endDate = calendar[endT];
    const finalEquity = curve[endT].equity;
    const totalReturn = finalEquity - initialCapital;
    const totalReturnPct = initialCapital > 0 ? (finalEquity / initialCapital - 1) * 100 : 0;
    const mddPct = curve.reduce((m, p) => Math.min(m, p.drawdownPct), 0);
    const st = closedStats(closedPositions);
    const benchmarkDiffPct = (benchmarkOut.totalReturnPct != null) ? r2(totalReturnPct - benchmarkOut.totalReturnPct) : null;

    const openPositions = [];
    for (const a of assets) {
      if (!a.pos) continue;
      const lc = a.lastClose != null ? a.lastClose : a.pos.entryPrice;
      openPositions.push({
        code: a.code, name: a.name, qty: a.pos.qty,
        entryDate: a.pos.entryDate, entryPrice: r2(a.pos.entryPrice),
        costBasis: r2(a.pos.costBasis), lastDate: endDate, lastClose: r2(lc),
        value: r2(a.pos.qty * lc),
        unrealizedPnl: r2((lc - a.pos.entryPrice) * a.pos.qty),
        unrealizedPnlPct: r2(a.pos.entryPrice > 0 ? (lc / a.pos.entryPrice - 1) * 100 : 0),
        holdingDays: endT - a.pos.t,
        pendingExit: a.pendingExit || null,
        signals: a.pos.signals || [],
      });
    }
    const state = {
      asOf: endDate,
      initialCapital,
      cash: r2(cash),
      invested: r2(curve[endT].invested),
      equity: finalEquity,
      reserveCash: r2(reserveCash),
      investCap: r2(investCap),
      slotBudget: r2(slotBudget),
      maxPositions: assets.length,
      freeSlots: assets.filter(a => !a.pos).length,
      positions: openPositions,
      assets: assets.map(a => ({
        key: a.key, code: a.code, name: a.name,
        holding: !!a.pos,
        pendingEntry: a.pendingEntry ? { signalDate: a.pendingEntry.signalDate, priorHigh20: a.pendingEntry.priorHigh20, adx: a.pendingEntry.adx } : null,
        pendingExit: a.pendingExit ? { reason: a.pendingExit.reason, signalDate: a.pendingExit.signalDate } : null,
      })),
    };

    return {
      ok: true,
      key: 'turtleAdx',
      initialCapital,
      startDate: calendar[0],
      endDate,
      tradingDays: calendar.length,
      periodOffset: cal.offset,
      warmupBars: cal.warmupBars,
      finalEquity: r2(finalEquity),
      totalReturn: r2(totalReturn),
      totalReturnPct: r2(totalReturnPct),
      mddPct: r2(mddPct),
      trades: st.tradeCount,
      wins: st.wins.length,
      losses: st.losses.length,
      flat: st.flat.length,
      winRatePct: st.winRatePct,
      profitFactor: st.profitFactor,
      profitFactorInfinite: st.grossLoss === 0 && st.grossProfit > 0,
      avgWinPct: st.avgWinPct,
      avgLossPct: st.avgLossPct,
      bestTradePct: st.bestTrade ? r2(st.bestTrade.pnlPct) : null,
      worstTradePct: st.worstTrade ? r2(st.worstTrade.pnlPct) : null,
      totalFees: r2(totalFees),
      totalTax: r2(totalTax),
      exitEvents: exitLog.length,
      equityCurve: curve,
      benchmark: benchmarkOut,
      benchmarkDiffPct,
      tradeLog: exitLog.slice(-30).reverse(),
      closedTrades: closedPositions.slice().reverse(),
      openPositions,
      state,
      disclaimer: DISCLAIMER,
    };
  }

  return {
    INITIAL_CAPITAL, FEES, RULES, V2_RULES, V2_FEES, V3_RULES, DISCLAIMER, RULE_TEXT,
    calcBuy, calcSell, roundTripCostPct,
    atrWilder, computeIndicators,
    evalTrend, evalTiming, evaluateEntry,
    stopPctFor, buildPricePlan, compareCandidates,
    normalizeSeries, sliceCalendar, computeYearlyReturns,
    backtestJellyPortfolio, buildNextDayPlan,
    priorHigh, priorLow, trendStopPct, evaluateTrendSwingEntry, compareTrendCandidates, buildSimpleBenchmark,
    backtestTrendSwing, buildNextDayTrendSwingPlan,
    backtestIndexSwitch, buildNextDayIndexSwitchPlan,
    backtestDualMomentum, backtestCoreSatellite, backtestMeanReversion, backtestTurtleAdx,
    meanReversionEntryOk, meanReversionExitReason, turtleEntryOk, turtleExitReason,
  };
});
