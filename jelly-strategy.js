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
   * backtestJellyPortfolio(seriesByCode, opts)
   *
   * seriesByCode: { '005930': { code, name, bars:[{date,open,high,low,close,volume}] }, ..., '069500': {...} }
   *               (배열을 바로 넣어도 된다)
   * opts: { capital=1,000,000, backtestDays=250, benchmarkCode='069500' }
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

    // 거래 달력: 전체 종목(벤치마크 포함) 날짜 합집합의 마지막 backtestDays일
    const dateSet = new Set();
    for (const st of stocks) for (const b of st.bars) dateSet.add(b.date);
    if (benchmarkSource) for (const b of benchmarkSource.bars) dateSet.add(b.date);
    const allDates = [...dateSet].sort();
    const calendar = allDates.slice(-Math.min(backtestDays, allDates.length));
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

  return {
    INITIAL_CAPITAL, FEES, RULES, DISCLAIMER,
    calcBuy, calcSell, roundTripCostPct,
    atrWilder, computeIndicators,
    evalTrend, evalTiming, evaluateEntry,
    stopPctFor, buildPricePlan, compareCandidates,
    normalizeSeries,
    backtestJellyPortfolio, buildNextDayPlan,
  };
});
