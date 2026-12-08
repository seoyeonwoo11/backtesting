/*
 * 리플레이 가상매매 (화면과 무관한 계산만).
 *
 * 신호를 만드는 쪽만 다르다: 규칙 전략 대신 사용자가 매수/매도를 누른다.
 * 체결·수수료·슬리피지는 BT.createAccount, 성과 지표는 BT.computeMetrics,
 * 비교용 규칙 전략은 BT.runBacktest(startIndex) 를 그대로 쓴다.
 *
 * 미래 정보 차단: 화면에 넘기는 데이터는 언제나 view() 가 0~현재 캔들까지만 잘라서
 * 새 배열로 만든 것이고, 지표도 그 잘린 데이터로 계산한다.
 */
(function (root) {
  'use strict';
  const BT = (root.BT = root.BT || {});
  const STORE_KEY = 'bt.replay.sessions.v1';
  const MAX_SAVED = 100;

  /** 시작 지점 앞에 최소한 남겨 둘 과거 캔들 수 (지표 워밍업). */
  BT.replayMinHistory = function (strategy, params) {
    const longest = Math.max(0, ...Object.values(params || {}).filter((v) => Number.isFinite(v)));
    return Math.max(60, Math.ceil(longest) + 10);
  };

  const money = (v) => '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  class ReplaySession {
    /**
     * opts = { data, label, strategy, params, config, startIndex, hide }
     */
    constructor(opts) {
      const { data, startIndex } = opts;
      if (!(startIndex >= 1 && startIndex < data.t.length - 1)) throw new Error('시작 지점이 데이터 범위를 벗어났습니다.');
      this._data = data; // 전체 데이터 (화면에는 절대 그대로 넘기지 않는다)
      this.label = opts.label;
      this.strategy = opts.strategy;
      this.params = opts.params;
      this.config = Object.assign(BT.defaultConfig(), opts.config, { allowShort: false });
      this.hide = !!opts.hide;
      this.start = startIndex;
      this.cursor = startIndex;
      this.acc = BT.createAccount(this.config, data.t);
      this.equity = [];
      this.position = [];
      this.finished = false;
      this.mark();
    }

    get lastIndex() {
      return this._data.t.length - 1;
    }

    canAdvance() {
      return !this.finished && this.cursor < this.lastIndex;
    }

    /** 0 ~ 현재 캔들까지의 데이터 사본. */
    view() {
      const out = {};
      for (const k of Object.keys(this._data)) out[k] = this._data[k].slice(0, this.cursor + 1);
      return out;
    }

    price() {
      return this._data.close[this.cursor];
    }

    /** 현재 캔들 종가 기준으로 자산을 다시 평가한다 (매매 직후에도 호출). */
    mark() {
      const k = this.cursor - this.start;
      this.equity[k] = this.acc.equity(this.price());
      this.position[k] = this.acc.dir;
    }

    next() {
      if (!this.canAdvance()) return false;
      this.cursor++;
      this.mark();
      return true;
    }

    /** 현금의 ratio 만큼 현재 캔들 종가에 매수. */
    buy(ratio) {
      this.assertActive();
      const fill = this.acc.open(this.cursor, 1, this.price(), ratio, { action: '매수', memo: '' });
      if (!fill) throw new Error('현금이 부족해 매수할 수 없습니다.');
      this.mark();
      return fill;
    }

    /** 보유 수량의 ratio 만큼 현재 캔들 종가에 매도. */
    sell(ratio) {
      this.assertActive();
      if (this.acc.dir === 0) throw new Error('보유한 주식이 없습니다.');
      const fill = this.acc.close(this.cursor, this.price(), ratio, '매도', { memo: '' });
      if (!fill) throw new Error('매도할 수량이 1주 미만입니다. 비율을 높이거나 소수점 주식을 허용하세요.');
      this.mark();
      return fill;
    }

    /**
     * 금액만큼 매수. 수수료·슬리피지를 포함해 amount 달러 안에서 살 수 있는 만큼 산다.
     * 비율 매수와 같은 acc.open 을 쓰고, 금액을 현금 대비 비율로 바꿔 넘길 뿐이다.
     */
    buyAmount(amount) {
      this.assertActive();
      const x = Number(amount);
      if (!(x > 0) || !Number.isFinite(x)) throw new Error('매매 금액을 입력하세요.');
      const cash = this.acc.cash;
      if (x > cash + 1e-9) throw new Error(`현금(${money(cash)})보다 큰 금액입니다.`);
      return this.buy(Math.min(1, x / cash));
    }

    /**
     * 금액만큼 매도. 현재가(마지막 캔들 종가) 기준으로 amount 달러어치 수량을 판다
     * (실제 받는 돈은 슬리피지·수수료만큼 적다). 비율 매도와 같은 acc.close 를 쓴다.
     */
    sellAmount(amount) {
      this.assertActive();
      const x = Number(amount);
      if (!(x > 0) || !Number.isFinite(x)) throw new Error('매매 금액을 입력하세요.');
      const held = Math.abs(this.acc.shares);
      if (!held) throw new Error('보유한 주식이 없습니다.');
      const p = this.price();
      if (x > held * p * (1 + 1e-9)) throw new Error(`보유 주식 평가액(${money(held * p)})보다 큰 금액입니다.`);
      let qty = x / p;
      if (!this.config.fractionalShares) qty = Math.floor(qty + 1e-9);
      if (qty <= 0) throw new Error(`1주 가격(${money(p)})보다 작은 금액입니다.`);
      return this.sellShares(Math.min(qty, held));
    }

    checkShares(n) {
      const q = Number(n);
      if (!(q > 0) || !Number.isFinite(q)) throw new Error('매매 수량을 입력하세요.');
      if (!this.config.fractionalShares && Math.abs(q - Math.round(q)) > 1e-9) throw new Error('수량은 정수로 입력하세요. 소수점 주식은 왼쪽 매매 설정에서 허용할 수 있습니다.');
      return this.config.fractionalShares ? q : Math.round(q);
    }

    /**
     * n주 매수. acc.open 은 (현금 × 비율 − 건당 수수료) 로 살 수 있는 만큼 사므로,
     * n주 값(슬리피지·수수료 포함)에 반 주 몫을 더한 금액을 비율로 넘겨 내림해도 정확히 n주가 되게 한다.
     */
    buyShares(n) {
      this.assertActive();
      const q = this.checkShares(n);
      const c = this.config;
      const unit = this.price() * (1 + c.slippage) * (1 + c.commission); // 1주에 드는 돈 (건당 수수료 제외)
      const need = q * unit + c.commissionFixed;
      const cash = this.acc.cash;
      if (need > cash + 1e-9) throw new Error(`${q}주를 사려면 ${money(need)}이 필요합니다. 현금은 ${money(cash)}입니다.`);
      const budget = c.fractionalShares ? need : Math.min(cash, need + 0.5 * unit);
      return this.buy(Math.min(1, budget / cash));
    }

    /** n주 매도 (보유 수량을 넘으면 오류). */
    sellShares(n) {
      this.assertActive();
      const q = this.checkShares(n);
      const held = Math.abs(this.acc.shares);
      if (!held) throw new Error('보유한 주식이 없습니다.');
      if (q > held + 1e-9) throw new Error(`보유 수량(${held}주)보다 많습니다.`);
      if (q >= held - 1e-9) return this.sell(1);
      // acc.close 는 보유 수량 × 비율을 내림한다: 정수 주식이면 0.5주를 더해 부동소수점 오차로 1주가 깎이지 않게 한다
      return this.sell(this.config.fractionalShares ? q / held : (q + 0.5) / held);
    }

    setMemo(fill, text) {
      fill.memo = String(text || '').slice(0, 200);
    }

    assertActive() {
      if (this.finished) throw new Error('이미 끝난 세션입니다.');
    }

    status() {
      const p = this.price();
      const a = this.acc;
      const total = a.equity(p);
      return {
        index: this.cursor - this.start, // 세션 시작 후 몇 번째 캔들인지 (0부터)
        price: p,
        shares: Math.abs(a.shares),
        avgPrice: a.dir ? a.avgPrice : NaN,
        unrealized: a.unrealized(p),
        cash: a.cash,
        equity: total,
        returnPct: total / this.config.initialCapital - 1,
        canAdvance: this.canAdvance(),
      };
    }

    /** 세션을 끝내고 같은 구간의 내 결과 / 규칙 전략 / 단순 보유를 계산한다. */
    finish() {
      this.finished = true;
      const s = this.start;
      const e = this.cursor;
      const d = this._data;
      const t = d.t.slice(s, e + 1);
      const ppy = BT.periodsPerYear(t);
      const rf = this.config.riskFreeRate;

      const myTrades = this.acc.trades.slice();
      const open = this.acc.openTrade(e, d.close[e]);
      if (open) myTrades.push(open);
      const mine = {
        equity: this.equity.slice(),
        trades: myTrades,
        metrics: BT.computeMetrics(t, this.equity, myTrades, this.position, ppy, rf, this.config.initialCapital),
      };

      let rule = null;
      let hold = null;
      if (e > s) {
        const upto = {};
        for (const k of Object.keys(d)) upto[k] = d[k].slice(0, e + 1);
        const r = BT.runBacktest(upto, this.strategy, this.params, this.config, { startIndex: s });
        rule = { equity: r.equity, trades: r.trades, fills: r.fills.map((f) => ({ ...f, i: f.i + s })), metrics: r.metrics };
        hold = { equity: r.benchmark, metrics: r.benchmarkMetrics };
      }

      return {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        savedAt: new Date().toISOString(),
        label: this.label,
        hidden: this.hide,
        strategy: { key: this.strategy.key, name: this.strategy.name, params: this.params },
        config: this.config,
        start: s,
        t,
        bars: {
          // 세션 구간 + 시작 전 과거 일부 (다시 볼 때 가격 차트용)
          from: Math.max(0, s - 60),
          t: d.t.slice(Math.max(0, s - 60), e + 1),
          open: d.open.slice(Math.max(0, s - 60), e + 1),
          high: d.high.slice(Math.max(0, s - 60), e + 1),
          low: d.low.slice(Math.max(0, s - 60), e + 1),
          close: d.close.slice(Math.max(0, s - 60), e + 1),
          volume: d.volume ? d.volume.slice(Math.max(0, s - 60), e + 1) : undefined,
        },
        fills: this.acc.fills.map((f) => ({ ...f })),
        mine,
        rule,
        hold,
      };
    }
  }
  BT.ReplaySession = ReplaySession;

  // ------------------------------------------------------------ 저장
  function storage() {
    try {
      return root.localStorage || null;
    } catch (_) {
      return null;
    }
  }

  BT.replayStore = {
    list() {
      try {
        const raw = storage() && storage().getItem(STORE_KEY);
        const arr = raw ? JSON.parse(raw, (k, v) => (v === 'NaN' ? NaN : v === 'Infinity' ? Infinity : v)) : [];
        return Array.isArray(arr) ? arr : [];
      } catch (_) {
        return [];
      }
    },
    /** 저장에 성공하면 true. 용량이 차면 오래된 세션부터 지우고 다시 시도한다. */
    save(result) {
      const st = storage();
      if (!st) return false;
      let all = [result, ...this.list().filter((r) => r.id !== result.id)].slice(0, MAX_SAVED);
      const enc = (v) => JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));
      while (all.length) {
        try {
          st.setItem(STORE_KEY, enc(all));
          return true;
        } catch (_) {
          if (all.length === 1) return false;
          all = all.slice(0, -1);
        }
      }
      return false;
    },
    remove(id) {
      try {
        const st = storage();
        if (!st) return;
        st.setItem(STORE_KEY, JSON.stringify(this.list().filter((r) => r.id !== id)));
      } catch (_) {
        /* 저장소를 못 쓰면 무시 */
      }
    },
    clear() {
      try {
        storage() && storage().removeItem(STORE_KEY);
      } catch (_) {
        /* 무시 */
      }
    },
  };

  /** 저장된 모든 세션의 청산 거래로 누적 승률과 평균 손익비(평균 수익률 ÷ 평균 손실률)를 낸다. */
  BT.replayStats = function (sessions) {
    const closed = sessions.flatMap((s) => (s.mine && s.mine.trades ? s.mine.trades.filter((x) => !x.isOpen) : []));
    const wins = closed.filter((x) => x.pnl > 0);
    const losses = closed.filter((x) => x.pnl <= 0);
    const avg = (a) => (a.length ? a.reduce((p, x) => p + x.returnPct, 0) / a.length : NaN);
    const avgWin = avg(wins);
    const avgLoss = avg(losses);
    const beatRule = sessions.filter((s) => s.rule && s.mine.metrics.total_return > s.rule.metrics.total_return).length;
    return {
      sessions: sessions.length,
      trades: closed.length,
      winRate: closed.length ? wins.length / closed.length : NaN,
      avgWin,
      avgLoss,
      payoff: avgLoss < 0 ? avgWin / Math.abs(avgLoss) : wins.length ? Infinity : NaN,
      beatRule,
      comparable: sessions.filter((s) => s.rule).length,
    };
  };
})(typeof window !== 'undefined' ? window : globalThis);
