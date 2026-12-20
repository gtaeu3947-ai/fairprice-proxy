/**
 * FairPrice Terminal 차트 지표 계산 모듈
 *
 *  - sma(closes, n)                     단순이동평균
 *  - bollinger(closes, n, mult)         볼린저밴드 (중심선·상단·하단·표준편차)
 *  - ichimoku(bars)                     일목균형표 (전환 9 · 기준 26 · 선행스팬1/2 52 · 후행 26)
 *  - volumeProfile(bars, lo, hi, count) 가격대별 거래량 프로파일(매물대)
 *  - fibonacciRetracement(bars, startIdx, endIdx) 자동 피보나치 되돌림 (트레이딩뷰 스타일)
 *  - fibonacciExtension(bars, startIdx, endIdx)   자동 피보나치 확장 (트레이딩뷰 추세 기반 A→B→C 파동)
 *  - waveGuide(bars, startIdx, endIdx, currentPrice) 초보자용 파동 위치 한 줄 가이드 (자동 추정 · 참고용)
 *  - waveSignals(bars, startIdx, endIdx)  파동 매수(빨간 ▲)·매도(파란 ▼) 참고 화살표 마커 (참고용)
 *  - cci(bars, period)                  CCI(20) — Typical Price·SMA·Mean Deviation (+100 과매수 / -100 과매도)
 *  - obv(bars, signalPeriod)            OBV 누적 거래량 + 신호선 SMA(20)
 *  - rsi(bars, period)                  Wilder RSI(14) — 70 과매수 / 30 과매도
 *  - supertrend(bars, period, multiplier) ATR(Wilder) 기반 Supertrend(10, 3) + 추세 전환 매수/매도 신호
 *  - parabolicSar(bars, step, maxStep)    Wilder Parabolic SAR(0.02, 0.2) — 추세 전환 점
 *  - adx(bars, period)                  Wilder DMI/ADX(14) — 추세 세기(+DI · -DI)
 *  - macd(bars, fast, slow, signal)     EMA 기반 MACD(12, 26, 9) — MACD선 · 신호선 · 히스토그램
 *  - cmf(bars, period)                  Chaikin Money Flow(20) — 자금 유입(+)·유출(-)
 *  - williamsR(bars, period)            Williams %R(14) — -20 과매수 / -80 과매도
 *  - squeezeMomentum(bars, bbLen, bbMult, kcLen, kcMult) LazyBear Squeeze Momentum — BB vs KC 응축 + 모멘텀 선형회귀
 *  - vwap(bars, resetByDay)             거래량 가중 평균가 — 분봉은 날짜 바뀜마다 초기화(세션 VWAP), 일봉은 뷰포트 시작 기준
 *  - utBot(bars, keyValue, atrPeriod)   TradingView UT Bot Alerts — ATR 트레일링 스톱 + ▲ BUY / ▼ SELL 전환
 *
 * 모든 값은 실제 일봉(OHLCV) 배열에서만 계산한다. 데이터가 모자라면 null을 남기고
 * 임의 값으로 채우지 않는다. UMD로 감싸 브라우저(terminal.html)와 테스트(Node)가
 * 같은 함수를 쓴다.
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.FairPriceIndicators = mod;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }

  /** 단순이동평균 — i >= n-1 부터 값, 그 전은 null */
  function sma(closes, n) {
    const len = Array.isArray(closes) ? closes.length : 0;
    const out = new Array(len).fill(null);
    if (!(n > 0) || !len) return out;
    let sum = 0, cnt = 0;
    for (let i = 0; i < len; i++) {
      const v = num(closes[i]);
      if (v === null) { sum = 0; cnt = 0; continue; }
      sum += v; cnt++;
      if (cnt > n) { sum -= num(closes[i - n]); cnt = n; }
      if (cnt === n) out[i] = sum / n;
    }
    return out;
  }

  /**
   * 볼린저밴드 — 중심선 = SMA(n), 상단/하단 = 중심선 ± mult × 모표준편차(n)
   * 표준편차는 최근 n개 종가의 모집단 표준편차(÷n)다.
   */
  function bollinger(closes, n, mult) {
    n = n || 20;
    const k = (mult === undefined || mult === null) ? 2 : Number(mult);
    const len = Array.isArray(closes) ? closes.length : 0;
    const mid = sma(closes, n);
    const upper = new Array(len).fill(null);
    const lower = new Array(len).fill(null);
    const sd = new Array(len).fill(null);
    for (let i = n - 1; i < len; i++) {
      const m = mid[i];
      if (m === null) continue;
      let acc = 0, bad = false;
      for (let j = i - n + 1; j <= i; j++) {
        const v = num(closes[j]);
        if (v === null) { bad = true; break; }
        const d = v - m;
        acc += d * d;
      }
      if (bad) continue;
      const sigma = Math.sqrt(acc / n);
      sd[i] = sigma;
      upper[i] = m + k * sigma;
      lower[i] = m - k * sigma;
    }
    return { mid: mid, upper: upper, lower: lower, sd: sd };
  }

  /**
   * 일목균형표
   *   전환선(tenkan)  = (최근 9봉 최고가 + 최저가) / 2
   *   기준선(kijun)   = (최근 26봉 최고가 + 최저가) / 2
   *   선행스팬1(senkouA) = (전환선 + 기준선) / 2   — 계산 시점 i의 값을 26봉 뒤(i+26)에 표시
   *   선행스팬2(senkouB) = (최근 52봉 최고가 + 최저가) / 2 — 계산 시점 i의 값을 26봉 뒤(i+26)에 표시
   *   후행스팬(chikou)   = 종가[i]를 26봉 앞(i-26)에 표시 → 배열 index i에는 close[i+26]
   *   cloudA / cloudB   = 차트의 index i 위치에 실제로 그릴 구름 경계(계산값을 26봉 뒤로 민 것)
   */
  function ichimoku(bars, opts) {
    opts = opts || {};
    const nT = opts.tenkan || 9;
    const nK = opts.kijun || 26;
    const nB = opts.senkouB || 52;
    const shift = opts.shift || 26;
    const len = Array.isArray(bars) ? bars.length : 0;
    const tenkan = new Array(len).fill(null);
    const kijun = new Array(len).fill(null);
    const senkouA = new Array(len).fill(null);
    const senkouB = new Array(len).fill(null);
    const chikou = new Array(len).fill(null);
    const cloudA = new Array(len).fill(null);
    const cloudB = new Array(len).fill(null);
    if (!len) return { tenkan, kijun, senkouA, senkouB, chikou, cloudA, cloudB };

    function highLowMid(i, lenW) {
      if (i < lenW - 1) return null;
      let hi = -Infinity, lo = Infinity;
      for (let j = i - lenW + 1; j <= i; j++) {
        const b = bars[j] || {};
        const h = num(b.high), l = num(b.low);
        if (h === null || l === null) return null;
        if (h > hi) hi = h;
        if (l < lo) lo = l;
      }
      if (!isFinite(hi) || !isFinite(lo)) return null;
      return (hi + lo) / 2;
    }

    for (let i = 0; i < len; i++) {
      tenkan[i] = highLowMid(i, nT);
      kijun[i] = highLowMid(i, nK);
      if (tenkan[i] !== null && kijun[i] !== null) senkouA[i] = (tenkan[i] + kijun[i]) / 2;
      senkouB[i] = highLowMid(i, nB);
      if (i + shift < len) {
        const c = num(bars[i + shift].close);
        if (c !== null) chikou[i] = c;
      }
    }
    for (let i = shift; i < len; i++) {
      cloudA[i] = senkouA[i - shift];
      cloudB[i] = senkouB[i - shift];
    }
    return { tenkan, kijun, senkouA, senkouB, chikou, cloudA, cloudB };
  }

  /**
   * 가격대별 거래량 프로파일(매물대)
   *   [lo, hi] 구간을 count개 버킷으로 나누고, 각 봉의 거래량을 그 봉의 [low, high]
   *   가격 범위와 겹치는 버킷에 겹친 길이 비율만큼 나눠 담는다. 봉의 고가·저가가
   *   같으면 종가(없으면 시가)가 속한 버킷에 전부 담는다.
   *   반환: [{ lo, hi, vol }] × count
   */
  function volumeProfile(bars, lo, hi, count) {
    count = Math.max(1, Math.min(60, Math.floor(count || 12)));
    const out = [];
    const span = hi - lo;
    if (!(span > 0) || !Array.isArray(bars)) {
      for (let i = 0; i < count; i++) out.push({ lo: 0, hi: 0, vol: 0 });
      return out;
    }
    const step = span / count;
    for (let i = 0; i < count; i++) out.push({ lo: lo + step * i, hi: lo + step * (i + 1), vol: 0 });
    for (let bi = 0; bi < bars.length; bi++) {
      const b = bars[bi] || {};
      const v = num(b.volume);
      if (!(v > 0)) continue;
      let bLo = num(b.low), bHi = num(b.high);
      if (bLo === null || bHi === null) {
        const c = num(b.close !== undefined ? b.close : b.open);
        if (c === null) continue;
        bLo = c; bHi = c;
      }
      if (bHi < bLo) { const t = bLo; bLo = bHi; bHi = t; }
      // 가격 범위가 [lo, hi] 밖이면 가장자리 버킷에 붙인다.
      if (bHi < lo) { out[0].vol += v; continue; }
      if (bLo > hi) { out[count - 1].vol += v; continue; }
      bLo = Math.max(bLo, lo); bHi = Math.min(bHi, hi);
      let total = 0;
      const overlaps = new Array(count).fill(0);
      for (let k = 0; k < count; k++) {
        const o = Math.min(bHi, out[k].hi) - Math.max(bLo, out[k].lo);
        if (o > 0) { overlaps[k] = o; total += o; }
      }
      if (total > 0) {
        for (let k = 0; k < count; k++) if (overlaps[k] > 0) out[k].vol += v * (overlaps[k] / total);
      } else {
        // 겹침이 0인 경계(고가=저가)는 종가가 속한 버킷에 전부 담는다.
        const c = num(b.close !== undefined ? b.close : b.open);
        const p = c === null ? (bLo + bHi) / 2 : c;
        let k = Math.floor((p - lo) / step);
        if (k < 0) k = 0; if (k >= count) k = count - 1;
        out[k].vol += v;
      }
    }
    return out;
  }

  /**
   * 자동 피보나치 되돌림 (Auto Fib Retracement)
   *   bars[startIdx..endIdx] 구간의 실제 최고가(high)와 최저가(low)를 찾고,
   *   먼저 나온 극점 → 나중에 나온 극점 방향으로 추세를 판별한다.
   *     · 고점 → 저점 (하락 추세, trend:'down'): 저점에서 위로 되돌림  price = low + range × r
   *     · 저점 → 고점 (상승 추세, trend:'up')  : 고점에서 아래로 되돌림 price = high − range × r
   *   표준 트레이딩뷰 레벨 7개(0 · 0.236 · 0.382 · 0.5 · 0.618 · 0.786 · 1.0)를
   *   { ratio, label, price }로 반환한다.
   *   빈 구간·잘못된 인덱스·평탄 구간(고가 = 저가)처럼 되돌림을 그릴 수 없으면 null.
   *   최고가·최저가가 같은 봉에서 나오면(한 봉이 구간 전체를 감싼 경우) 종가 ≥ 시가면 상승,
   *   아니면 하락 추세로 판별한다.
   *   반환: { trend, high, low, highIdx, lowIdx, startIdx, endIdx, range, levels:[{ ratio, label, price }] }
   */
  var FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
  function fibLabel(r) {
    var pct = Math.round(r * 1000) / 10; // 0.236 → 23.6
    return (Math.round(pct) === pct ? String(pct) : pct.toFixed(1)) + '%';
  }
  function fibonacciRetracement(bars, startIdx, endIdx) {
    var len = Array.isArray(bars) ? bars.length : 0;
    if (!len) return null;
    var s = (startIdx === null || startIdx === undefined) ? 0 : Math.round(Number(startIdx));
    var e = (endIdx === null || endIdx === undefined) ? len - 1 : Math.round(Number(endIdx));
    if (!isFinite(s) || !isFinite(e)) return null;
    if (s < 0) s = 0;
    if (e > len - 1) e = len - 1;
    if (s > e) return null;
    var hi = -Infinity, lo = Infinity, hiIdx = -1, loIdx = -1;
    for (var i = s; i <= e; i++) {
      var b = bars[i] || {};
      var h = num(b.high), l = num(b.low);
      if (h === null || l === null) continue;
      if (h > hi) { hi = h; hiIdx = i; }
      if (l < lo) { lo = l; loIdx = i; }
    }
    if (hiIdx < 0 || loIdx < 0 || !isFinite(hi) || !isFinite(lo)) return null;
    var range = hi - lo;
    if (!(range > 0)) return null; // 평탄 구간 — 되돌림 없음
    var trend;
    if (hiIdx < loIdx) trend = 'down';      // 고점 먼저 → 저점으로 하락
    else if (loIdx < hiIdx) trend = 'up';   // 저점 먼저 → 고점으로 상승
    else {
      var cb = bars[hiIdx] || {};
      var c = num(cb.close), o = num(cb.open);
      trend = (c !== null && o !== null) ? (c >= o ? 'up' : 'down') : 'up';
    }
    var levels = FIB_RATIOS.map(function (r) {
      var price = trend === 'down' ? lo + range * r : hi - range * r;
      return { ratio: r, label: fibLabel(r), price: price };
    });
    return { trend: trend, high: hi, low: lo, highIdx: hiIdx, lowIdx: loIdx, startIdx: s, endIdx: e, range: range, levels: levels };
  }

  /**
   * 자동 피보나치 확장 (Auto Fib Extension — 트레이딩뷰 추세 기반)
   *   bars[startIdx..endIdx] 구간에서 A → B → C 3점 파동을 찾는다.
   *     · 주 추세(A→B): 구간의 절대 최고가(high)와 절대 최저가(low).
   *       - 상승(trend:'up'): 저점 A(lowIdx)가 고점 B(highIdx)보다 먼저 → B 이후
   *         구간(highIdx+1..end)에서 가장 낮은 지점을 되돌림 저점 C로 잡는다.
   *       - 하락(trend:'down'): 고점 A(highIdx)가 저점 B(lowIdx)보다 먼저 → B 이후
   *         구간(lowIdx+1..end)에서 가장 높은 지점을 반등 고점 C로 잡는다.
   *     · B가 구간 끝에 있어 이후 C가 없으면, 구간 끝 봉을 제외한 최근 스윙을 B로
   *       다시 잡아 C를 찾는다. 그래도 유효한 3점 파동이 없으면 null(억지선 금지).
   *   파동 크기 wave = |B − A|. 확장 목표가(트레이딩뷰 표준):
   *     · 상승: C + wave × r      · 하락: C − wave × r
   *   표준 레벨 1.0 · 1.272 · 1.618 · 2.0 · 2.618 → { ratio, label, price }
   *   반환: { trend, a:{idx,price}, b:{idx,price}, c:{idx,price}, wave, levels:[...], startIdx, endIdx }
   *   빈 구간·잘못된 인덱스·평탄 구간(고가 = 저가)·유효한 3점 파동이 없는 경우는 null.
   */
  var FIB_EXT_RATIOS = [1.0, 1.272, 1.618, 2.0, 2.618];
  function fibonacciExtension(bars, startIdx, endIdx) {
    var len = Array.isArray(bars) ? bars.length : 0;
    if (!len) return null;
    var s = (startIdx === null || startIdx === undefined) ? 0 : Math.round(Number(startIdx));
    var e = (endIdx === null || endIdx === undefined) ? len - 1 : Math.round(Number(endIdx));
    if (!isFinite(s) || !isFinite(e)) return null;
    if (s < 0) s = 0;
    if (e > len - 1) e = len - 1;
    if (s > e) return null;

    // 구간의 최고가·최저가와 그 위치 (같은 값이면 먼저 나온 봉 우선)
    function extreme(from, to) {
      if (from > to) return null;
      var hi = -Infinity, lo = Infinity, hiIdx = -1, loIdx = -1;
      for (var i = from; i <= to; i++) {
        var b = bars[i] || {};
        var h = num(b.high), l = num(b.low);
        if (h === null || l === null) continue;
        if (h > hi) { hi = h; hiIdx = i; }
        if (l < lo) { lo = l; loIdx = i; }
      }
      return (hiIdx < 0 || loIdx < 0) ? null : { hi: hi, lo: lo, hiIdx: hiIdx, loIdx: loIdx };
    }

    var ex = extreme(s, e);
    if (!ex) return null;
    if (!(ex.hi - ex.lo > 0)) return null; // 평탄 구간 — 확장 없음

    var trend;
    if (ex.loIdx < ex.hiIdx) trend = 'up';        // 저점 먼저 → 고점으로 상승
    else if (ex.hiIdx < ex.loIdx) trend = 'down'; // 고점 먼저 → 저점으로 하락
    else {
      // 한 봉이 구간 전체를 감싼 경우 — 되돌림과 같은 종가/시가 방향으로 추세를 정하고, C가 없으면 아래에서 null
      var cb = bars[ex.hiIdx] || {};
      var cc = num(cb.close), oo = num(cb.open);
      trend = (cc !== null && oo !== null) ? (cc >= oo ? 'up' : 'down') : 'up';
    }

    // B 이후 되돌림 극점: 상승이면 최저가, 하락이면 최고가
    function retracePoint(bI) {
      if (bI < s || bI >= e) return null;
      var p = trend === 'up' ? Infinity : -Infinity, idx = -1;
      for (var i = bI + 1; i <= e; i++) {
        var b = bars[i] || {};
        var v = num(trend === 'up' ? b.low : b.high);
        if (v === null) continue;
        if (trend === 'up' ? v < p : v > p) { p = v; idx = i; }
      }
      return idx < 0 ? null : { idx: idx, price: p };
    }

    var aIdx, bIdx, aPrice, bPrice, c = null;
    if (ex.loIdx !== ex.hiIdx) {
      aIdx = trend === 'up' ? ex.loIdx : ex.hiIdx;
      bIdx = trend === 'up' ? ex.hiIdx : ex.loIdx;
      aPrice = trend === 'up' ? ex.lo : ex.hi;
      bPrice = trend === 'up' ? ex.hi : ex.lo;
      c = retracePoint(bIdx);
    }
    if (!c) {
      // B가 구간 끝이거나 한 봉에 극점이 몰린 경우 — 구간 끝 봉을 제외한 최근 스윙을 B로 다시 잡는다
      var ex2 = extreme(s, e - 1);
      if (!ex2) return null;
      var b2 = trend === 'up' ? ex2.hiIdx : ex2.loIdx;
      var b2Price = trend === 'up' ? ex2.hi : ex2.lo;
      if (b2 >= e) return null;
      var before = extreme(s, b2 - 1);
      if (!before) return null;
      var a2Idx = trend === 'up' ? before.loIdx : before.hiIdx;
      var a2Price = trend === 'up' ? before.lo : before.hi;
      if (!(trend === 'up' ? a2Price < b2Price : a2Price > b2Price)) return null; // 방향이 맞는 파동이 아님
      c = retracePoint(b2);
      if (!c) return null;
      aIdx = a2Idx; bIdx = b2; aPrice = a2Price; bPrice = b2Price;
    }

    var wave = Math.abs(bPrice - aPrice);
    if (!(wave > 0)) return null;
    var dir = trend === 'up' ? 1 : -1;
    var levels = FIB_EXT_RATIOS.map(function (r) {
      var price = c.price + dir * wave * r;
      var lv = { ratio: r, label: fibLabel(r), price: price };
      // 하락 확장에서 목표가가 0 이하가 되는 레벨은 표시하지 않는다(invalid 표시 — 캔버스 라인·라벨·배지·범례 생략).
      if (!(price > 0)) lv.invalid = true;
      return lv;
    });
    return {
      trend: trend,
      a: { idx: aIdx, price: aPrice },
      b: { idx: bIdx, price: bPrice },
      c: { idx: c.idx, price: c.price },
      wave: wave,
      levels: levels,
      startIdx: s,
      endIdx: e
    };
  }

  /**
   * 초보자용 파동 위치 한 줄 가이드 (자동 파동 추정 · 참고용, 투자 권유 아님)
   *   같은 구간(startIdx..endIdx)의 피보나치 되돌림·확장을 이용해 현재가가 어느 파동 구간에
   *   가까운지 자동으로 추정한다. 현재가(currentPrice)를 생략하면 bars[endIdx].close를 쓴다.
   *
   *   상승 추세(trend:'up') — 되돌림 % = (고점 − 현재가) ÷ 구간폭 × 100
   *     · 확장 161.8% 이상 도달                → phase:'wave5',   tone:'warn'     과열·익절 참고(5파 후보)
   *     · 고점(B) 돌파 ~ 확장 161.8% 미만       → phase:'wave3',   tone:'info'     본 상승(3파 후보)
   *     · 되돌림 38.2~61.8% 구간(±5%p 근처)     → phase:'wave2',   tone:'good'     눌림목(2파 후보)
   *     · 되돌림 61.8% 초과 하락(바닥 A 근처)    → phase:'caution', tone:'warn'     지지 이탈 주의
   *     · 고점(B)~되돌림 38.2% 미만(얕은 조정)   → phase:'shallow', tone:'info'     얕은 조정(1~2파 초입)
   *   하락 추세(trend:'down') — 되돌림 % = (현재가 − 저점) ÷ 구간폭 × 100
   *     · 저점(B) 하향 이탈                     → phase:'down_ext',  tone:'warn'     하락 연장(C파 주의)
   *     · 반등이 되돌림 38.2~61.8% 구간(±5%p)   → phase:'rebound',   tone:'neutral'  하락 중 반등(조정 B파 후보)
   *     · 그 외                                → phase:'down_wait', tone:'neutral'  하락 조정 관찰
   *   확장(161.8%)이 계산되지 않는 구간(유효한 A→B→C 없음)은 되돌림만으로 판정하고,
   *   확장 161.8% 목표 없이 안내한다.
   *   반환: { trend, phase, tone, badge, title, message, refLabel, retracePct, price, high, low, ext1618 }
   *   빈 배열·잘못된 인덱스·평탄 구간(고가 = 저가)·현재가 없음 → null
   */
  var WAVE_NEAR_PCT = 5; // 38.2~61.8% 경계 "바로 근처"로 보는 되돌림 %p 여유
  function wavePct(v){ return Math.round(v * 10) / 10; }
  function waveFmt(v){
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var r = Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 100) / 100;
    var parts = String(r).split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
  }
  function waveGuide(bars, startIdx, endIdx, currentPrice) {
    var len = Array.isArray(bars) ? bars.length : 0;
    if (!len) return null;
    var fib = fibonacciRetracement(bars, startIdx, endIdx);
    if (!fib) return null;
    var e = (endIdx === null || endIdx === undefined) ? len - 1 : Math.round(Number(endIdx));
    if (!isFinite(e)) return null;
    if (e > len - 1) e = len - 1;
    if (e < fib.startIdx) return null;

    var price;
    if (currentPrice === null || currentPrice === undefined || currentPrice === '') {
      price = num((bars[e] || {}).close);
    } else {
      price = num(currentPrice);
    }
    if (price === null) return null;

    var high = fib.high, low = fib.low, range = fib.range;
    var up = fib.trend === 'up';
    var ret382 = up ? high - range * 0.382 : low + range * 0.382;
    var ret618 = up ? high - range * 0.618 : low + range * 0.618;
    // 확장 161.8% 목표 — 같은 구간의 A→B→C 파동이 잡힐 때만
    var ext = fibonacciExtension(bars, startIdx, endIdx);
    var ext1618 = null;
    if (ext && ext.trend === fib.trend && Array.isArray(ext.levels)) {
      for (var i = 0; i < ext.levels.length; i++) {
        if (Math.abs(ext.levels[i].ratio - 1.618) < 1e-9) { ext1618 = ext.levels[i].price; break; }
      }
    }

    var retracePct, phase, tone, badge, message, refLabel;
    if (up) {
      retracePct = wavePct((high - price) / range * 100);
      if (ext1618 !== null && price >= ext1618) {
        phase = 'wave5'; tone = 'warn';
        badge = '과열·익절 참고(5파 후보)';
        message = '확장 161.8% 이상 도달 · 신규 추격보다 분할 익절 참고';
        refLabel = '확장 161.8% ' + waveFmt(ext1618) + ' 도달 · 현재 ' + waveFmt(price);
      } else if (price > high) {
        phase = 'wave3'; tone = 'info';
        badge = '본 상승(3파 후보)';
        message = '직전 고점 돌파 흐름 · 확장 161.8% 목표가 참고';
        refLabel = '직전 고점 ' + waveFmt(high) + ' 돌파' + (ext1618 !== null ? ' · 목표 ' + waveFmt(ext1618) + '(161.8%)' : ' · 확장 목표 없음');
      } else if (retracePct < 38.2 - WAVE_NEAR_PCT) {
        phase = 'shallow'; tone = 'info';
        badge = '얕은 조정(1~2파 초입)';
        message = '38.2% 눌림목 전 구간 · 추격보다 눌림 대기 참고';
        refLabel = '38.2% ' + waveFmt(ret382) + ' · 고점 ' + waveFmt(high);
      } else if (retracePct <= 61.8 + WAVE_NEAR_PCT) {
        phase = 'wave2'; tone = 'good';
        badge = '눌림목(2파 후보)';
        message = '1파 상승의 38.2~61.8% 되돌림 구간 · 지지 확인 후 분할 관심';
        refLabel = '지지 ' + waveFmt(ret618) + '(61.8%) · 손절 ' + waveFmt(low) + '(A 저점) · 목표 ' +
          (ext1618 !== null ? waveFmt(ext1618) + '(161.8% 확장)' : '확장 없음');
      } else {
        phase = 'caution'; tone = 'warn';
        badge = '지지 이탈 주의';
        message = '되돌림 61.8% 하회 · 1파 저점 지지 여부 확인 필요';
        refLabel = '저점 A ' + waveFmt(low) + ' 지지 확인';
      }
    } else {
      retracePct = wavePct((price - low) / range * 100);
      if (price < low) {
        phase = 'down_ext'; tone = 'warn';
        badge = '하락 연장(C파 주의)';
        message = '저점 이탈 흐름 · 바닥 다짐 확인 후 접근 참고';
        refLabel = '저점 B ' + waveFmt(low) + ' 이탈 · 현재 ' + waveFmt(price);
      } else if (retracePct >= 38.2 - WAVE_NEAR_PCT && retracePct <= 61.8 + WAVE_NEAR_PCT) {
        phase = 'rebound'; tone = 'neutral';
        badge = '하락 중 반등(조정 B파 후보)';
        message = '되돌림 38.2~61.8% 저항 구간 · 추격 매수 주의';
        refLabel = '저항 ' + waveFmt(ret382) + '(38.2%) ~ ' + waveFmt(ret618) + '(61.8%) · 저점 ' + waveFmt(low);
      } else {
        phase = 'down_wait'; tone = 'neutral';
        badge = '하락 조정 관찰';
        message = '되돌림 저항·저점 지지 확인 전 관망 참고';
        refLabel = '저항 ' + waveFmt(ret382) + '~' + waveFmt(ret618) + ' · 저점 ' + waveFmt(low);
      }
    }

    return {
      trend: fib.trend, phase: phase, tone: tone, badge: badge, title: badge,
      message: message, refLabel: refLabel, retracePct: retracePct,
      price: price, high: high, low: low, ext1618: ext1618
    };
  }

  /**
   * 피보나치 파동 매수(빨간 ▲)·익절 매도(파란 ▼)·반등 저항·지지 이탈 참고 마커 (자동 파동 추정 · 참고용, 투자 권유 아님)
   *   같은 구간(startIdx..endIdx)의 fibonacciRetracement·fibonacciExtension 결과를 재사용해
   *   현재 보이는 구간 안의 대표 시점에 매수/매도 참고 마커를 뽑는다.
   *   kind 매핑(한국 증시 관례):
   *     · kind:'buy'     빨간 ▲ — 상승 추세의 2파·3파 매수
   *     · kind:'sell'    파란 ▼ — 상승 추세의 익절 매도(5파, 161.8% 확장 도달)에만 사용
   *     · kind:'resist'  주황/앰버 마름모 — 하락 추세의 기술적 반등 저항 (tag:'반등', label:'반등 저항')
   *     · kind:'invalid' 회색 마름모 — 2파 진입 뒤 지지(78.6% 되돌림) 이탈 (tag:'이탈', label:'지지 이탈')
   *
   *   파동 프레임 — 확장(A→B→C)이 잡히면 그 B·C를 쓰고(구간 끝 봉이 신고가/신저가면 확장이
   *   직전 스윙을 B로 다시 잡아 C를 찾는다), 확장이 없으면 되돌림의 고점/저점을 B로 쓴다.
   *   상승 추세(trend:'up'):
   *     · 2파 매수(tag:'2파'): B 고점 이후 저가가 되돌림 38.2~61.8%(±5%p) 밴드에 눌리고
   *       종가가 밴드 아래로 이탈하지 않은 첫 봉 (봉 저가에 빨간 ▲)
   *     · 2파 무효(tag:'이탈'): 2파 진입 봉 이후 3파 돌파 전에 종가가 78.6% 되돌림(A 저점 여유)을
   *       이탈하면 빨간 2파 매수 대신 kind:'invalid'로 바꾼다(이미 무너진 자리를 매수로 오인하지 않게)
   *     · 3파 매수(tag:'3파'): 2파 눌림 이후 종가가 직전 고점 B를 상향 돌파한 첫 봉 (빨간 ▲)
   *     · 5파 매도(tag:'5파'): 확장이 있을 때 고가/종가가 161.8% 이상 도달한 첫 봉 (파란 ▼)
   *     · 현재가 확장 161.8% 이상(wave5)이면 마지막 봉에도 매도(tag:'매도') — 같은 봉 중복 방지
   *   하락 추세(trend:'down'):
   *     · 반등 저항(tag:'반등'): 저점 B 이후 고가가 되돌림 38.2~61.8%(±5%p) 밴드에 닿은 첫 봉 (kind:'resist')
   *     · 하락 추세에서는 대표 반등 저항 1개만 둔다 — 저점 이탈이 크게 진행돼도 추가로 과밀하게 하지 않음
   *   과밀 방지: 최대 5개, 같은 kind는 최소 4봉 간격(WAVE_SIG_MIN_GAP). 간격 안에 겹치면
   *   우선순위가 높은 쪽(3파 돌파 > 2파, 5파 도달 > 현재/반등)을 남긴다.
   *   각 항목: { idx, time, price, kind:'buy'|'sell'|'resist'|'invalid', tag, label, reason }
   *   빈 배열·잘못된 인덱스·평탄 구간(고가=저가)처럼 유효하지 않은 구간은 [].
   */
  var WAVE_SIG_MIN_GAP = 4;   // 같은 kind 화살표 최소 간격(봉)
  var WAVE_SIG_ZONE_NEAR = 5; // 되돌림 38.2~61.8% 경계 ±5%p
  var WAVE_SIG_MAX = 5;
  function waveSignals(bars, startIdx, endIdx) {
    var len = Array.isArray(bars) ? bars.length : 0;
    if (!len) return [];
    var fib = fibonacciRetracement(bars, startIdx, endIdx);
    if (!fib) return [];
    var s = fib.startIdx, e = fib.endIdx;
    if (e <= s) return [];
    var ext = fibonacciExtension(bars, startIdx, endIdx);
    var extOk = !!(ext && ext.trend === fib.trend && Array.isArray(ext.levels) && ext.a && ext.b && ext.c);
    var up = fib.trend === 'up';
    var bIdx, bPrice, wave;
    if (extOk) { bIdx = ext.b.idx; bPrice = ext.b.price; wave = ext.wave; }
    else if (up) { bIdx = fib.highIdx; bPrice = fib.high; wave = fib.range; }
    else { bIdx = fib.lowIdx; bPrice = fib.low; wave = fib.range; }
    if (!(wave > 0) || !isFinite(bIdx) || bIdx < s || bIdx > e) return [];
    var eps = wave * 1e-9;
    var cands = [];
    function pushCand(i, kind, tag, label, price, reason, priority) {
      if (i < s || i > e || price === null || price === undefined || !isFinite(price)) return;
      var b = bars[i] || {};
      cands.push({ idx: i, time: (b.date === undefined ? null : b.date), price: price, kind: kind, tag: tag, label: label, reason: reason, priority: priority });
    }

    if (up) {
      // 2파 매수 — B 고점 이후 저가가 38.2~61.8%(±5%p) 되돌림 밴드에 눌리고 종가가 밴드 아래로 이탈하지 않은 첫 봉
      var zHi = bPrice - wave * (0.382 - WAVE_SIG_ZONE_NEAR / 100); // 밴드 위(얕은 쪽) 가격
      var zLo = bPrice - wave * (0.618 + WAVE_SIG_ZONE_NEAR / 100); // 밴드 아래(깊은 쪽) 가격
      var twoIdx = -1, twoLow = null;
      for (var i2 = bIdx + 1; i2 <= e; i2++) {
        var b2 = bars[i2] || {};
        var l2 = num(b2.low), c2 = num(b2.close);
        if (l2 === null) continue;
        if (l2 <= zHi + eps && (c2 === null || c2 >= zLo - eps)) {
          twoIdx = i2; twoLow = l2;
          break;
        }
      }
      // 2파 무효 — 2파 진입 봉 이후 3파 돌파 전에 종가가 78.6% 되돌림(A 저점 여유)을 이탈하면
      // 빨간 2파 매수 대신 kind:'invalid'(지지 이탈)로 바꾼다. 3파 돌파가 먼저 나오면 지지를 지킨 것이므로 2파 매수 유지.
      var twoInvalidClose = null;
      if (twoIdx >= 0) {
        var invLine = bPrice - wave * 0.786;
        var brkIdx = -1;
        for (var ib = twoIdx + 1; ib <= e; ib++) {
          var cb = num((bars[ib] || {}).close);
          if (cb !== null && cb > bPrice + eps) { brkIdx = ib; break; }
        }
        var invStop = brkIdx >= 0 ? brkIdx - 1 : e;
        for (var iv = twoIdx + 1; iv <= invStop; iv++) {
          var cv = num((bars[iv] || {}).close);
          if (cv !== null && cv < invLine - eps) { twoInvalidClose = cv; break; }
        }
        if (twoInvalidClose !== null) {
          pushCand(twoIdx, 'invalid', '이탈', '지지 이탈', twoLow,
            '2파 진입 뒤 종가 ' + waveFmt(twoInvalidClose) + ' · 78.6% ' + waveFmt(invLine) + ' 이탈 — 2파 지지 무효(매수 아님)', 1);
        } else {
          pushCand(twoIdx, 'buy', '2파', '2파', twoLow,
            '고점 ' + waveFmt(bPrice) + ' 이후 38.2~61.8% 되돌림 구간(' + waveFmt(zLo) + '~' + waveFmt(zHi) + ') 저가 진입 · 지지 참고', 1);
        }
      }
      // 3파 매수 — 2파 눌림 이후 종가가 직전 고점 B를 상향 돌파한 첫 봉 (2파가 무효면 3파 표시 없음)
      if (twoIdx < 0 || twoInvalidClose === null) {
        var bStart = (twoIdx >= 0 ? twoIdx + 1 : bIdx + 1);
        for (var i3 = bStart; i3 <= e; i3++) {
          var b3 = bars[i3] || {};
          var c3 = num(b3.close), l3 = num(b3.low);
          if (c3 === null) continue;
          if (c3 > bPrice + eps) {
            pushCand(i3, 'buy', '3파', '3파', l3 === null ? c3 : l3,
              '종가 ' + waveFmt(c3) + ' · 직전 고점 ' + waveFmt(bPrice) + ' 상향 돌파(3파 참고)', 2);
            break;
          }
        }
      }
      // 5파 매도 — 확장 161.8% 이상 도달(고가/종가) 첫 봉 + 현재가 wave5면 마지막 봉
      var ext1618 = null;
      if (extOk) {
        for (var li = 0; li < ext.levels.length; li++) {
          if (Math.abs(ext.levels[li].ratio - 1.618) < 1e-9) { ext1618 = ext.levels[li].price; break; }
        }
      }
      if (ext1618 !== null) {
        var fStart = Math.max(bIdx, ext.c.idx) + 1;
        var firstHitIdx = -1;
        for (var i5 = fStart; i5 <= e; i5++) {
          var b5 = bars[i5] || {};
          var h5 = num(b5.high), c5 = num(b5.close);
          if (h5 === null && c5 === null) continue;
          if ((h5 !== null && h5 >= ext1618 - eps) || (c5 !== null && c5 >= ext1618 - eps)) {
            firstHitIdx = i5;
            pushCand(i5, 'sell', '5파', '매도', h5 === null ? c5 : h5,
              '확장 161.8% ' + waveFmt(ext1618) + ' 도달 · 5파 과열/익절 참고', 2);
            break;
          }
        }
        var lastB = bars[e] || {};
        var lastC = num(lastB.close), lastH = num(lastB.high);
        if (lastC !== null && lastC >= ext1618 - eps && firstHitIdx !== e) {
          pushCand(e, 'sell', '매도', '매도', lastH === null ? lastC : lastH,
            '현재가 확장 161.8% ' + waveFmt(ext1618) + ' 이상 · 5파 구간(분할 익절 참고)', 1);
        }
      }
    } else {
      // 반등 저항 — 저점 B 이후 고가가 38.2~61.8%(±5%p) 반등 저항 밴드에 닿은 첫 봉 (kind:'resist', 대표 1개만)
      var dzLo = bPrice + wave * (0.382 - WAVE_SIG_ZONE_NEAR / 100); // 밴드 아래(저점 쪽) 가격
      var dzHi = bPrice + wave * (0.618 + WAVE_SIG_ZONE_NEAR / 100); // 밴드 위(고점 쪽) 가격
      for (var d1 = bIdx + 1; d1 <= e; d1++) {
        var bd = bars[d1] || {};
        var hd = num(bd.high), cd = num(bd.close);
        if (hd === null) continue;
        if (hd >= dzLo - eps && (cd === null || cd <= dzHi + eps)) {
          pushCand(d1, 'resist', '반등', '반등 저항', hd,
            '저점 ' + waveFmt(bPrice) + ' 이후 38.2~61.8% 반등 저항 구간(' + waveFmt(dzLo) + '~' + waveFmt(dzHi) + ') 고가 도달 · 추격 매수 주의', 1);
          break;   // 하락 추세는 대표 반등 저항 1개만 — 저점 이탈이 크게 진행돼도 추가로 과밀하게 하지 않음
        }
      }
    }

    // 과밀 방지 — 시간순 정렬 후 같은 kind는 최소 4봉 간격. 겹치면 우선순위 높은 쪽을 남긴다.
    cands.sort(function (a, b) { return a.idx - b.idx; });
    var kept = [];
    for (var ci = 0; ci < cands.length; ci++) {
      var c = cands[ci];
      var clash = false;
      for (var ki = 0; ki < kept.length; ki++) {
        if (kept[ki].kind !== c.kind) continue;
        if (Math.abs(c.idx - kept[ki].idx) < WAVE_SIG_MIN_GAP) {
          clash = true;
          if (c.priority > kept[ki].priority) kept[ki] = c;
          break;
        }
      }
      if (!clash) kept.push(c);
    }
    kept.sort(function (a, b) { return a.idx - b.idx; });
    if (kept.length > WAVE_SIG_MAX) kept = kept.slice(0, WAVE_SIG_MAX);
    return kept.map(function (c) {
      return { idx: c.idx, time: c.time, price: c.price, kind: c.kind, tag: c.tag, label: c.label, reason: c.reason };
    });
  }

  /**
   * CCI(Commodity Channel Index, 상품채널지수) — period 기본 20
   *   Typical Price TP = (고가 + 저가 + 종가) / 3
   *   SMA = 최근 period개 TP 단순평균, Mean Deviation = 최근 period개 |TP − SMA| 평균
   *   CCI = (TP − SMA) / (0.015 × Mean Deviation)
   *   +100 이상 과매수 · 0 기준선 · -100 이하 과매도. Mean Deviation이 0(평탄)이면 CCI = 0.
   *   반환: 배열(길이 bars.length) — 값이 모자라거나 고/저/종가가 없으면 null.
   */
  function cci(bars, period) {
    var p = (period === undefined || period === null) ? 20 : Math.round(Number(period));
    var len = Array.isArray(bars) ? bars.length : 0;
    var out = new Array(len).fill(null);
    if (!(p > 0) || len < p) return out;
    var tp = new Array(len).fill(null);
    for (var i = 0; i < len; i++) {
      var b = bars[i] || {};
      var h = num(b.high), l = num(b.low), c = num(b.close);
      if (h === null || l === null || c === null) continue;
      tp[i] = (h + l + c) / 3;
    }
    for (var k = p - 1; k < len; k++) {
      var sum = 0, ok = true;
      for (var j = k - p + 1; j <= k; j++) {
        if (tp[j] === null) { ok = false; break; }
        sum += tp[j];
      }
      if (!ok) continue;
      var m = sum / p, md = 0;
      for (var j2 = k - p + 1; j2 <= k; j2++) md += Math.abs(tp[j2] - m);
      md /= p;
      out[k] = md === 0 ? 0 : (tp[k] - m) / (0.015 * md);
    }
    return out;
  }

  /**
   * OBV(On-Balance Volume, 누적 거래량) — 종가가 오르면 +거래량, 내리면 −거래량, 같으면 변화 없음
   *   첫 봉의 OBV는 0에서 시작한다. 종가/거래량이 없는 봉은 null로 남기고 직전 종가 추적을 끊는다.
   *   신호선 signal = OBV의 단순이동평균(SMA, signalPeriod 기본 20) — 추세 확인용.
   *   반환: { obv:[...], signal:[...] } (각 길이 bars.length, 계산 불가 구간 null)
   */
  function obv(bars, signalPeriod) {
    var sp = (signalPeriod === undefined || signalPeriod === null) ? 20 : Math.round(Number(signalPeriod));
    var len = Array.isArray(bars) ? bars.length : 0;
    var obvArr = new Array(len).fill(null);
    if (!len) return { obv: obvArr, signal: [] };
    var acc = 0, prevClose = null;
    for (var i = 0; i < len; i++) {
      var b = bars[i] || {};
      var c = num(b.close), v = num(b.volume);
      if (c === null || v === null) { prevClose = null; continue; }
      if (prevClose === null) acc = 0;
      else if (c > prevClose) acc += v;
      else if (c < prevClose) acc -= v;
      obvArr[i] = acc;
      prevClose = c;
    }
    var signal = (sp > 0) ? sma(obvArr, sp) : new Array(len).fill(null);
    return { obv: obvArr, signal: signal };
  }

  /**
   * RSI(Relative Strength Index, 상대강도지수) — Wilder 방식, period 기본 14
   *   첫 period개 가격변화의 평균 상승폭/하락폭을 시드로, 이후
   *   avgGain = (이전 avgGain × (period−1) + gain) / period (avgLoss도 같음)
   *   RSI = 100 − 100 / (1 + avgGain/avgLoss). avgLoss가 0이면 100(둘 다 0이면 50).
   *   bars는 봉 객체 배열({ close }) 또는 종가 숫자 배열 모두 허용.
   *   반환: 배열(길이 bars.length, 워밍업 null) — 첫 값은 index period.
   */
  function closeNum(v) {
    if (v && typeof v === 'object') return num(v.close);
    return num(v);
  }
  function rsi(bars, period) {
    var p = (period === undefined || period === null) ? 14 : Math.round(Number(period));
    var len = Array.isArray(bars) ? bars.length : 0;
    var out = new Array(len).fill(null);
    if (!(p > 0) || len < p + 1) return out;
    var avgGain = 0, avgLoss = 0, count = 0, prev = null;
    function val() {
      if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
      return 100 - 100 / (1 + avgGain / avgLoss);
    }
    for (var i = 0; i < len; i++) {
      var c = closeNum(bars[i]);
      if (c === null) { prev = null; avgGain = 0; avgLoss = 0; count = 0; continue; }
      if (prev === null) { prev = c; continue; }
      var ch = c - prev; prev = c;
      var gain = ch > 0 ? ch : 0, loss = ch < 0 ? -ch : 0;
      if (count < p) {
        avgGain += gain; avgLoss += loss; count++;
        if (count === p) { avgGain /= p; avgLoss /= p; out[i] = val(); }
      } else {
        avgGain = (avgGain * (p - 1) + gain) / p;
        avgLoss = (avgLoss * (p - 1) + loss) / p;
        out[i] = val();
      }
    }
    return out;
  }

  /**
   * 슈퍼트렌드(Supertrend, 10, 3) — ATR(Wilder) 기반 추세 추종 지표
   *   TR = max(고−저, |고−전일종|, |저−전일종|), ATR = Wilder 평균(period 기본 10)
   *   기본 상단 = (고+저)/2 + mult×ATR, 기본 하단 = (고+저)/2 − mult×ATR
   *   최종 상단 = (기본 상단 < 이전 최종 상단 || 이전 종가 > 이전 최종 상단) ? 기본 상단 : 이전 최종 상단
   *   최종 하단 = (기본 하단 > 이전 최종 하단 || 이전 종가 < 이전 최종 하단) ? 기본 하단 : 이전 최종 하단
   *   상승 추세: 종가 ≥ 최종 하단 유지 → 선 = 최종 하단 / 종가 < 최종 하단이면 하락 전환(매도)
   *   하락 추세: 종가 ≤ 최종 상단 유지 → 선 = 최종 상단 / 종가 > 최종 상단이면 상승 전환(매수)
   *   첫 유효 봉은 종가 ≥ (고+저)/2 이면 상승, 아니면 하락으로 시작한다.
   *   반환: { line:[...], dir:[...], signals:[{ idx, time, price, side:'buy'|'sell' }] }
   *     line[i] = 슈퍼트렌드 선 값(워밍업 null), dir[i] = 1(상승) | -1(하락) | null
   *     signals = 추세가 바뀐 봉의 전환 신호(상승 전환 buy · 하락 전환 sell)
   */
  function supertrend(bars, period, multiplier) {
    var p = (period === undefined || period === null) ? 10 : Math.round(Number(period));
    var mult = (multiplier === undefined || multiplier === null) ? 3 : Number(multiplier);
    var len = Array.isArray(bars) ? bars.length : 0;
    var line = new Array(len).fill(null);
    var dir = new Array(len).fill(null);
    var signals = [];
    if (!(p > 0) || !isFinite(mult) || !len) return { line: line, dir: dir, signals: signals };

    // TR — 데이터 구멍이 있으면 그 지점에서 초기화한다.
    var tr = new Array(len).fill(null);
    var prevClose = null;
    for (var i = 0; i < len; i++) {
      var b = bars[i] || {};
      var h = num(b.high), l = num(b.low), c = num(b.close);
      if (h === null || l === null || c === null) { prevClose = null; continue; }
      if (prevClose === null) tr[i] = h - l;
      else tr[i] = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
      prevClose = c;
    }
    // ATR — Wilder 평균 (첫 p개 TR은 단순평균으로 시드)
    var atr = new Array(len).fill(null);
    var cnt = 0, sum = 0, atrPrev = null;
    for (var k = 0; k < len; k++) {
      if (tr[k] === null) { cnt = 0; sum = 0; atrPrev = null; continue; }
      if (atrPrev === null) {
        sum += tr[k]; cnt++;
        if (cnt === p) { atrPrev = sum / p; atr[k] = atrPrev; }
      } else {
        atrPrev = (atrPrev * (p - 1) + tr[k]) / p;
        atr[k] = atrPrev;
      }
    }
    var prevFUp = null, prevFLo = null, prevDir = null, prevC = null;
    for (var j = 0; j < len; j++) {
      if (atr[j] === null) continue;
      var bj = bars[j] || {};
      var hj = num(bj.high), lj = num(bj.low), cj = num(bj.close);
      var hl2 = (hj + lj) / 2;
      var basicUp = hl2 + mult * atr[j];
      var basicLo = hl2 - mult * atr[j];
      var fUp, fLo;
      if (prevFUp === null) { fUp = basicUp; fLo = basicLo; }
      else {
        fUp = (basicUp < prevFUp || prevC > prevFUp) ? basicUp : prevFUp;
        fLo = (basicLo > prevFLo || prevC < prevFLo) ? basicLo : prevFLo;
      }
      var trend;
      if (prevDir === null) trend = cj >= hl2 ? 1 : -1;
      else if (prevDir === 1) trend = cj < fLo ? -1 : 1;
      else trend = cj > fUp ? 1 : -1;
      line[j] = trend === 1 ? fLo : fUp;
      dir[j] = trend;
      if (prevDir !== null && trend !== prevDir) {
        signals.push({ idx: j, time: (bj.date === undefined ? null : bj.date), price: cj, side: trend === 1 ? 'buy' : 'sell' });
      }
      prevFUp = fUp; prevFLo = fLo; prevDir = trend; prevC = cj;
    }
    return { line: line, dir: dir, signals: signals };
  }

  /**
   * Parabolic SAR (Wilder, 0.02 / 0.2) — 추세 추종 손절·전환 점
   *   첫 두 유효 봉의 종가 방향으로 초기 추세를 정한다(종가가 없으면 두 봉의 중간값 비교).
   *   · 상승(dir=1): SAR은 직전 1~2봉 저가 아래로 제한, 고가가 EP를 넘으면 EP·AF 갱신
   *     저가가 SAR 아래로 내려가면 하락 전환(dir=-1, 새 SAR = 직전 EP, EP = 이 봉 저가, AF 초기화)
   *   · 하락(dir=-1): SAR은 직전 1~2봉 고가 위로 제한, 저가가 EP를 넘으면 EP·AF 갱신
   *     고가가 SAR 위로 올라가면 상승 전환(dir=1, 새 SAR = 직전 EP, EP = 이 봉 고가, AF 초기화)
   *   AF = min(maxStep, AF + step). 고가·저가가 없는 봉은 null을 남기고 그 지점에서 추세 상태를 끊는다.
   *   반환: { sar: (number|null)[], dir: (1|-1|null)[] } (길이 bars.length)
   */
  function parabolicSar(bars, step, maxStep) {
    var st = (step === undefined || step === null) ? 0.02 : Number(step);
    var mx = (maxStep === undefined || maxStep === null) ? 0.2 : Number(maxStep);
    if (!(st > 0) || !isFinite(st)) st = 0.02;
    if (!(mx > 0) || !isFinite(mx)) mx = 0.2;
    if (mx < st) mx = st;
    var len = Array.isArray(bars) ? bars.length : 0;
    var sar = new Array(len).fill(null);
    var dir = new Array(len).fill(null);
    if (len < 2) return { sar: sar, dir: dir };
    function hl(b) {
      var b0 = b || {};
      var h = num(b0.high), l = num(b0.low);
      if (h === null || l === null) return null;
      return { h: h, l: l, c: num(b0.close) };
    }
    // 유효한 고가·저가 봉의 연속 구간으로 나눠 계산한다 (결측 봉은 null)
    var segs = [], curSeg = [];
    for (var i = 0; i < len; i++) {
      var v = hl(bars[i]);
      if (v) curSeg.push({ i: i, h: v.h, l: v.l, c: v.c });
      else { if (curSeg.length) segs.push(curSeg); curSeg = []; }
    }
    if (curSeg.length) segs.push(curSeg);
    segs.forEach(function (seg) {
      if (seg.length < 2) return;
      var s0 = seg[0], s1 = seg[1];
      var up = (s0.c !== null && s1.c !== null) ? (s1.c >= s0.c) : ((s1.h + s1.l) >= (s0.h + s0.l));
      var trend = up ? 1 : -1;
      var af = st;
      var ep = trend === 1 ? s0.h : s0.l;
      var cur = trend === 1 ? s0.l : s0.h;
      sar[s0.i] = cur; dir[s0.i] = trend;
      for (var k = 1; k < seg.length; k++) {
        var b = seg[k];
        cur = cur + af * (ep - cur);
        var pb = seg[k - 1];
        if (trend === 1) {
          cur = Math.min(cur, pb.l);
          if (k >= 2) cur = Math.min(cur, seg[k - 2].l);
          if (b.l < cur) { trend = -1; cur = ep; ep = b.l; af = st; }
          else if (b.h > ep) { ep = b.h; af = Math.min(mx, af + st); }
        } else {
          cur = Math.max(cur, pb.h);
          if (k >= 2) cur = Math.max(cur, seg[k - 2].h);
          if (b.h > cur) { trend = 1; cur = ep; ep = b.h; af = st; }
          else if (b.l < ep) { ep = b.l; af = Math.min(mx, af + st); }
        }
        sar[b.i] = cur; dir[b.i] = trend;
      }
    });
    return { sar: sar, dir: dir };
  }

  /**
   * ADX / DMI (Wilder, period 기본 14) — 추세의 세기와 방향
   *   +DM = 고가 상승분(하락분보다 크고 0 초과일 때) · -DM = 저가 하락분(상승분보다 크고 0 초과일 때)
   *   TR = max(고−저, |고−전일종|, |저−전일종|)
   *   Wilder 평활: 첫 period개는 합계 시드, 이후 sm = sm − sm/period + 당일값
   *   +DI = 100 × sm(+DM) / sm(TR), -DI = 100 × sm(-DM) / sm(TR)
   *   DX = 100 × |+DI − -DI| / (+DI + -DI) (합이 0이면 0)
   *   ADX = 첫 period개 DX의 단순평균 → 이후 Wilder 평활 (ADX = (이전 ADX×(p−1) + DX) / p)
   *   반환: { adx, plusDI, minusDI } (각 길이 bars.length, 워밍업 null — ADX 첫 값은 index 2·period−1)
   */
  function adx(bars, period) {
    var p = (period === undefined || period === null) ? 14 : Math.round(Number(period));
    var len = Array.isArray(bars) ? bars.length : 0;
    var adxArr = new Array(len).fill(null);
    var plusDI = new Array(len).fill(null);
    var minusDI = new Array(len).fill(null);
    if (!(p > 0) || len < 2 * p) return { adx: adxArr, plusDI: plusDI, minusDI: minusDI };
    var tr = new Array(len).fill(null), pdm = new Array(len).fill(null), mdm = new Array(len).fill(null);
    var prevH = null, prevL = null, prevC = null;
    for (var i = 0; i < len; i++) {
      var b = bars[i] || {};
      var h = num(b.high), l = num(b.low), c = num(b.close);
      if (h === null || l === null) { prevH = null; prevL = null; prevC = null; continue; }
      if (prevH !== null) {
        var upMove = h - prevH, downMove = prevL - l;
        pdm[i] = (upMove > downMove && upMove > 0) ? upMove : 0;
        mdm[i] = (downMove > upMove && downMove > 0) ? downMove : 0;
        tr[i] = (prevC === null) ? (h - l) : Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
      }
      prevH = h; prevL = l; prevC = c;
    }
    var cnt = 0, sumTr = 0, sumP = 0, sumM = 0;
    var smTr = null, smP = 0, smM = 0;
    var dxCount = 0, dxSum = 0, adxPrev = null;
    for (var k = 0; k < len; k++) {
      if (tr[k] === null) { cnt = 0; sumTr = 0; sumP = 0; sumM = 0; smTr = null; smP = 0; smM = 0; dxCount = 0; dxSum = 0; adxPrev = null; continue; }
      if (smTr === null) {
        sumTr += tr[k]; sumP += pdm[k]; sumM += mdm[k]; cnt++;
        if (cnt < p) continue;
        smTr = sumTr; smP = sumP; smM = sumM;
      } else {
        smTr = smTr - smTr / p + tr[k];
        smP = smP - smP / p + pdm[k];
        smM = smM - smM / p + mdm[k];
      }
      var pDi = smTr > 0 ? 100 * smP / smTr : 0;
      var mDi = smTr > 0 ? 100 * smM / smTr : 0;
      plusDI[k] = pDi; minusDI[k] = mDi;
      var dSum = pDi + mDi;
      var dx = dSum > 0 ? 100 * Math.abs(pDi - mDi) / dSum : 0;
      if (adxPrev === null) {
        dxCount++; dxSum += dx;
        if (dxCount === p) { adxPrev = dxSum / p; adxArr[k] = adxPrev; }
      } else {
        adxPrev = (adxPrev * (p - 1) + dx) / p;
        adxArr[k] = adxPrev;
      }
    }
    return { adx: adxArr, plusDI: plusDI, minusDI: minusDI };
  }

  /** EMA(지수이동평균) — 첫 n개 단순평균 시드, 이후 EMA = 이전 + (값 − 이전) × 2/(n+1). 결측은 워밍업 재시작 */
  function emaSeries(vals, n) {
    var len = Array.isArray(vals) ? vals.length : 0;
    var out = new Array(len).fill(null);
    if (!(n > 0) || len < n) return out;
    var sum = 0, cnt = 0, prev = null;
    for (var i = 0; i < len; i++) {
      var v = vals[i];
      if (v === null || v === undefined || !isFinite(v)) { sum = 0; cnt = 0; prev = null; continue; }
      if (prev === null) {
        sum += v; cnt++;
        if (cnt === n) { prev = sum / n; out[i] = prev; }
      } else {
        prev = prev + (v - prev) * (2 / (n + 1));
        out[i] = prev;
      }
    }
    return out;
  }

  /**
   * MACD (fast 12 · slow 26 · signal 9) — 표준 EMA 기반
   *   MACD = EMA(종가, fast) − EMA(종가, slow), Signal = EMA(MACD, signal), Hist = MACD − Signal
   *   EMA는 첫 n개 단순평균으로 시드한다. bars는 봉 객체 배열({ close }) 또는 종가 숫자 배열 모두 허용.
   *   반환: { macd, signal, hist } (각 길이 bars.length, 워밍업 null)
   */
  function macd(bars, fast, slow, signal) {
    var f = (fast === undefined || fast === null) ? 12 : Math.round(Number(fast));
    var s = (slow === undefined || slow === null) ? 26 : Math.round(Number(slow));
    var g = (signal === undefined || signal === null) ? 9 : Math.round(Number(signal));
    var len = Array.isArray(bars) ? bars.length : 0;
    var m = new Array(len).fill(null);
    var sig = new Array(len).fill(null);
    var hist = new Array(len).fill(null);
    if (!(f > 0) || !(s > 0) || !(g > 0) || len < Math.max(f, s) + g - 1) return { macd: m, signal: sig, hist: hist };
    var closes = new Array(len);
    for (var i = 0; i < len; i++) closes[i] = closeNum(bars[i]);
    var ef = emaSeries(closes, f), es = emaSeries(closes, s);
    for (var k = 0; k < len; k++) {
      if (ef[k] !== null && es[k] !== null) m[k] = ef[k] - es[k];
    }
    sig = emaSeries(m, g);
    for (var j = 0; j < len; j++) {
      if (m[j] !== null && sig[j] !== null) hist[j] = m[j] - sig[j];
    }
    return { macd: m, signal: sig, hist: hist };
  }

  /**
   * Chaikin Money Flow (period 기본 20)
   *   MFM = ((종가−저가) − (고가−종가)) / (고가−저가)   (고가 === 저가이면 0)
   *   MFV = MFM × 거래량
   *   CMF = 기간 합계(MFV) / 기간 합계(거래량)   (거래량 합이 0이면 0)
   *   반환: 배열(길이 bars.length, 워밍업 null) — 값 범위 −1 ~ +1 (양수 매집 / 음수 분산)
   */
  function cmf(bars, period) {
    var p = (period === undefined || period === null) ? 20 : Math.round(Number(period));
    var len = Array.isArray(bars) ? bars.length : 0;
    var out = new Array(len).fill(null);
    if (!(p > 0) || len < p) return out;
    var mfv = new Array(len).fill(null), vol = new Array(len).fill(null);
    for (var i = 0; i < len; i++) {
      var b = bars[i] || {};
      var h = num(b.high), l = num(b.low), c = num(b.close), v = num(b.volume);
      if (h === null || l === null || c === null || v === null) continue;
      var mfm = (h === l) ? 0 : ((c - l) - (h - c)) / (h - l);
      mfv[i] = mfm * v; vol[i] = v;
    }
    var sumM = 0, sumV = 0, cnt = 0;
    for (var k = 0; k < len; k++) {
      if (mfv[k] === null) { sumM = 0; sumV = 0; cnt = 0; continue; }
      sumM += mfv[k]; sumV += vol[k]; cnt++;
      if (cnt > p) { sumM -= mfv[k - p]; sumV -= vol[k - p]; cnt = p; }
      if (cnt === p) out[k] = sumV > 0 ? sumM / sumV : 0;
    }
    return out;
  }

  /**
   * Williams %R (period 기본 14)
   *   %R = (HH − 종가) / (HH − LL) × −100, HH = 최근 period봉 최고가, LL = 최근 period봉 최저가
   *   -20 과매수 / -50 중간 / -80 과매도. 고가 === 저가(평탄 구간)이면 -50(중립).
   *   반환: 배열(길이 bars.length, 워밍업 null) — 값 범위 −100 ~ 0
   */
  function williamsR(bars, period) {
    var p = (period === undefined || period === null) ? 14 : Math.round(Number(period));
    var len = Array.isArray(bars) ? bars.length : 0;
    var out = new Array(len).fill(null);
    if (!(p > 0) || len < p) return out;
    for (var k = p - 1; k < len; k++) {
      var hh = -Infinity, ll = Infinity, ok = true, close = null;
      for (var j = k - p + 1; j <= k; j++) {
        var b = bars[j] || {};
        var h = num(b.high), l = num(b.low), c = num(b.close);
        if (h === null || l === null || c === null) { ok = false; break; }
        if (h > hh) hh = h;
        if (l < ll) ll = l;
        close = c;
      }
      if (!ok) continue;
      out[k] = (hh === ll) ? -50 : ((hh - close) / (hh - ll)) * -100;
    }
    return out;
  }

  /**
   * 거래량 가중 평균가(VWAP)
   *   Typical Price = (고가 + 저가 + 종가) / 3
   *   VWAP = cum(TP × 거래량) / cum(거래량)
   *   resetByDay=true  — date의 'YYYY-MM-DD'가 바뀔 때마다 누적을 초기화(분봉 세션 VWAP)
   *   resetByDay=false — 첫 봉부터 누적(일봉은 화면이 뷰포트 구간만 잘라 넘겨 Anchored VWAP로 쓴다)
   *   반환: 배열(길이 bars.length, 워밍업·결측 null)
   */
  function vwap(bars, resetByDay) {
    var list = Array.isArray(bars) ? bars : [];
    var len = list.length;
    var out = new Array(len).fill(null);
    var reset = !!resetByDay;
    var cumPV = 0, cumV = 0, curDay = null;
    for (var i = 0; i < len; i++) {
      var b = list[i] || {};
      var day = (typeof b.date === 'string' && b.date.length >= 10) ? b.date.slice(0, 10) : '';
      if (reset && day !== curDay) { curDay = day; cumPV = 0; cumV = 0; }
      var h = num(b.high), l = num(b.low), c = num(b.close), v = num(b.volume);
      if (h === null || l === null || c === null || v === null || v < 0) continue;
      var tp = (h + l + c) / 3;
      cumPV += tp * v;
      cumV += v;
      if (cumV > 0) out[i] = cumPV / cumV;
    }
    return out;
  }

  /** 최소제곱 선형회귀 — arr[endIdx-n+1..endIdx] 구간의 x=0..n-1 추세선에서 x=n-1(마지막) 값 */
  function linregEnd(arr, endIdx, n) {
    var sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
    for (var x = 0; x < n; x++) {
      var y = arr[endIdx - n + 1 + x];
      if (y === null || y === undefined || !isFinite(y)) return null;
      sumX += x; sumY += y; sumXY += x * y; sumXX += x * x;
    }
    var denom = n * sumXX - sumX * sumX;
    var slope = denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;
    var intercept = (sumY - slope * sumX) / n;
    return intercept + slope * (n - 1);
  }

  /**
   * Squeeze Momentum (LazyBear 표준)
   *   Bollinger Bands  = SMA(bbLen) ± bbMult × 모표준편차(bbLen)
   *   Keltner Channel  = SMA(kcLen) ± kcMult × ATR(kcLen)   (ATR = TR의 kcLen 단순평균)
   *   sqzOn  = BB가 KC 안쪽 (bbLower > kcLower && bbUpper < kcUpper)
   *   sqzOff = BB가 KC 바깥 (bbLower < kcLower && bbUpper > kcUpper)
   *   noSqz  = 둘 다 아님
   *   val    = close − avg( avg(HH(kcLen), LL(kcLen)), SMA(bbLen) ) 의 선형회귀(kcLen) 끝값
   *   color  = 'lime'(양수·상승 가속) | 'green'(양수·상승 둔화) | 'red'(음수·하락 가속) | 'maroon'(음수·하락 둔화)
   *   전환 타점 플래그(봉별 boolean):
   *     turnUp1     = 직전 봉 red(하락 가속) → 현재 봉 maroon(하락 둔화) — 진한 파랑 → 연한 하늘색 전환 첫 봉(1차 선취매). 연속 maroon 중 첫 봉만 true
   *     zeroCrossUp = 직전 봉 val <= 0 → 현재 봉 val > 0 (0선 상향 돌파, 2차 확인)
   *     fireUp      = 직전 봉 sqzOn → 현재 봉 sqzOff 이면서 val > 0 또는 color === 'lime' (응축 해제 상방 발산)
   *   반환: { val[], sqzOn[], sqzOff[], noSqz[], color[], turnUp1[], zeroCrossUp[], fireUp[] } — 봉별 배열, 워밍업 null/false
   */
  function squeezeMomentum(bars, bbLen, bbMult, kcLen, kcMult) {
    var list = Array.isArray(bars) ? bars : [];
    var len = list.length;
    var nBB = (bbLen === undefined || bbLen === null) ? 20 : Math.round(Number(bbLen));
    var nKC = (kcLen === undefined || kcLen === null) ? 20 : Math.round(Number(kcLen));
    var mBB = (bbMult === undefined || bbMult === null) ? 2 : Number(bbMult);
    var mKC = (kcMult === undefined || kcMult === null) ? 1.5 : Number(kcMult);
    var out = {
      val: new Array(len).fill(null),
      sqzOn: new Array(len).fill(false),
      sqzOff: new Array(len).fill(false),
      noSqz: new Array(len).fill(false),
      color: new Array(len).fill(null),
      turnUp1: new Array(len).fill(false),
      zeroCrossUp: new Array(len).fill(false),
      fireUp: new Array(len).fill(false)
    };
    if (!(nBB > 0) || !(nKC > 0) || len < Math.max(nBB, nKC)) return out;
    var closes = list.map(function (b) { return b ? num(b.close) : null; });
    var smaBB = sma(closes, nBB);
    var smaKC = sma(closes, nKC);
    /* TR — 첫 봉·이전 종가 결측은 고가−저가 */
    var tr = new Array(len).fill(null);
    for (var i = 0; i < len; i++) {
      var b = list[i] || {};
      var h = num(b.high), l = num(b.low), c = num(b.close);
      if (h === null || l === null || c === null) continue;
      if (i === 0 || closes[i - 1] === null) { tr[i] = h - l; continue; }
      var pc = closes[i - 1];
      tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
    /* ATR(단순평균) — Keltner Channel 폭 */
    var atr = new Array(len).fill(null);
    for (var a = nKC - 1; a < len; a++) {
      var sum = 0, ok = true;
      for (var j = a - nKC + 1; j <= a; j++) {
        if (tr[j] === null) { ok = false; break; }
        sum += tr[j];
      }
      if (ok) atr[a] = sum / nKC;
    }
    /* Bollinger Bands */
    var upperBB = new Array(len).fill(null), lowerBB = new Array(len).fill(null);
    for (var u = nBB - 1; u < len; u++) {
      var mid = smaBB[u];
      if (mid === null) continue;
      var acc = 0, bad = false;
      for (var k = u - nBB + 1; k <= u; k++) {
        if (closes[k] === null) { bad = true; break; }
        var d = closes[k] - mid;
        acc += d * d;
      }
      if (bad) continue;
      var sd = Math.sqrt(acc / nBB);
      upperBB[u] = mid + mBB * sd;
      lowerBB[u] = mid - mBB * sd;
    }
    /* Keltner Channel */
    var upperKC = new Array(len).fill(null), lowerKC = new Array(len).fill(null);
    for (var w = nKC - 1; w < len; w++) {
      if (smaKC[w] === null || atr[w] === null) continue;
      upperKC[w] = smaKC[w] + mKC * atr[w];
      lowerKC[w] = smaKC[w] - mKC * atr[w];
    }
    /* 스퀴즈 상태 — BB가 KC 안쪽이면 응축 ON */
    for (var q = Math.max(nBB, nKC) - 1; q < len; q++) {
      if (upperBB[q] === null || lowerBB[q] === null || upperKC[q] === null || lowerKC[q] === null) continue;
      var on = lowerBB[q] > lowerKC[q] && upperBB[q] < upperKC[q];
      var off = lowerBB[q] < lowerKC[q] && upperBB[q] > upperKC[q];
      out.sqzOn[q] = on;
      out.sqzOff[q] = off;
      out.noSqz[q] = !on && !off;
    }
    /* 모멘텀 입력 m = close − avg( avg(HH, LL), SMA ) → 선형회귀(kcLen) 끝값 */
    var m = new Array(len).fill(null);
    for (var r = nKC - 1; r < len; r++) {
      if (closes[r] === null || smaBB[r] === null) continue;
      var hh = -Infinity, ll = Infinity, okHH = true;
      for (var x2 = r - nKC + 1; x2 <= r; x2++) {
        var xb = list[x2] || {};
        var xh = num(xb.high), xl = num(xb.low);
        if (xh === null || xl === null) { okHH = false; break; }
        if (xh > hh) hh = xh;
        if (xl < ll) ll = xl;
      }
      if (!okHH) continue;
      m[r] = closes[r] - (((hh + ll) / 2) + smaBB[r]) / 2;
    }
    for (var idx = nKC - 1; idx < len; idx++) {
      var val = linregEnd(m, idx, nKC);
      if (val === null) continue;
      out.val[idx] = val;
      var prev = idx > 0 && out.val[idx - 1] !== null ? out.val[idx - 1] : val;
      if (val >= 0) out.color[idx] = val > prev ? 'lime' : 'green';
      else out.color[idx] = val < prev ? 'red' : 'maroon';
    }
    /* 전환 타점 — 직전 봉 대비 상태가 바뀐 첫 봉에만 true */
    for (var t = 1; t < len; t++) {
      var tv = out.val[t], pv = out.val[t - 1];
      if (tv === null || pv === null) continue;
      if (out.color[t - 1] === 'red' && out.color[t] === 'maroon') out.turnUp1[t] = true;
      if (pv <= 0 && tv > 0) out.zeroCrossUp[t] = true;
      if (out.sqzOn[t - 1] && out.sqzOff[t] && (tv > 0 || out.color[t] === 'lime')) out.fireUp[t] = true;
    }
    return out;
  }

  /**
   * UT Bot Alerts (TradingView · QuantNomad 표준)
   *   xATR = Wilder ATR(atrPeriod) 구간이동평균, nLoss = keyValue × xATR
   *   xATRTrailingStop — 직전 스톱 위/아래에 따라 max·min·±nLoss 상태 머신
   *   pos — 종가가 스톱을 상향 돌파하면 1(롱), 하향 돌파하면 −1(숏)
   *   buy  = 종가 > 스톱 && crossover(종가, 스톱)   (빨간 ▲ UT)
   *   sell = 종가 < 스톱 && crossover(스톱, 종가)   (파란 ▼ UT)
   *   반환: { stop[], pos[], signals:[{ idx, time, price, side:'buy'|'sell' }] }
   */
  function utBot(bars, keyValue, atrPeriod) {
    var list = Array.isArray(bars) ? bars : [];
    var len = list.length;
    var kv = (keyValue === undefined || keyValue === null) ? 1 : Number(keyValue);
    var p = (atrPeriod === undefined || atrPeriod === null) ? 10 : Math.round(Number(atrPeriod));
    var out = { stop: new Array(len).fill(null), pos: new Array(len).fill(null), signals: [] };
    if (!(p > 0) || !(kv > 0) || len <= p) return out;
    var closes = list.map(function (b) { return b ? num(b.close) : null; });
    var tr = new Array(len).fill(null);
    for (var i = 0; i < len; i++) {
      var b = list[i] || {};
      var h = num(b.high), l = num(b.low), c = num(b.close);
      if (h === null || l === null || c === null) continue;
      if (i === 0 || closes[i - 1] === null) { tr[i] = h - l; continue; }
      var pc0 = closes[i - 1];
      tr[i] = Math.max(h - l, Math.abs(h - pc0), Math.abs(l - pc0));
    }
    /* Wilder ATR (RMA) — 첫 값은 TR p개의 단순평균 */
    var atr = new Array(len).fill(null);
    for (var a = p - 1; a < len; a++) {
      if (a === p - 1) {
        var sum = 0, ok = true;
        for (var j = 0; j < p; j++) { if (tr[j] === null) { ok = false; break; } sum += tr[j]; }
        if (ok) atr[a] = sum / p;
      } else if (atr[a - 1] !== null && tr[a] !== null) {
        atr[a] = (atr[a - 1] * (p - 1) + tr[a]) / p;
      }
    }
    var start = -1;
    for (var s = 0; s < len; s++) { if (atr[s] !== null && closes[s] !== null) { start = s; break; } }
    if (start < 0) return out;
    var stop = closes[start] > 0 ? closes[start] - kv * atr[start] : closes[start] + kv * atr[start];
    var pos = 0;
    out.stop[start] = stop;
    out.pos[start] = 0;
    for (var t = start + 1; t < len; t++) {
      var c = closes[t], nL = kv * atr[t];
      if (c === null || nL === null) continue;
      var pc = closes[t - 1];
      var prevStop = stop;
      var newStop;
      if (c > prevStop && pc > prevStop) newStop = Math.max(prevStop, c - nL);
      else if (c < prevStop && pc < prevStop) newStop = Math.min(prevStop, c + nL);
      else if (c > prevStop) newStop = c - nL;
      else newStop = c + nL;
      if (pc < prevStop && c > prevStop) pos = 1;
      else if (pc > prevStop && c < prevStop) pos = -1;
      var buy = c > newStop && pc <= prevStop;
      var sell = c < newStop && prevStop <= pc;
      stop = newStop;
      out.stop[t] = stop;
      out.pos[t] = pos;
      if (buy) out.signals.push({ idx: t, time: list[t].date || list[t].time || null, price: c, side: 'buy' });
      else if (sell) out.signals.push({ idx: t, time: list[t].date || list[t].time || null, price: c, side: 'sell' });
    }
    return out;
  }

  return { sma: sma, bollinger: bollinger, ichimoku: ichimoku, volumeProfile: volumeProfile, fibonacciRetracement: fibonacciRetracement, fibonacciExtension: fibonacciExtension, waveGuide: waveGuide, waveSignals: waveSignals, cci: cci, obv: obv, rsi: rsi, supertrend: supertrend, parabolicSar: parabolicSar, adx: adx, macd: macd, cmf: cmf, williamsR: williamsR, squeezeMomentum: squeezeMomentum, vwap: vwap, utBot: utBot };
});
