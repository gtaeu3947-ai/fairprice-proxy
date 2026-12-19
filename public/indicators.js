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
      return { ratio: r, label: fibLabel(r), price: c.price + dir * wave * r };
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
        refLabel = '확장 161.8% ' + waveFmt(ext1618) + ' · 현재 ' + waveFmt(price) + ' (' + retracePct + '%)';
      } else if (price > high) {
        phase = 'wave3'; tone = 'info';
        badge = '본 상승(3파 후보)';
        message = '직전 고점 돌파 흐름 · 확장 161.8% 목표가 참고';
        refLabel = '직전 고점 ' + waveFmt(high) + ' 돌파' + (ext1618 !== null ? ' · 확장 161.8% 목표 ' + waveFmt(ext1618) : ' · 확장 목표 없음');
      } else if (retracePct < 38.2 - WAVE_NEAR_PCT) {
        phase = 'shallow'; tone = 'info';
        badge = '얕은 조정(1~2파 초입)';
        message = '38.2% 눌림목 전 구간 · 추격보다 눌림 대기 참고';
        refLabel = '38.2% 눌림목 ' + waveFmt(ret382) + ' · 고점 ' + waveFmt(high);
      } else if (retracePct <= 61.8 + WAVE_NEAR_PCT) {
        phase = 'wave2'; tone = 'good';
        badge = '눌림목(2파 후보)';
        message = '1파 상승의 38.2~61.8% 되돌림 구간 · 지지 확인 후 분할 관심';
        refLabel = '지지 ' + waveFmt(ret618) + '(61.8%) · 손절 ' + waveFmt(low) + '(1파 저점 A) · 목표 ' +
          (ext1618 !== null ? waveFmt(ext1618) + '(확장 161.8%)' : '확장 없음');
      } else {
        phase = 'caution'; tone = 'warn';
        badge = '지지 이탈 주의';
        message = '되돌림 61.8% 하회 · 1파 저점 지지 여부 확인 필요';
        refLabel = '61.8% ' + waveFmt(ret618) + ' 이탈 · 1파 저점 A ' + waveFmt(low) + ' 지지 확인';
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
        refLabel = '저항 ' + waveFmt(ret382) + '(38.2%) ~ ' + waveFmt(ret618) + '(61.8%) · 저점 B ' + waveFmt(low);
      } else {
        phase = 'down_wait'; tone = 'neutral';
        badge = '하락 조정 관찰';
        message = '되돌림 저항·저점 지지 확인 전 관망 참고';
        refLabel = '저항 ' + waveFmt(ret382) + '~' + waveFmt(ret618) + ' · 저점 B ' + waveFmt(low);
      }
    }

    return {
      trend: fib.trend, phase: phase, tone: tone, badge: badge, title: badge,
      message: message, refLabel: refLabel, retracePct: retracePct,
      price: price, high: high, low: low, ext1618: ext1618
    };
  }

  return { sma: sma, bollinger: bollinger, ichimoku: ichimoku, volumeProfile: volumeProfile, fibonacciRetracement: fibonacciRetracement, fibonacciExtension: fibonacciExtension, waveGuide: waveGuide };
});
