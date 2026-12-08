/*
 * 백테스트 엔진 (화면과 무관한 계산만 담당).
 * 브라우저에서는 window.BT, Node 에서는 globalThis.BT 로 쓴다.
 *
 * 가격 데이터 형식: { t: [UTC 밀리초], open: [], high: [], low: [], close: [], volume: [] }
 */
(function (root) {
  'use strict';
  const BT = (root.BT = root.BT || {});
  const DAY = 86400000;
  const isNum = (v) => typeof v === 'number' && !Number.isNaN(v);

  // ------------------------------------------------------------------ 지표
  function sma(x, p) {
    const n = x.length;
    const out = new Array(n).fill(NaN);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += x[i];
      if (i >= p) sum -= x[i - p];
      if (i >= p - 1) out[i] = sum / p;
    }
    return out;
  }

  /** pandas ewm(alpha, adjust=False, min_periods) 와 같은 계산. 앞쪽 NaN 은 건너뛴다. */
  function ewm(x, alpha, minPeriods) {
    const out = new Array(x.length).fill(NaN);
    let prev = NaN;
    let count = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      if (!isNum(v)) {
        if (count >= minPeriods && count > 0) out[i] = prev;
        continue;
      }
      prev = count === 0 ? v : (1 - alpha) * prev + alpha * v;
      count++;
      if (count >= minPeriods) out[i] = prev;
    }
    return out;
  }

  const ema = (x, p) => ewm(x, 2 / (p + 1), p);

  function rsi(close, p) {
    const n = close.length;
    const gain = new Array(n).fill(NaN);
    const loss = new Array(n).fill(NaN);
    for (let i = 1; i < n; i++) {
      const d = close[i] - close[i - 1];
      gain[i] = Math.max(d, 0);
      loss[i] = Math.max(-d, 0);
    }
    const ag = ewm(gain, 1 / p, p);
    const al = ewm(loss, 1 / p, p);
    return ag.map((g, i) => (!isNum(g) ? NaN : al[i] !== 0 ? 100 - 100 / (1 + g / al[i]) : 100));
  }

  function rollingStd(x, p) {
    const out = new Array(x.length).fill(NaN);
    for (let i = p - 1; i < x.length; i++) {
      let mean = 0;
      for (let j = i - p + 1; j <= i; j++) mean += x[j];
      mean /= p;
      let ss = 0;
      for (let j = i - p + 1; j <= i; j++) ss += (x[j] - mean) ** 2;
      out[i] = Math.sqrt(ss / p);
    }
    return out;
  }

  function bollinger(close, p, k) {
    const mid = sma(close, p);
    const sd = rollingStd(close, p);
    return { mid, upper: mid.map((m, i) => m + k * sd[i]), lower: mid.map((m, i) => m - k * sd[i]) };
  }

  function macd(close, fast, slow, signal) {
    const f = ema(close, fast);
    const s = ema(close, slow);
    const line = f.map((v, i) => v - s[i]);
    const sig = ewm(line, 2 / (signal + 1), signal);
    return { line, signal: sig, hist: line.map((v, i) => v - sig[i]) };
  }

  function rollingExtreme(x, p, useMax) {
    const out = new Array(x.length).fill(NaN);
    for (let i = p - 1; i < x.length; i++) {
      let m = x[i];
      for (let j = i - p + 1; j < i; j++) m = useMax ? Math.max(m, x[j]) : Math.min(m, x[j]);
      out[i] = m;
    }
    return out;
  }

  const shift = (x, k = 1) => x.map((_, i) => (i - k >= 0 ? x[i - k] : NaN));

  BT.ind = { sma, ema, ewm, rsi, bollinger, macd, rollingExtreme, shift };

  // ------------------------------------------------------------------ 전략
  /*
   * 전략은 각 봉 종가 기준 목표 포지션 배열을 만든다: +1 롱, 0 현금, -1 숏.
   * 엔진이 t 봉 신호를 t+1 봉 시가에 체결하므로 미래 참조는 생기지 않는다.
   */
  function positionsFromRules(le, lx, se, sx) {
    const n = le.length;
    const out = new Array(n).fill(0);
    let pos = 0;
    for (let i = 0; i < n; i++) {
      if (pos === 1 && lx[i]) pos = 0;
      else if (pos === -1 && sx && sx[i]) pos = 0;
      if (pos === 0) {
        if (le[i]) pos = 1;
        else if (se && se[i]) pos = -1;
      }
      out[i] = pos;
    }
    return out;
  }

  function trend(fast, slow, allowShort) {
    return fast.map((f, i) => {
      if (!isNum(f) || !isNum(slow[i])) return 0;
      return f > slow[i] ? 1 : allowShort ? -1 : 0;
    });
  }

  const P = (def, min, max, step, label, type = 'int') => ({ default: def, min, max, step, label, type });
  const fastSlow = (p, msg) => (p.fast >= p.slow ? msg : null);
  const cmp = (a, b, op) => a.map((v, i) => op(v, Array.isArray(b) ? b[i] : b));
  const lt = (a, b) => a < b;
  const gt = (a, b) => a > b;
  const ge = (a, b) => a >= b;
  const le_ = (a, b) => a <= b;

  const STRATEGIES = [
    {
      key: 'sma',
      name: '이동평균 교차 (SMA Cross)',
      description: '단기 이동평균이 장기 이동평균 위에 있으면 매수, 아래로 내려가면 매도합니다 (골든/데드 크로스).',
      params: { fast: P(20, 2, 200, 1, '단기 기간'), slow: P(60, 5, 400, 1, '장기 기간') },
      validate: (p) => fastSlow(p, '단기 기간은 장기 기간보다 짧아야 합니다.'),
      signals: (d, p, s) => trend(sma(d.close, p.fast), sma(d.close, p.slow), s),
      indicators: (d, p) => [
        { name: `SMA ${p.fast}`, values: sma(d.close, p.fast), overlay: true },
        { name: `SMA ${p.slow}`, values: sma(d.close, p.slow), overlay: true },
      ],
    },
    {
      key: 'ema',
      name: '지수이동평균 교차 (EMA Cross)',
      description: 'SMA 교차와 같지만 최근 가격에 가중치를 더 주는 지수이동평균을 씁니다.',
      params: { fast: P(12, 2, 200, 1, '단기 기간'), slow: P(26, 5, 400, 1, '장기 기간') },
      validate: (p) => fastSlow(p, '단기 기간은 장기 기간보다 짧아야 합니다.'),
      signals: (d, p, s) => trend(ema(d.close, p.fast), ema(d.close, p.slow), s),
      indicators: (d, p) => [
        { name: `EMA ${p.fast}`, values: ema(d.close, p.fast), overlay: true },
        { name: `EMA ${p.slow}`, values: ema(d.close, p.slow), overlay: true },
      ],
    },
    {
      key: 'macd',
      name: 'MACD 교차',
      description: 'MACD 선이 시그널 선 위에 있으면 매수, 아래로 내려가면 매도합니다.',
      params: { fast: P(12, 2, 100, 1, '단기 EMA'), slow: P(26, 5, 200, 1, '장기 EMA'), signal: P(9, 2, 50, 1, '시그널 기간') },
      validate: (p) => fastSlow(p, '단기 EMA 는 장기 EMA 보다 짧아야 합니다.'),
      signals: (d, p, s) => {
        const m = macd(d.close, p.fast, p.slow, p.signal);
        return trend(m.line, m.signal, s);
      },
      indicators: (d, p) => {
        const m = macd(d.close, p.fast, p.slow, p.signal);
        return [
          { name: 'MACD', values: m.line, overlay: false, levels: [0] },
          { name: 'Signal', values: m.signal, overlay: false },
        ];
      },
    },
    {
      key: 'rsi',
      name: 'RSI 역추세',
      description: 'RSI 가 과매도 기준 아래로 내려가면 매수하고, 과매수 기준 위로 올라가면 청산합니다. 숏 허용 시 반대로도 진입합니다.',
      params: { period: P(14, 2, 100, 1, 'RSI 기간'), lower: P(30, 1, 50, 1, '과매도 기준 (매수)'), upper: P(70, 50, 99, 1, '과매수 기준 (청산)') },
      validate: (p) => (p.lower >= p.upper ? '과매도 기준은 과매수 기준보다 낮아야 합니다.' : null),
      signals: (d, p, s) => {
        const r = rsi(d.close, p.period);
        const os = cmp(r, p.lower, lt);
        const ob = cmp(r, p.upper, gt);
        return s ? positionsFromRules(os, ob, ob, os) : positionsFromRules(os, ob);
      },
      indicators: (d, p) => [{ name: `RSI ${p.period}`, values: rsi(d.close, p.period), overlay: false, levels: [p.lower, p.upper] }],
    },
    {
      key: 'bollinger',
      name: '볼린저 밴드 역추세',
      description: '종가가 하단 밴드 아래로 내려가면 매수하고, 중심선(이동평균)으로 돌아오면 청산합니다.',
      params: { period: P(20, 5, 200, 1, '기간'), num_std: P(2.0, 0.5, 4.0, 0.1, '표준편차 배수', 'float') },
      validate: () => null,
      signals: (d, p, s) => {
        const b = bollinger(d.close, p.period, p.num_std);
        const le = cmp(d.close, b.lower, lt);
        const lx = cmp(d.close, b.mid, ge);
        return s ? positionsFromRules(le, lx, cmp(d.close, b.upper, gt), cmp(d.close, b.mid, le_)) : positionsFromRules(le, lx);
      },
      indicators: (d, p) => {
        const b = bollinger(d.close, p.period, p.num_std);
        return [
          { name: '상단 밴드', values: b.upper, overlay: true },
          { name: '중심선', values: b.mid, overlay: true },
          { name: '하단 밴드', values: b.lower, overlay: true },
        ];
      },
    },
    {
      key: 'donchian',
      name: '돈치안 채널 돌파 (터틀)',
      description: '종가가 직전 N일 최고가를 넘으면 매수하고, 직전 M일 최저가 아래로 내려가면 청산합니다.',
      params: { entry: P(20, 5, 200, 1, '진입 채널 (N일)'), exit: P(10, 2, 200, 1, '청산 채널 (M일)') },
      validate: (p) => (p.exit > p.entry ? '청산 채널은 진입 채널보다 길 수 없습니다.' : null),
      channels: (d, p) => ({
        entryHi: shift(rollingExtreme(d.high, p.entry, true)),
        entryLo: shift(rollingExtreme(d.low, p.entry, false)),
        exitHi: shift(rollingExtreme(d.high, p.exit, true)),
        exitLo: shift(rollingExtreme(d.low, p.exit, false)),
      }),
      signals(d, p, s) {
        const c = this.channels(d, p);
        const le = cmp(d.close, c.entryHi, gt);
        const lx = cmp(d.close, c.exitLo, lt);
        return s ? positionsFromRules(le, lx, cmp(d.close, c.entryLo, lt), cmp(d.close, c.exitHi, gt)) : positionsFromRules(le, lx);
      },
      indicators(d, p) {
        const c = this.channels(d, p);
        return [
          { name: `${p.entry}일 최고가`, values: c.entryHi, overlay: true },
          { name: `${p.exit}일 최저가`, values: c.exitLo, overlay: true },
        ];
      },
    },
    {
      key: 'buyhold',
      name: '매수 후 보유 (Buy & Hold)',
      description: '첫 거래일에 사서 끝까지 보유합니다. 다른 전략의 비교 기준으로 씁니다.',
      params: {},
      validate: () => null,
      signals: (d) => d.close.map(() => 1),
      indicators: () => [],
    },
  ];
  BT.STRATEGIES = STRATEGIES;
  BT.strategyByKey = (key) => STRATEGIES.find((s) => s.key === key);
  BT.positionsFromRules = positionsFromRules;

  /** 파라미터를 기본값으로 채우고 정수형은 반올림한다. 잘못되면 Error. */
  BT.resolveParams = function (strategy, input = {}) {
    const p = {};
    for (const [k, spec] of Object.entries(strategy.params)) {
      let v = input[k] === undefined || input[k] === '' ? spec.default : Number(input[k]);
      if (!isNum(v)) throw new Error(`${spec.label} 값이 올바르지 않습니다.`);
      if (spec.type === 'int') v = Math.round(v);
      if (v < spec.min || v > spec.max) throw new Error(`${spec.label} 은(는) ${spec.min}~${spec.max} 사이여야 합니다.`);
      p[k] = v;
    }
    const err = strategy.validate(p);
    if (err) throw new Error(err);
    return p;
  };

  // ------------------------------------------------------------------ 엔진
  BT.defaultConfig = () => ({
    initialCapital: 10000,
    commission: 0, // 체결금액 대비 비율 (0.001 = 0.1%)
    commissionFixed: 0, // 건당 고정 ($)
    slippage: 0.0005, // 5bp
    positionSize: 1, // 0~1
    allowShort: false,
    fractionalShares: false,
    stopLoss: null, // 비율 (0.1 = 10%)
    takeProfit: null,
    riskFreeRate: 0,
  });

  /*
   * 계좌: 체결, 수수료, 슬리피지, 현금·수량·평균 단가, 체결/거래 기록을 맡는다.
   * 규칙 전략(runBacktest)과 리플레이 가상매매가 같은 계좌 코드를 쓴다.
   * - 사는 쪽은 (1 + 슬리피지), 파는 쪽은 (1 - 슬리피지) 가격에 체결한다.
   * - 수수료 = 체결금액 × 수수료율 + 건당 고정 수수료.
   * - 같은 방향으로 추가 진입하면 평균 단가를 갱신하고, 일부 청산하면 매수 수수료를
   *   청산 수량만큼 나눠 손익에 반영한다 (한 번에 사고 한 번에 팔면 단순 계산과 같다).
   */
  BT.createAccount = function (cfgIn, t) {
    const cfg = Object.assign(BT.defaultConfig(), cfgIn || {});
    const { slippage: slip, commission: comm, commissionFixed: fixed } = cfg;
    const acc = {
      cfg,
      cash: cfg.initialCapital,
      shares: 0, // 부호 있음 (숏이면 음수)
      dir: 0, // +1 롱, -1 숏, 0 없음
      avgPrice: 0, // 슬리피지 반영 평균 체결가
      entryFee: 0, // 아직 청산되지 않은 수량의 매수(진입) 수수료
      entryIdx: -1, // 현재 포지션의 첫 진입 봉
      fills: [],
      trades: [],
    };
    acc.fee = (notional) => notional * comm + fixed;

    /** side 방향으로 (현금 × fraction) 만큼 진입/추가. 체결되면 체결 기록, 못 하면 null. */
    acc.open = function (i, side, raw, fraction, extra) {
      if (acc.dir !== 0 && acc.dir !== side) throw new Error('반대 방향 포지션을 먼저 청산해야 합니다.');
      const price = side > 0 ? raw * (1 + slip) : raw * (1 - slip);
      const budget = acc.cash * fraction - fixed;
      if (budget <= 0) return null;
      let qty = budget / (price * (1 + comm));
      if (!cfg.fractionalShares) qty = Math.floor(qty);
      if (qty <= 0) return null;
      const f = acc.fee(qty * price);
      if (side > 0) acc.cash -= qty * price + f;
      else acc.cash += qty * price - f;
      const held = Math.abs(acc.shares);
      acc.avgPrice = held === 0 ? price : (acc.avgPrice * held + price * qty) / (held + qty);
      acc.entryFee += f;
      if (acc.dir === 0) acc.entryIdx = i;
      acc.dir = side;
      acc.shares = side * (held + qty);
      const fill = Object.assign({ i, t: t[i], price, side: side > 0 ? 'buy' : 'sell', action: '진입', shares: qty, fee: f, pnl: null }, extra);
      acc.fills.push(fill);
      return fill;
    };

    /** 보유 수량의 fraction 만큼 청산. 체결 기록을 돌려주고, 청산분은 거래 기록에 남긴다. */
    acc.close = function (i, raw, fraction, reason, extra) {
      if (acc.dir === 0) return null;
      const held = Math.abs(acc.shares);
      let qty = fraction >= 1 ? held : held * fraction;
      if (fraction < 1 && !cfg.fractionalShares) qty = Math.floor(qty);
      if (qty <= 0) return null;
      const dir = acc.dir;
      const price = dir > 0 ? raw * (1 - slip) : raw * (1 + slip);
      const f = acc.fee(qty * price);
      let gross;
      if (dir > 0) {
        acc.cash += qty * price - f;
        gross = (price - acc.avgPrice) * qty;
      } else {
        acc.cash -= qty * price + f;
        gross = (acc.avgPrice - price) * qty;
      }
      const feeShare = qty === held ? acc.entryFee : (acc.entryFee * qty) / held;
      const pnl = gross - feeShare - f;
      acc.trades.push({
        direction: dir > 0 ? '롱' : '숏',
        entryT: t[acc.entryIdx],
        entryPrice: acc.avgPrice,
        exitT: t[i],
        exitPrice: price,
        shares: qty,
        pnl,
        returnPct: pnl / (acc.avgPrice * qty),
        barsHeld: i - acc.entryIdx,
        exitReason: reason,
        isOpen: false,
        fees: feeShare + f,
      });
      const fill = Object.assign({ i, t: t[i], price, side: dir > 0 ? 'sell' : 'buy', action: reason, shares: qty, fee: f, pnl }, extra);
      acc.fills.push(fill);
      if (qty === held) {
        acc.shares = 0;
        acc.dir = 0;
        acc.entryIdx = -1;
        acc.avgPrice = 0;
        acc.entryFee = 0;
      } else {
        acc.entryFee -= feeShare;
        acc.shares = dir * (held - qty);
      }
      return fill;
    };

    acc.equity = (price) => acc.cash + acc.shares * price;

    /** 미청산 포지션의 평가손익 (진입 수수료 포함, 청산 수수료·슬리피지 제외). */
    acc.unrealized = (price) => {
      if (acc.dir === 0) return 0;
      const qty = Math.abs(acc.shares);
      return (acc.dir > 0 ? price - acc.avgPrice : acc.avgPrice - price) * qty - acc.entryFee;
    };

    /** 끝까지 보유 중인 포지션을 i 봉 종가로 평가한 '보유 중' 거래 기록 (없으면 null). */
    acc.openTrade = (i, price) => {
      if (acc.dir === 0) return null;
      const qty = Math.abs(acc.shares);
      const pnl = acc.unrealized(price);
      return {
        direction: acc.dir > 0 ? '롱' : '숏',
        entryT: t[acc.entryIdx],
        entryPrice: acc.avgPrice,
        exitT: t[i],
        exitPrice: price,
        shares: qty,
        pnl,
        returnPct: pnl / (acc.avgPrice * qty),
        barsHeld: i - acc.entryIdx,
        exitReason: '보유 중',
        isOpen: true,
        fees: acc.entryFee,
      };
    };
    return acc;
  };

  /*
   * 규칙 전략 백테스트
   * - t 봉 종가의 신호는 t+1 봉 시가에 체결한다.
   * - 손절/익절은 봉 안의 고가·저가로 판정하고, 갭이 생기면 시가에 체결한다.
   *   같은 봉에서 둘 다 닿으면 손절로 본다.
   * - 손절/익절 후에는 신호가 한 번 바뀌기 전까지 같은 방향으로 재진입하지 않는다.
   * opts.startIndex: 지표·신호는 처음부터 계산하되 매매와 성과 측정은 이 봉부터 한다
   *   (리플레이 비교용). 결과 배열은 startIndex 부터 잘라서 돌려준다.
   */
  BT.runBacktest = function (d, strategy, params, cfgIn, opts) {
    const cfg = Object.assign(BT.defaultConfig(), cfgIn || {});
    const s0 = (opts && opts.startIndex) || 0;
    const n = d.close.length;
    if (n - s0 < 2) throw new Error('백테스트하려면 최소 2개 봉이 필요합니다.');
    if (!(cfg.positionSize > 0 && cfg.positionSize <= 1)) throw new Error('투입 비율은 0 초과 1 이하여야 합니다.');
    const sl = cfg.stopLoss > 0 ? cfg.stopLoss : null;
    const tp = cfg.takeProfit > 0 ? cfg.takeProfit : null;

    let signals = strategy.signals(d, params, cfg.allowShort).map((v) => (isNum(v) ? Math.sign(v) : 0));
    if (!cfg.allowShort) signals = signals.map((v) => Math.max(v, 0));
    const target = signals.map((_, i) => (i <= s0 ? 0 : signals[i - 1]));

    const { t, open: o, high: h, low: l, close: c } = d;
    const acc = BT.createAccount(cfg, t);
    let blocked = 0;
    const equity = [];
    const position = [];

    for (let i = s0; i < n; i++) {
      let desired = target[i];
      if (blocked && desired !== blocked) blocked = 0;
      if (blocked) desired = 0;
      if (desired !== acc.dir) {
        if (acc.dir !== 0) acc.close(i, o[i], 1, '신호');
        if (desired !== 0) acc.open(i, desired, o[i], cfg.positionSize);
      }

      if (acc.dir !== 0 && (sl || tp)) {
        const ep = acc.avgPrice;
        let px = null;
        let reason = null;
        if (acc.dir > 0) {
          if (sl && l[i] <= ep * (1 - sl)) [px, reason] = [Math.min(o[i], ep * (1 - sl)), '손절'];
          else if (tp && h[i] >= ep * (1 + tp)) [px, reason] = [Math.max(o[i], ep * (1 + tp)), '익절'];
        } else {
          if (sl && h[i] >= ep * (1 + sl)) [px, reason] = [Math.max(o[i], ep * (1 + sl)), '손절'];
          else if (tp && l[i] <= ep * (1 - tp)) [px, reason] = [Math.min(o[i], ep * (1 - tp)), '익절'];
        }
        if (px !== null) {
          blocked = acc.dir;
          acc.close(i, px, 1, reason);
        }
      }

      equity.push(acc.equity(c[i]));
      position.push(acc.dir);
    }

    const trades = acc.trades;
    const open = acc.openTrade(n - 1, c[n - 1]);
    if (open) trades.push(open);

    let data = d;
    let fills = acc.fills;
    if (s0 > 0) {
      data = {};
      for (const k of Object.keys(d)) data[k] = d[k].slice(s0);
      signals = signals.slice(s0);
      fills = fills.map((f) => Object.assign({}, f, { i: f.i - s0 }));
    }
    const tw = data.t;
    const benchmark = data.close.map((v) => (cfg.initialCapital * v) / data.close[0]);
    const ppy = BT.periodsPerYear(tw);
    return {
      config: cfg,
      data,
      signals,
      equity,
      position,
      trades,
      fills,
      benchmark,
      metrics: BT.computeMetrics(tw, equity, trades, position, ppy, cfg.riskFreeRate),
      benchmarkMetrics: BT.computeMetrics(tw, benchmark, null, benchmark.map(() => 1), ppy, cfg.riskFreeRate),
    };
  };

  // ------------------------------------------------------------------ 지표
  BT.METRIC_INFO = {
    final_equity: ['최종 자산', 'money'],
    total_return: ['총 수익률', 'pct'],
    cagr: ['연평균 수익률 (CAGR)', 'pct'],
    volatility: ['연 변동성', 'pct'],
    sharpe: ['샤프 지수', 'ratio'],
    sortino: ['소르티노 지수', 'ratio'],
    max_drawdown: ['최대 낙폭 (MDD)', 'pct'],
    max_drawdown_days: ['최장 낙폭 기간', 'days'],
    calmar: ['칼마 지수', 'ratio'],
    exposure: ['시장 노출 비율', 'pct'],
    num_trades: ['거래 횟수', 'int'],
    win_rate: ['승률', 'pct'],
    avg_win: ['평균 수익 거래', 'pct'],
    avg_loss: ['평균 손실 거래', 'pct'],
    profit_factor: ['손익비 (Profit Factor)', 'ratio'],
    avg_bars_held: ['평균 보유 기간 (봉)', 'ratio'],
  };

  BT.periodsPerYear = function (t) {
    if (t.length < 3) return 252;
    const diffs = [];
    for (let i = 1; i < t.length; i++) diffs.push((t[i] - t[i - 1]) / DAY);
    diffs.sort((a, b) => a - b);
    const m = diffs.length;
    const med = m % 2 ? diffs[(m - 1) / 2] : (diffs[m / 2 - 1] + diffs[m / 2]) / 2;
    if (med <= 1.5) return 252;
    if (med <= 8) return 52;
    if (med <= 40) return 12;
    return 4;
  };

  BT.drawdown = function (eq) {
    let peak = -Infinity;
    return eq.map((v) => {
      peak = Math.max(peak, v);
      return v / peak - 1;
    });
  };

  function maxDrawdownDays(t, eq) {
    let peak = -Infinity;
    let longest = 0;
    let start = null;
    for (let i = 0; i < eq.length; i++) {
      peak = Math.max(peak, eq[i]);
      const under = eq[i] < peak;
      if (under && start === null) start = t[i];
      else if (!under && start !== null) {
        longest = Math.max(longest, Math.floor((t[i] - start) / DAY));
        start = null;
      }
    }
    if (start !== null) longest = Math.max(longest, Math.floor((t[t.length - 1] - start) / DAY));
    return longest;
  }

  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

  /*
   * startValue: 첫 봉 이전의 자산 (생략하면 eq[0]). 리플레이처럼 첫 봉에서 이미 매매해
   * 비용이 빠진 경우 초기 자본을 넘겨 수익률·낙폭이 그 비용을 포함하게 한다.
   */
  BT.computeMetrics = function (t, eq, trades, position, ppy = 252, rf = 0, startValue) {
    if (startValue !== undefined) {
      eq = [startValue, ...eq];
      t = [t[0], ...t];
    }
    const start = eq[0];
    const end = eq[eq.length - 1];
    const totalReturn = end / start - 1;
    const years = (t[t.length - 1] - t[0]) / DAY / 365.25;
    const cagr = years > 0 && end > 0 ? Math.pow(end / start, 1 / years) - 1 : NaN;
    const rets = [];
    for (let i = 1; i < eq.length; i++) rets.push(eq[i] / eq[i - 1] - 1);
    let std = NaN;
    if (rets.length > 1) {
      const m = mean(rets);
      std = Math.sqrt(rets.reduce((s, r) => s + (r - m) ** 2, 0) / (rets.length - 1));
    }
    const excess = rets.map((r) => r - rf / ppy);
    const exMean = excess.length ? mean(excess) : NaN;
    const sharpe = std > 0 ? (exMean / std) * Math.sqrt(ppy) : NaN;
    const downside = excess.length ? Math.sqrt(mean(excess.map((r) => Math.min(r, 0) ** 2))) : NaN;
    const sortino = downside > 0 ? (exMean / downside) * Math.sqrt(ppy) : NaN;
    const mdd = Math.min(...BT.drawdown(eq));
    const m = {
      final_equity: end,
      total_return: totalReturn,
      cagr,
      volatility: std * Math.sqrt(ppy),
      sharpe,
      sortino,
      max_drawdown: mdd,
      max_drawdown_days: maxDrawdownDays(t, eq),
      calmar: mdd < 0 && isNum(cagr) ? cagr / Math.abs(mdd) : NaN,
      exposure: position.filter((p) => p !== 0).length / position.length,
    };
    if (!trades) {
      return Object.assign(m, { num_trades: NaN, win_rate: NaN, avg_win: NaN, avg_loss: NaN, profit_factor: NaN, avg_bars_held: NaN });
    }
    const closed = trades.filter((x) => !x.isOpen);
    const wins = closed.filter((x) => x.pnl > 0);
    const losses = closed.filter((x) => x.pnl <= 0);
    const gw = wins.reduce((s, x) => s + x.pnl, 0);
    const gl = -losses.reduce((s, x) => s + x.pnl, 0);
    return Object.assign(m, {
      num_trades: closed.length,
      win_rate: closed.length ? wins.length / closed.length : NaN,
      avg_win: wins.length ? mean(wins.map((x) => x.returnPct)) : NaN,
      avg_loss: losses.length ? mean(losses.map((x) => x.returnPct)) : NaN,
      profit_factor: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN,
      avg_bars_held: closed.length ? mean(closed.map((x) => x.barsHeld)) : NaN,
    });
  };

  BT.formatMetric = function (key, v) {
    const kind = (BT.METRIC_INFO[key] || ['', 'ratio'])[1];
    if (v === null || v === undefined || Number.isNaN(v)) return '-';
    if (v === Infinity) return '∞';
    const f = (x, d) => x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    if (kind === 'pct') return f(v * 100, 2) + '%';
    if (kind === 'money') return '$' + f(v, 0);
    if (kind === 'int') return f(v, 0);
    if (kind === 'days') return f(v, 0) + '일';
    return f(v, 2);
  };

  /** 연도 × 월 수익률. { years: [2020, ...], rows: [[1월..12월, 연간], ...] } (값 없는 칸은 NaN) */
  BT.periodReturns = function (t, eq) {
    const monthLast = new Map();
    const yearLast = new Map();
    for (let i = 0; i < t.length; i++) {
      const dt = new Date(t[i]);
      const y = dt.getUTCFullYear();
      monthLast.set(y * 100 + dt.getUTCMonth(), eq[i]);
      yearLast.set(y, eq[i]);
    }
    const years = [...yearLast.keys()];
    const rows = years.map(() => new Array(13).fill(NaN));
    let prev = eq[0];
    for (const [ym, v] of monthLast) {
      const y = Math.floor(ym / 100);
      rows[years.indexOf(y)][ym % 100] = v / prev - 1;
      prev = v;
    }
    prev = eq[0];
    years.forEach((y, k) => {
      rows[k][12] = yearLast.get(y) / prev - 1;
      prev = yearLast.get(y);
    });
    return { years, rows };
  };

  // ------------------------------------------------------------------ 데이터
  const ALIASES = {
    open: 'open', high: 'high', low: 'low', close: 'close', 'adj close': 'adj', adj_close: 'adj', adjclose: 'adj',
    volume: 'volume', vol: 'volume', date: 'date', datetime: 'date', timestamp: 'date', time: 'date',
  };

  function splitCsvLine(line) {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') {
        out.push(cur);
        cur = '';
      } else cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim());
  }

  function parseDate(s) {
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
    const v = Date.parse(s);
    if (Number.isNaN(v)) return NaN;
    const dt = new Date(v);
    return Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate());
  }

  /** 열 이름이 제각각인 행 목록을 표준 데이터로 바꾼다 (정렬, 중복 제거, 수정주가 반영). */
  BT.normalizeRows = function (rows, adjust = true) {
    if (!rows.length) throw new Error('데이터가 비어 있습니다.');
    const hasAdj = rows.some((r) => isNum(r.adj));
    let out = rows.map((r) => {
      let close = isNum(r.close) ? r.close : r.adj;
      let open = isNum(r.open) ? r.open : close;
      let high = isNum(r.high) ? r.high : Math.max(open, close);
      let low = isNum(r.low) ? r.low : Math.min(open, close);
      if (adjust && hasAdj && isNum(r.adj) && isNum(r.close) && r.close !== 0) {
        const k = r.adj / r.close;
        [open, high, low, close] = [open * k, high * k, low * k, close * k];
      }
      return { t: r.t, open, high, low, close, volume: isNum(r.volume) ? r.volume : 0 };
    });
    out = out.filter((r) => isNum(r.t) && [r.open, r.high, r.low, r.close].every((v) => isNum(v) && v > 0));
    out.sort((a, b) => a.t - b.t);
    const dedup = [];
    for (const r of out) {
      if (dedup.length && dedup[dedup.length - 1].t === r.t) dedup[dedup.length - 1] = r;
      else dedup.push(r);
    }
    if (!dedup.length) throw new Error('유효한 가격 데이터가 없습니다. Date, Open, High, Low, Close 열이 있는지 확인하세요.');
    return {
      t: dedup.map((r) => r.t),
      open: dedup.map((r) => r.open),
      high: dedup.map((r) => r.high),
      low: dedup.map((r) => r.low),
      close: dedup.map((r) => r.close),
      volume: dedup.map((r) => r.volume),
    };
  };

  BT.parseCSV = function (text, adjust = true) {
    const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) throw new Error('CSV 에 데이터 행이 없습니다.');
    const header = splitCsvLine(lines[0]).map((h) => ALIASES[h.toLowerCase()] || h.toLowerCase());
    let dateCol = header.indexOf('date');
    if (dateCol < 0) dateCol = 0;
    if (!header.includes('close') && !header.includes('adj')) throw new Error('Close(종가) 열이 없습니다.');
    const rows = lines.slice(1).map((line) => {
      const cells = splitCsvLine(line);
      const r = { t: parseDate(cells[dateCol] || '') };
      header.forEach((h, k) => {
        if (k !== dateCol && ['open', 'high', 'low', 'close', 'adj', 'volume'].includes(h)) {
          const v = parseFloat((cells[k] || '').replace(/[$,]/g, ''));
          r[h] = Number.isNaN(v) ? NaN : v;
        }
      });
      return r;
    });
    return BT.normalizeRows(rows, adjust);
  };

  /** GitHub Actions 가 만든 JSON ({d:[날짜], o,h,l,c,v}) 을 읽는다. */
  BT.fromCompactJSON = function (j) {
    return {
      t: j.d.map(parseDate),
      open: j.o.slice(),
      high: j.h.slice(),
      low: j.l.slice(),
      close: j.c.slice(),
      volume: (j.v || j.c.map(() => 0)).slice(),
    };
  };

  BT.slice = function (d, fromT, toT) {
    let a = 0;
    while (a < d.t.length && d.t[a] < fromT) a++;
    let b = d.t.length;
    while (b > a && d.t[b - 1] > toT) b--;
    const out = {};
    for (const k of Object.keys(d)) out[k] = d[k].slice(a, b);
    return out;
  };

  /** 기하 브라운 운동으로 만든 가상 일봉 (데모용, 실제 종목 아님). */
  BT.sampleData = function (nDays = 2000, seed = 11) {
    let s = seed >>> 0;
    const rand = () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let x = s;
      x = Math.imul(x ^ (x >>> 15), x | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    const t = [];
    let day = Date.UTC(2017, 0, 2);
    while (t.length < nDays) {
      const wd = new Date(day).getUTCDay();
      if (wd !== 0 && wd !== 6) t.push(day);
      day += DAY;
    }
    const dt = 1 / 252;
    const d = { t, open: [], high: [], low: [], close: [], volume: [] };
    let prev = 100;
    let vol = 0.25;
    for (let i = 0; i < nDays; i++) {
      if (i % 60 === 0) vol = 0.25 * [0.6, 1.0, 1.6][Math.floor(rand() * 3)];
      const close = prev * Math.exp((0.1 - 0.5 * vol * vol) * dt + vol * Math.sqrt(dt) * normal());
      const open = prev * Math.exp(vol * Math.sqrt(dt) * 0.3 * normal());
      const span = Math.abs(vol * Math.sqrt(dt) * 0.6 * normal());
      d.open.push(open);
      d.close.push(close);
      d.high.push(Math.max(open, close) * (1 + span));
      d.low.push(Math.min(open, close) * (1 - span));
      d.volume.push(Math.round(1e6 + rand() * 4e6));
      prev = close;
    }
    return d;
  };

  BT.fmtDate = (ms) => new Date(ms).toISOString().slice(0, 10);
  BT.parseDate = parseDate;
})(typeof window !== 'undefined' ? window : globalThis);
