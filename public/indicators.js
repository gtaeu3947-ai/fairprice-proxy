/**
 * FairPrice Terminal 차트 지표 계산 모듈
 *
 *  - sma(closes, n)                     단순이동평균
 *  - bollinger(closes, n, mult)         볼린저밴드 (중심선·상단·하단·표준편차)
 *  - ichimoku(bars)                     일목균형표 (전환 9 · 기준 26 · 선행스팬1/2 52 · 후행 26)
 *  - volumeProfile(bars, lo, hi, count) 가격대별 거래량 프로파일(매물대)
 *  - fibonacciRetracement(bars, startIdx, endIdx) 자동 피보나치 되돌림 (트레이딩뷰 스타일)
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

  return { sma: sma, bollinger: bollinger, ichimoku: ichimoku, volumeProfile: volumeProfile, fibonacciRetracement: fibonacciRetracement };
});
