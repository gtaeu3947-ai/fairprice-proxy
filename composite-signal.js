/**
 * composite-signal.js — 종합 최적화 모델(0~100점 · 5개 항목 일치도)
 *
 * 종목 하나를 아래 5개 항목(배점 합계 100점)으로 평가해 종합 점수와 매수 신호 일치 개수(matchCount / 5)를 낸다.
 *   1) 가치          (25점) : S-RIM B안 괴리율 — 현재가 < 적정가(저평가)일수록 고득점
 *   2) 수급·모멘텀    (15점) : 기관·외인 순매수(flowStrength) / 거래량 비율 / 5일 단기 추세
 *   3) 피보나치 파동  (20점) : 최근 15봉 내 2파·3파 매수(▲) 또는 waveGuide 지지 구간
 *   4) Squeeze Momentum(20점): 최근 5봉 내 전환 타점 — 응축 해제 상방 발산·0선 돌파(20) · 하늘색 전환 선취매(18/16) · 양수 상승 가속(16) · 응축 해제(14) · 장기 둔화 지속(8) · 하락 가속(0)
 *   5) 추세 전환      (20점) : 최근 10봉 내 SuperTrend/UT Bot BUY 신호 또는 현재 상승 추세
 *
 * ⚠ 투자 권유가 아닌 참고용 스크리닝 기준이다. 모든 숫자는 공개 시세·재무 데이터에서 계산한 값이며
 *    미래 수익을 보장하지 않는다.
 *
 * UMD — Node(server.js·테스트 require)와 브라우저(window.CompositeSignal) 양쪽에서 쓴다.
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.CompositeSignal = mod;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const WEIGHTS = { value: 25, flow: 15, wave: 20, squeeze: 20, trend: 20 };
  const DISCLAIMER = '이 종합 점수는 공개 시세·재무 데이터와 기술적 지표를 단순 합산한 참고용 스크리닝 기준이며, 투자 권유가 아닙니다. 미래 수익을 보장하지 않으며 투자 판단과 그 결과는 이용자 본인의 몫입니다.';

  function getIndicators() {
    if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
      try { return require('./public/indicators.js'); } catch { /* 브라우저 번들 환경 */ }
    }
    const g = typeof window !== 'undefined' ? window : globalThis;
    return g && g.FairPriceIndicators ? g.FairPriceIndicators : null;
  }

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  function round2(v) { return Math.round(v * 100) / 100; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function fmtGap(gap) {
    const a = Math.abs(gap);
    const s = a >= 1 ? String(Math.round(gap)) : gap.toFixed(1);
    return s + '%';
  }

  /* ─────────── 1) 가치 (25점) — S-RIM B안 괴리율 ─────────── */
  function scoreValue(gapPct) {
    const w = WEIGHTS.value;
    const g = num(gapPct);
    if (g === null) {
      return { key: 'value', weight: w, pass: false, score: 0, label: '가치 데이터 없음', detail: '적정가 괴리율을 계산할 수 없습니다.' };
    }
    const gap = round2(g);
    if (gap < 0) {
      // 30% 이상 저평가면 만점(25점). 1% 이상 저평가면 최소 1점 이상 부여.
      const depth = Math.min(1, Math.abs(gap) / 30);
      const score = clamp(Math.max(1, Math.round(w * depth)), 0, w);
      return {
        key: 'value', weight: w, pass: true, score,
        label: '저평가 ' + fmtGap(gap),
        detail: '현재가가 적정가보다 ' + Math.abs(gap).toFixed(1) + '% 낮습니다.',
        gapPct: gap,
      };
    }
    return {
      key: 'value', weight: w, pass: false, score: 0,
      label: gap === 0 ? '적정가' : '고평가 ' + (gap > 0 ? '+' : '') + fmtGap(gap).replace('-', ''),
      detail: gap === 0 ? '현재가와 적정가가 같습니다.' : '현재가가 적정가보다 ' + gap.toFixed(1) + '% 높습니다.',
      gapPct: gap,
    };
  }

  /* ─────────── 2) 수급·모멘텀 (15점) ─────────── */
  function shortReturnPct(bars, lookback = 5) {
    if (!Array.isArray(bars) || bars.length < lookback + 1) return null;
    const last = num(bars[bars.length - 1].close);
    const base = num(bars[bars.length - 1 - lookback].close);
    if (last === null || base === null || !(base > 0)) return null;
    return round2((last / base - 1) * 100);
  }

  function scoreFlow(flow, bars) {
    const w = WEIGHTS.flow;
    const f = flow && typeof flow === 'object' ? flow : {};
    const flowStrength = num(f.flowStrength);      // 최근 N일 (기관+외인 순매수) ÷ 거래량 — 비율
    const volumeRatio = num(f.volumeRatio);        // 최근 거래량 ÷ 20일 평균 거래량
    const ret5 = num(f.shortReturnPct) !== null ? num(f.shortReturnPct) : shortReturnPct(bars, 5);

    if (flowStrength === null && volumeRatio === null && ret5 === null) {
      return { key: 'flow', weight: w, pass: false, score: 0, label: '수급 데이터 없음', detail: '수급·거래량·단기 추세 데이터가 없습니다.' };
    }

    // 배점: 수급 6점 + 거래량 5점 + 단기 추세 4점 = 15점
    let fsScore = 0;
    if (flowStrength !== null && flowStrength > 0) {
      fsScore = clamp(Math.max(1, Math.round(6 * Math.min(1, flowStrength / 0.05))), 0, 6);
    }
    let vrScore = 0;
    if (volumeRatio !== null && volumeRatio > 1) {
      vrScore = clamp(Math.max(1, Math.round(5 * Math.min(1, (volumeRatio - 1) / 0.5))), 0, 5);
    }
    let trScore = 0;
    if (ret5 !== null && ret5 > 0) {
      trScore = clamp(Math.max(1, Math.round(4 * Math.min(1, ret5 / 5))), 0, 4);
    }
    const score = clamp(fsScore + vrScore + trScore, 0, w);

    // 통과 기준: 기관·외인 순매수(+) 이고, 거래량 증가(≥1배) 또는 5일 단기 상승(+) 중 하나 이상.
    const flowPos = flowStrength !== null && flowStrength > 0;
    const volUp = volumeRatio !== null && volumeRatio >= 1;
    const trendUp = ret5 !== null && ret5 > 0;
    const pass = flowPos && (volUp || trendUp);

    const parts = [];
    if (flowStrength !== null) parts.push('순매수강도 ' + (flowStrength * 100).toFixed(2) + '%');
    if (volumeRatio !== null) parts.push('거래량비 ' + volumeRatio.toFixed(2) + '배');
    if (ret5 !== null) parts.push('5일 ' + (ret5 > 0 ? '+' : '') + ret5.toFixed(1) + '%');
    const label = pass ? '순매수 동반' : (flowPos ? '수급 확인 필요' : '수급 약함');
    return {
      key: 'flow', weight: w, pass, score, label,
      detail: parts.length ? parts.join(' · ') : '수급 데이터가 일부 없습니다.',
      flowStrength, volumeRatio, shortReturnPct: ret5,
    };
  }

  /* ─────────── 3) 피보나치 파동 (20점) ─────────── */
  function scoreWave(bars) {
    const w = WEIGHTS.wave;
    const IND = getIndicators();
    const list = Array.isArray(bars) ? bars : [];
    if (!IND || typeof IND.waveSignals !== 'function' || list.length < 20) {
      return { key: 'wave', weight: w, pass: false, score: 0, label: '파동 데이터 부족', detail: '파동을 계산할 일봉이 충분하지 않습니다.' };
    }
    const lastIdx = list.length - 1;
    const fromIdx = Math.max(0, list.length - 15);
    let sigs = [];
    try { sigs = IND.waveSignals(list, 0, lastIdx) || []; } catch { sigs = []; }
    const recentBuy = sigs.filter(s => s && s.kind === 'buy' && (s.tag === '2파' || s.tag === '3파') && s.idx >= fromIdx && s.idx <= lastIdx);
    if (recentBuy.length) {
      // 가장 최근 신호 우선. 3파 돌파가 있으면 3파, 아니면 2파.
      const sig3 = recentBuy.filter(s => s.tag === '3파').sort((a, b) => b.idx - a.idx)[0];
      const sig2 = recentBuy.filter(s => s.tag === '2파').sort((a, b) => b.idx - a.idx)[0];
      const pick = sig3 || sig2;
      const is3 = pick.tag === '3파';
      const barsAgo = lastIdx - pick.idx;
      return {
        key: 'wave', weight: w, pass: true, score: w,
        label: is3 ? '3파 돌파' : '2파 눌림',
        detail: (is3 ? '3파 돌파 신호' : '2파 눌림 매수 신호') + ' · ' + barsAgo + '봉 전' + (pick.time ? ' (' + pick.time + ')' : ''),
        tag: pick.tag, idx: pick.idx, time: pick.time || null,
      };
    }
    // waveSignals 매수 마커가 없어도 waveGuide가 상승 추세 지지/눌림 구간이면 참고 통과로 본다.
    let guide = null;
    try { guide = typeof IND.waveGuide === 'function' ? IND.waveGuide(list, 0, lastIdx) : null; } catch { guide = null; }
    if (guide && guide.trend === 'up' && (guide.phase === 'wave2' || guide.phase === 'shallow')) {
      return {
        key: 'wave', weight: w, pass: true, score: w,
        label: guide.phase === 'wave2' ? '파동 지지 구간' : '파동 초입 구간',
        detail: (guide.message || '상승 추세 되돌림 지지 구간') + (guide.retracePct != null ? ' · 되돌림 ' + guide.retracePct + '%' : ''),
        phase: guide.phase, idx: lastIdx,
      };
    }
    return {
      key: 'wave', weight: w, pass: false, score: 0, label: '파동 신호 없음',
      detail: guide ? ('파동 가이드: ' + (guide.badge || guide.phase || '중립')) : '최근 15봉 내 2·3파 매수 신호가 없습니다.',
    };
  }

  /* ─────────── 4) Squeeze Momentum (20점) — 전환 타점 가중치 ───────────
     최근 5봉 기준. Squeeze Momentum의 4색(상승 가속 lime · 상승 둔화 green · 하락 가속 red · 하락 둔화 maroon)과
     전환 첫 봉 플래그(turnUp1 · zeroCrossUp · fireUp)로 진입 타점의 단계를 구분한다.
       · 20점 pass — SQZ 발산돌파 : fireUp(응축 해제 상방 발산) 또는 zeroCrossUp(0선 상향 돌파) + 확인(ST/UT BUY 또는 양수 lime 가속)
       · 18점 pass — SQZ 선취매(전환) : turnUp1(진한 파랑 → 연한 하늘색 전환 첫 봉) 최근 1~3봉 + 응축 ON(sqzOn)  (응축 해제 상태면 16점)
       · 16점 pass — SQZ 상승가속 : 양수 lime (양수 상승 가속)
       · 14점 pass — SQZ 응축해제 : sqzOff
       ·  8점 fail — SQZ 둔화 지속 : 이미 4봉 이상 이어지는 maroon (오래된 하락 둔화)
       ·  0점 fail — SQZ 하락가속(red 등)
  */
  function scoreSqueeze(bars) {
    const w = WEIGHTS.squeeze;
    const IND = getIndicators();
    const list = Array.isArray(bars) ? bars : [];
    if (!IND || typeof IND.squeezeMomentum !== 'function' || list.length < 25) {
      return { key: 'squeeze', weight: w, pass: false, score: 0, label: 'SQZ 데이터 부족', detail: 'Squeeze Momentum을 계산할 일봉이 충분하지 않습니다.' };
    }
    let sq = null;
    try { sq = IND.squeezeMomentum(list); } catch { sq = null; }
    if (!sq || !Array.isArray(sq.color)) {
      return { key: 'squeeze', weight: w, pass: false, score: 0, label: 'SQZ 데이터 없음', detail: 'Squeeze Momentum 계산에 실패했습니다.' };
    }
    const lastIdx = list.length - 1;
    const fromIdx = Math.max(0, list.length - 5);
    const hasFlag = (name, i) => Array.isArray(sq[name]) && !!sq[name][i];

    /* 2차 확인 — ST/UT BUY(이벤트 전후 ~ 최근) 또는 양수 lime 가속 */
    let confirmSrc = null;
    function squeezeConfirm(i) {
      for (let j = i; j <= lastIdx; j++) {
        const v = num(sq.val[j]);
        if (sq.color[j] === 'lime' && v !== null && v > 0) return '양수 lime 가속';
      }
      if (!confirmSrc) {
        let st = null, ut = null;
        try { st = typeof IND.supertrend === 'function' ? IND.supertrend(list, 10, 3) : null; } catch { st = null; }
        try { ut = typeof IND.utBot === 'function' ? IND.utBot(list, 1, 10) : null; } catch { ut = null; }
        confirmSrc = { st, ut };
      }
      const inWin = s => s && s.side === 'buy' && s.idx >= Math.max(0, i - 1) && s.idx <= lastIdx;
      if (confirmSrc.st && Array.isArray(confirmSrc.st.signals) && confirmSrc.st.signals.some(inWin)) return 'ST BUY';
      if (confirmSrc.ut && Array.isArray(confirmSrc.ut.signals) && confirmSrc.ut.signals.some(inWin)) return 'UT BUY';
      return null;
    }

    /* 1) 최고 20점 — 발산돌파: fireUp 또는 zeroCrossUp(+확인) */
    for (let i = lastIdx; i >= fromIdx; i--) {
      const val = num(sq.val[i]);
      if (val === null) continue;
      const age = lastIdx - i;
      if (hasFlag('fireUp', i)) {
        return {
          key: 'squeeze', weight: w, pass: true, score: w, label: 'SQZ 발산돌파',
          detail: '응축 해제 상방 발산(fireUp) · ' + age + '봉 전' + (val > 0 ? ' · 모멘텀 양수' : ''),
          tier: 'fireUp', idx: i, color: sq.color[i] || null, val: round2(val),
        };
      }
      if (hasFlag('zeroCrossUp', i)) {
        const cf = squeezeConfirm(i);
        if (cf) {
          return {
            key: 'squeeze', weight: w, pass: true, score: w, label: 'SQZ 발산돌파',
            detail: '0선 상향 돌파(zeroCrossUp) + ' + cf + ' 확인 · ' + age + '봉 전',
            tier: 'zeroCrossUp', confirm: cf, idx: i, color: sq.color[i] || null, val: round2(val),
          };
        }
      }
    }

    /* 2) 높음 18점 — 선취매(전환): 최근 1~3봉 내 turnUp1 + 응축 ON (응축 해제 상태면 16점) */
    let turnOff = -1;
    for (let i = lastIdx; i >= fromIdx && (lastIdx - i) <= 2; i--) {
      const val = num(sq.val[i]);
      if (val === null || !hasFlag('turnUp1', i)) continue;
      if (sq.sqzOn && sq.sqzOn[i]) {
        return {
          key: 'squeeze', weight: w, pass: true, score: 18, label: 'SQZ 선취매(전환)',
          detail: '진한 파랑 → 연한 하늘색 전환 첫 봉(turnUp1) · ' + (lastIdx - i) + '봉 전 · 응축 ON',
          tier: 'turnUp1', idx: i, color: sq.color[i] || null, val: round2(val),
        };
      }
      if (turnOff < 0) turnOff = i;
    }
    if (turnOff >= 0) {
      return {
        key: 'squeeze', weight: w, pass: true, score: 16, label: 'SQZ 선취매(전환)',
        detail: '진한 파랑 → 연한 하늘색 전환 첫 봉(turnUp1) · ' + (lastIdx - turnOff) + '봉 전 · 응축 해제 상태',
        tier: 'turnUp1', idx: turnOff, color: sq.color[turnOff] || null, val: round2(num(sq.val[turnOff])),
      };
    }

    /* 3) 보통 16점 — 양수 lime 상승 가속 (최근 5봉 내) */
    for (let i = lastIdx; i >= fromIdx; i--) {
      const val = num(sq.val[i]);
      if (val === null) continue;
      if (sq.color[i] === 'lime' && val > 0) {
        return {
          key: 'squeeze', weight: w, pass: true, score: 16, label: 'SQZ 상승가속',
          detail: '모멘텀 양수 상승 가속(lime) · ' + (lastIdx - i) + '봉 전' + (sq.sqzOn[i] ? ' · 응축 유지' : ''),
          tier: 'lime', idx: i, color: sq.color[i], val: round2(val),
        };
      }
    }

    /* 4) 현재 봉이 음수 모멘텀 — 약함 8점(장기 둔화 지속) / 0점(하락 가속) */
    const lastColor = sq.color[lastIdx];
    const lastVal = num(sq.val[lastIdx]);
    if (lastColor === 'maroon' && lastVal !== null) {
      let streak = 0;
      for (let k = lastIdx; k >= 0 && sq.color[k] === 'maroon'; k--) streak++;
      return {
        key: 'squeeze', weight: w, pass: false, score: 8, label: 'SQZ 둔화 지속',
        detail: '하락 둔화(maroon) ' + streak + '봉째 지속 — 이미 오래된 둔화라 신규 전환 타점이 아닙니다.',
        tier: 'maroon', idx: lastIdx, color: lastColor, val: round2(lastVal),
      };
    }
    if (lastColor === 'red' && lastVal !== null) {
      return {
        key: 'squeeze', weight: w, pass: false, score: 0, label: 'SQZ 하락가속',
        detail: '음수 모멘텀 하락 가속(red) — 하락 변동성 확대 구간',
        tier: 'red', idx: lastIdx, color: lastColor, val: round2(lastVal),
      };
    }

    /* 5) 보통 14점 — 변동성 응축 해제(sqzOff): 현재 봉이 음수 모멘텀이 아닐 때 */
    for (let i = lastIdx; i >= fromIdx; i--) {
      if (sq.sqzOff && sq.sqzOff[i]) {
        return {
          key: 'squeeze', weight: w, pass: true, score: 14, label: 'SQZ 응축해제',
          detail: '변동성 응축 해제(sqzOff) · ' + (lastIdx - i) + '봉 전',
          tier: 'sqzOff', idx: i, color: sq.color[i] || null, val: round2(num(sq.val[i])),
        };
      }
    }

    /* 6) 0점 — 뚜렷한 전환·가속 신호 없음 */
    return {
      key: 'squeeze', weight: w, pass: false, score: 0, label: 'SQZ 신호 없음',
      detail: '최근 5봉 내 발산 돌파·하늘색 전환·상승 가속·응축 해제 신호가 없습니다.',
      idx: lastIdx, color: lastColor || null, val: lastVal != null ? round2(lastVal) : null,
    };
  }

  /* ─────────── 5) 추세 전환 (20점) — SuperTrend / UT Bot ─────────── */
  function scoreTrend(bars) {
    const w = WEIGHTS.trend;
    const IND = getIndicators();
    const list = Array.isArray(bars) ? bars : [];
    if (!IND || list.length < 20) {
      return { key: 'trend', weight: w, pass: false, score: 0, label: '추세 데이터 부족', detail: '추세 지표를 계산할 일봉이 충분하지 않습니다.' };
    }
    const lastIdx = list.length - 1;
    const fromIdx = Math.max(0, list.length - 10);
    let st = null, ut = null;
    try { st = typeof IND.supertrend === 'function' ? IND.supertrend(list, 10, 3) : null; } catch { st = null; }
    try { ut = typeof IND.utBot === 'function' ? IND.utBot(list, 1, 10) : null; } catch { ut = null; }

    if (st && Array.isArray(st.signals)) {
      const stBuy = st.signals.filter(s => s && s.side === 'buy' && s.idx >= fromIdx && s.idx <= lastIdx).sort((a, b) => b.idx - a.idx)[0];
      if (stBuy) {
        return {
          key: 'trend', weight: w, pass: true, score: w, label: 'ST BUY',
          detail: 'SuperTrend 상승 전환(BUY) · ' + (lastIdx - stBuy.idx) + '봉 전' + (stBuy.time ? ' (' + stBuy.time + ')' : ''),
          source: 'supertrend', idx: stBuy.idx,
        };
      }
      if (st.dir && st.dir[lastIdx] === 1) {
        return {
          key: 'trend', weight: w, pass: true, score: w, label: 'ST 상승추세',
          detail: 'SuperTrend 상승 추세 유지',
          source: 'supertrend', idx: lastIdx,
        };
      }
    }
    if (ut && Array.isArray(ut.signals)) {
      const utBuy = ut.signals.filter(s => s && s.side === 'buy' && s.idx >= fromIdx && s.idx <= lastIdx).sort((a, b) => b.idx - a.idx)[0];
      if (utBuy) {
        return {
          key: 'trend', weight: w, pass: true, score: w, label: 'UT BUY',
          detail: 'UT Bot Alerts 상승 전환(BUY) · ' + (lastIdx - utBuy.idx) + '봉 전' + (utBuy.time ? ' (' + utBuy.time + ')' : ''),
          source: 'utBot', idx: utBuy.idx,
        };
      }
      if (ut.pos && ut.pos[lastIdx] === 1) {
        return {
          key: 'trend', weight: w, pass: true, score: w, label: 'UT 상승추세',
          detail: 'UT Bot Alerts 상승 추세 유지',
          source: 'utBot', idx: lastIdx,
        };
      }
    }
    return {
      key: 'trend', weight: w, pass: false, score: 0, label: '추세 전환 신호 없음',
      detail: '최근 10봉 내 SuperTrend·UT Bot BUY 신호가 없고 현재 상승 추세도 아닙니다.',
    };
  }

  /**
   * 종목 하나 종합 평가.
   * input: {
   *   code, name,
   *   price, fairPrice, gapPct,           // gapPct 생략 시 price/fairPrice로 계산
   *   flow: { flowStrength, volumeRatio, shortReturnPct },  // 선택
   *   bars: [{date, open, high, low, close, volume}, ...]   // 일봉 180봉 권장
   * }
   * 반환: { code, name, price, fairPrice, gapPct, totalScore, matchCount, maxMatches:5,
   *         items: { value, flow, wave, squeeze, trend }, disclaimer }
   */
  function evaluateSignal(input) {
    const src = input && typeof input === 'object' ? input : {};
    const price = num(src.price);
    const fairPrice = num(src.fairPrice);
    let gapPct = num(src.gapPct);
    if (gapPct === null && price !== null && fairPrice !== null && price > 0 && fairPrice > 0) {
      gapPct = round2((price / fairPrice - 1) * 100);
    }
    const bars = Array.isArray(src.bars) ? src.bars.filter(b => b && typeof b === 'object') : [];

    const value = scoreValue(gapPct);
    const flow = scoreFlow(src.flow, bars);
    const wave = scoreWave(bars);
    const squeeze = scoreSqueeze(bars);
    const trend = scoreTrend(bars);
    const items = { value, flow, wave, squeeze, trend };

    const totalScore = clamp(
      Object.keys(items).reduce((sum, k) => sum + (Number(items[k].score) || 0), 0),
      0, 100
    );
    const matchCount = Object.keys(items).filter(k => !!items[k].pass).length;

    return {
      code: src.code != null ? String(src.code) : null,
      name: src.name != null ? String(src.name) : null,
      price: price,
      fairPrice: fairPrice,
      gapPct: gapPct !== null ? round2(gapPct) : null,
      totalScore,
      matchCount,
      maxMatches: 5,
      items,
      disclaimer: DISCLAIMER,
    };
  }

  return {
    WEIGHTS, DISCLAIMER,
    scoreValue, scoreFlow, scoreWave, scoreSqueeze, scoreTrend,
    shortReturnPct, evaluateSignal,
  };
});
