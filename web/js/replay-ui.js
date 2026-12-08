/* 리플레이 가상매매 화면. 계산은 replay.js(BT.ReplaySession) 가 하고 여기서는 그리기와 입력만 맡는다. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const U = () => BT.app.util;
  const OVERLAY_COLORS = ['--series-3', '--series-4', '--series-5', '--series-7'];
  const ENTITY = {
    mine: { name: '내 매매', color: '--series-3' },
    rule: { name: '규칙 전략', color: '--series-1' }, // 결과 탭의 '전략' 과 같은 색
    hold: { name: '단순 보유', color: '--series-2' }, // 결과 탭의 '매수 후 보유' 와 같은 색
  };

  const ui = {
    session: null,
    timer: null,
    tab: 'result',
    viewing: null, // 결과 화면에 띄운 세션
    charts: {},
    drawings: [], // 진행 중 세션에 우클릭으로 그은 선 (봉 위치는 데이터 전체 기준)
    inputMode: 'amount', // 입력 칸이 금액('amount')인지 수량('shares')인지
  };

  /**
   * 일봉 보기를 tf 단위 봉으로 묶는다. week 는 월~일을 한 봉으로 (지금 주는 현재 캔들까지만 모인 봉).
   * first/last 는 각 봉에 들어간 첫/마지막 일봉 번호.
   */
  function bucketBars(v, tf) {
    const n = v.t.length;
    const vol = v.volume || [];
    const out = { t: [], open: [], high: [], low: [], close: [], volume: [], first: [], last: [], ofDay: new Array(n) };
    let key = null;
    for (let i = 0; i < n; i++) {
      const k = tf === 'week' ? Math.floor((v.t[i] / 86400000 + 3) / 7) : i; // 1970-01-01 은 목요일: +3 으로 월요일 시작
      if (k !== key) {
        key = k;
        out.t.push(v.t[i]);
        out.open.push(v.open[i]);
        out.high.push(v.high[i]);
        out.low.push(v.low[i]);
        out.close.push(v.close[i]);
        out.volume.push(vol[i] || 0);
        out.first.push(i);
        out.last.push(i);
      } else {
        const b = out.t.length - 1;
        out.high[b] = Math.max(out.high[b], v.high[i]);
        out.low[b] = Math.min(out.low[b], v.low[i]);
        out.close[b] = v.close[i];
        out.volume[b] += vol[i] || 0;
        out.last[b] = i;
      }
      out.ofDay[i] = out.t.length - 1;
    }
    return out;
  }

  /**
   * 선의 위치(일봉 번호) ↔ 화면 봉 번호. 각 봉의 마지막 일봉을 기준점으로 잇고, 양 끝 밖은 평균 간격으로 늘린다.
   * 일봉이면 그대로 (번호 − off) 가 된다.
   */
  function axisMap(anchors, off) {
    const K = anchors.length;
    const slope = K > 1 ? (anchors[K - 1] - anchors[0]) / (K - 1) : 1;
    const toBar = (d) => {
      if (d <= anchors[0]) return (d - anchors[0]) / slope;
      if (d >= anchors[K - 1]) return K - 1 + (d - anchors[K - 1]) / slope;
      let lo = 0;
      let hi = K - 1;
      while (hi - lo > 1) {
        const m = (lo + hi) >> 1;
        if (anchors[m] <= d) lo = m;
        else hi = m;
      }
      return lo + (d - anchors[lo]) / (anchors[hi] - anchors[lo]);
    };
    const toDay = (b) => {
      if (b <= 0) return anchors[0] + b * slope;
      if (b >= K - 1) return anchors[K - 1] + (b - (K - 1)) * slope;
      const lo = Math.floor(b);
      return anchors[lo] + (b - lo) * (anchors[lo + 1] - anchors[lo]);
    };
    return { toLocal: (d) => toBar(d) - off, fromLocal: (x) => toDay(x + off) };
  }

  function chart(id) {
    if (!ui.charts[id]) ui.charts[id] = new BT.charts.TimeChart($(id));
    return ui.charts[id];
  }

  const ratioMode = () => document.querySelector('input[name="rp-ratio"]:checked').value; // '0.25' | '0.5' | '1' | 'amount' | 'shares'
  const rel = (i, start) => {
    const k = i - start;
    return k === 0 ? 'D0' : `D${k > 0 ? '+' : ''}${k}`;
  };

  // ------------------------------------------------------------ 화면 전환
  function showPanel(name) {
    $('rp-setup').hidden = name !== 'setup';
    $('rp-play').hidden = name !== 'play';
    $('rp-result').hidden = name !== 'result';
    if (name === 'setup') refreshSetup();
  }

  function onTab(name) {
    ui.tab = name;
    if (name === 'replay' && !ui.session && $('rp-result').hidden) showPanel('setup');
    if (name === 'replay') redraw();
  }

  // ------------------------------------------------------------ 시작 전
  function refreshSetup() {
    $('rp-setup-msg').textContent = '';
    let ctx;
    try {
      ctx = BT.app.context();
    } catch (err) {
      $('rp-context').textContent = '';
      $('rp-range-hint').textContent = err.message;
      $('rp-start').disabled = true;
      renderHistory();
      return;
    }
    const d = ctx.data;
    const n = d.t.length;
    const minHist = BT.replayMinHistory(ctx.strategy, ctx.params);
    const pool = BT.app.tickerSymbols();
    const canPick = pool.length > 1;
    $('rp-rand-ticker').disabled = !canPick;
    const randTicker = canPick && $('rp-rand-ticker').checked;
    const randDate = $('rp-rand-date').checked;
    $('rp-date-field').hidden = randDate;
    const ok = n - minHist >= 3;
    $('rp-start').disabled = !ok && !randTicker;
    $('rp-context').textContent = ctx.config.allowShort ? '리플레이에서는 공매도 없이 매수만 할 수 있습니다.' : '';
    let hint;
    if (randTicker) {
      // 종목마다 기간이 달라 날짜 칸을 막지 않는다. 고른 날짜에 데이터가 있는 종목 중에서 뽑는다.
      $('rp-date').removeAttribute('min');
      $('rp-date').removeAttribute('max');
      if (!$('rp-date').value && ok) $('rp-date').value = BT.fmtDate(d.t[minHist]);
      hint = randDate
        ? `받아 둔 ${pool.length}개 종목 중 하나와 시작일을 무작위로 고릅니다.`
        : `받아 둔 ${pool.length}개 종목 중 이 날짜에 시작할 수 있는 종목을 무작위로 고릅니다.`;
    } else if (ok) {
      const lo = BT.fmtDate(d.t[minHist]);
      const hi = BT.fmtDate(d.t[n - 2]);
      $('rp-date').min = lo;
      $('rp-date').max = hi;
      if (!$('rp-date').value || $('rp-date').value < lo || $('rp-date').value > hi) $('rp-date').value = lo;
      hint = randDate
        ? `${ctx.label}, ${lo} ~ ${hi} 사이에서 시작일을 무작위로 고릅니다.`
        : `${ctx.label}, ${lo} ~ ${hi} 사이에서 시작할 수 있습니다.`;
    } else {
      hint = `데이터가 너무 짧습니다. 지표 계산에 최소 ${minHist}개 캔들이 필요합니다.`;
    }
    $('rp-range-hint').textContent = hint;
    renderHistory();
  }

  /**
   * 시작 캔들 위치. want가 없으면 무작위(가능하면 20캔들 이상 남김), 있으면 그 날짜 이후 첫 캔들.
   * 시작할 수 없으면 오류 문구를 돌려준다.
   */
  function pickStart(d, minHist, want) {
    const n = d.t.length;
    if (n - minHist < 3) return { err: `데이터가 너무 짧습니다. 지표 계산에 최소 ${minHist}개 캔들이 필요합니다.` };
    if (want == null) {
      const maxStart = Math.max(minHist, n - 21);
      return { start: minHist + Math.floor(Math.random() * (maxStart - minHist + 1)) };
    }
    let start = d.t.findIndex((x) => x >= want);
    if (start < 0 || start > n - 2) return { err: `${BT.fmtDate(d.t[n - 2])} 이전 날짜를 고르세요.` };
    if (start < minHist) return { err: `지표 계산에 필요한 과거 캔들이 부족합니다. ${BT.fmtDate(d.t[minHist])} 이후로 고르세요.` };
    return { start };
  }

  /** 무작위 종목: 받아 둔 종목을 섞어서, 그 조건으로 시작할 수 있는 첫 종목. 종목명은 화면에 쓰지 않는다. */
  async function pickRandomTicker(ctx, minHist, want) {
    const pool = BT.app.tickerSymbols();
    for (let k = pool.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [pool[k], pool[j]] = [pool[j], pool[k]];
    }
    for (const sym of pool) {
      let data;
      try {
        data = await BT.app.loadSymbol(sym);
      } catch (_) {
        continue; // 파일이 없는 종목은 건너뜀
      }
      const r = pickStart(data, minHist, want);
      if (r.err == null) return { ctx: { ...ctx, data, label: sym }, start: r.start };
    }
    throw new Error(want == null ? '리플레이할 만큼 긴 종목이 없습니다.' : '그 날짜에 시작할 수 있는 종목이 없습니다. 다른 날짜를 고르세요.');
  }

  async function startSession() {
    if (ui.starting) return;
    ui.starting = true;
    $('rp-start').disabled = true;
    try {
      let ctx = BT.app.context();
      const minHist = BT.replayMinHistory(ctx.strategy, ctx.params);
      let want = null;
      if (!$('rp-rand-date').checked) {
        want = BT.parseDate($('rp-date').value);
        if (!Number.isFinite(want)) throw new Error('시작일을 고르세요.');
      }
      let start;
      if (BT.app.tickerSymbols().length > 1 && $('rp-rand-ticker').checked) {
        ({ ctx, start } = await pickRandomTicker(ctx, minHist, want));
      } else {
        const r = pickStart(ctx.data, minHist, want);
        if (r.err != null) throw new Error(r.err);
        start = r.start;
      }
      ui.session = new BT.ReplaySession({ ...ctx, startIndex: start, hide: $('rp-hide').checked });
      ui.drawings = [];
      BT.app.lock(ui.session.hide);
      // 시작 화면의 기간 안내·지난 세션 목록도 지운다 (돌아올 때 다시 그림)
      for (const id of ['rp-range-hint', 'rp-context', 'rp-stats', 'rp-history']) $(id).replaceChildren();
      $('rp-msg').textContent = '';
      showPanel('play');
      renderPlay();
      $('rp-next').focus();
    } catch (err) {
      $('rp-setup-msg').textContent = err.message || String(err);
      $('rp-start').disabled = false;
    } finally {
      ui.starting = false;
    }
  }

  // ------------------------------------------------------------ 진행 중
  function timeLabel(i) {
    const s = ui.session;
    return s.hide ? rel(i, s.start) : BT.fmtDate(s._data.t[i]);
  }

  function renderPlay() {
    const s = ui.session;
    if (!s) return;
    const st = s.status();
    const u = U();
    const pct = (v) => `${v >= 0 ? '+' : ''}${u.fmtNum(v * 100, 2)}%`;
    const cls = (v) => (v > 0 ? 'good' : v < 0 ? 'bad' : '');
    const cards = [
      ['보유 수량', `${u.fmtNum(st.shares, st.shares % 1 ? 2 : 0)}주`, ''],
      ['평균 단가', Number.isFinite(st.avgPrice) ? u.fmtPrice(st.avgPrice) : '-', ''],
      ['평가손익', `${st.unrealized < 0 ? '−' : ''}$${u.fmtNum(Math.abs(st.unrealized), 2)}`, st.shares ? `<div class="delta ${cls(st.unrealized)}">${pct(st.unrealized / (st.avgPrice * st.shares))}</div>` : ''],
      ['현금', u.fmtMoney(st.cash), ''],
      ['총자산', u.fmtMoney(st.equity), `<div class="delta ${cls(st.returnPct)}">${pct(st.returnPct)} <span class="muted">시작 대비</span></div>`],
      ['현재가 (종가)', u.fmtPrice(st.price), `<div class="delta">${st.index + 1}번째 캔들${s.hide ? '' : ', ' + BT.fmtDate(s._data.t[s.cursor])}</div>`],
    ];
    $('rp-status').innerHTML = cards
      .map(([l, v, extra]) => `<div class="kpi"><div class="label">${l}</div><div class="value">${v}</div>${extra || '<div class="delta">&nbsp;</div>'}</div>`)
      .join('');
    $('rp-chart-title').textContent = s.hide ? `숨긴 종목 (${rel(s.cursor, s.start)})` : `${s.label} ${BT.fmtDate(s._data.t[s.cursor])}`;
    $('rp-next').disabled = !st.canAdvance;
    $('rp-sell').disabled = st.shares === 0;
    if (!st.canAdvance) {
      stopAuto();
      setMsg('데이터의 마지막 캔들입니다. 세션을 종료해 결과를 확인하세요.', true);
    }
    renderPlayChart();
    renderLog($('rp-log'), s.acc.fills, (i) => timeLabel(i));
  }

  function renderPlayChart() {
    const s = ui.session;
    if (!s || $('rp-play').hidden) return;
    const v = s.view(); // 0 ~ 현재 캔들까지만
    const lines = s.strategy.indicators(v, s.params); // 보이는 구간으로만 지표 계산 (일봉 기준)
    const tf = $('rp-tf').value;
    const bars = bucketBars(v, tf);
    const n = bars.t.length;
    const w = Number($('rp-window').value);
    const off = Math.max(0, n - w);
    const cut = (arr) => arr.slice(off);
    const atBar = (arr) => bars.last.map((i) => arr[i]); // 지표는 각 봉의 마지막 날 값
    const overlays = lines.filter((x) => x.overlay);
    const lowers = lines.filter((x) => !x.overlay);
    const u = U();
    const markers = s.acc.fills
      .filter((f) => bars.ofDay[f.i] >= off)
      .map((f) => ({
        i: bars.ofDay[f.i] - off,
        y: f.side === 'buy' ? bars.low[bars.ofDay[f.i]] : bars.high[bars.ofDay[f.i]],
        dir: f.side === 'buy' ? 'up' : 'down',
        color: f.side === 'buy' ? '--buy' : '--sell',
        legend: f.side === 'buy' ? '내 매수' : '내 매도',
        label: `${f.side === 'buy' ? '매수' : '매도'} ${u.fmtPrice(f.price)} × ${u.fmtNum(f.shares, f.shares % 1 ? 2 : 0)}주${f.memo ? ', 메모: ' + u.esc(f.memo) : ''}`,
      }));
    const xs = s.hide ? { labels: cut(bars.first.map((i) => rel(i, s.start))) } : { t: cut(bars.t) };
    const panels = [
      {
        weight: 2.6,
        yLabel: '가격 ($)',
        fmt: u.fmtPrice,
        series: [
          { name: tf === 'week' ? '주봉' : '캔들', kind: 'candle', color: '--price', up: '--candle-up', down: '--candle-down', open: cut(bars.open), high: cut(bars.high), low: cut(bars.low), close: cut(bars.close), values: cut(bars.close) },
          ...overlays.map((x, k) => ({ name: x.name, values: cut(atBar(x.values)), color: OVERLAY_COLORS[k % OVERLAY_COLORS.length], width: 1.4 })),
        ],
        markers,
      },
    ];
    const volPanel = volumePanel(cut(bars.volume), cut(bars.open), cut(bars.close));
    if (volPanel) panels.push(volPanel);
    if (lowers.length) {
      panels.push({
        weight: 1,
        fmt: (x) => u.fmtNum(x, 2),
        hlines: lowers.flatMap((x) => x.levels || []),
        series: lowers.map((x, k) => ({ name: x.name, values: cut(atBar(x.values)), color: OVERLAY_COLORS[k % OVERLAY_COLORS.length], width: 1.4 })),
      });
    }
    chart('rp-chart').setData({
      ...xs,
      xName: '',
      height: (lowers.length ? 500 : 420) + (volPanel ? 90 : 0),
      panels,
      padRight: Math.max(2, Math.round(Math.min(w, n) * 0.05)), // 현재 캔들이 오른쪽 끝에 붙지 않게
      drawings: ui.drawings,
      ...axisMap(bars.last, off),
      editable: true,
      onDrawingsChange: updateLinesButton,
    });
    updateLinesButton();
  }

  function renderLog(table, fills, when) {
    const u = U();
    if (!fills.length) {
      table.innerHTML = '<tbody><tr><td class="muted">아직 매매가 없습니다.</td></tr></tbody>';
      return;
    }
    const hasMemo = fills.some((f) => f.memo); // 예전에 메모를 남긴 세션만
    const head = ['#', '시각', '방향', '가격', '수량', '수수료', '손익', ...(hasMemo ? ['메모'] : [])];
    const body = fills.map((f, k) => {
      const pnl = f.pnl === null || f.pnl === undefined ? '-' : `${f.pnl < 0 ? '−' : '+'}$${u.fmtNum(Math.abs(f.pnl), 2)}`;
      const cls = f.pnl > 0 ? 'pos' : f.pnl < 0 ? 'neg' : '';
      return `<tr><td>${k + 1}</td><td>${u.esc(when(f.i, f))}</td><td class="${f.side === 'buy' ? 'pos' : 'neg'}">${f.side === 'buy' ? '매수' : '매도'}</td>
        <td>${u.fmtPrice(f.price)}</td><td>${u.fmtNum(f.shares, f.shares % 1 ? 2 : 0)}</td><td>$${u.fmtNum(f.fee, 2)}</td>
        <td class="${cls}">${pnl}</td>${hasMemo ? `<td class="memo">${u.esc(f.memo || '')}</td>` : ''}</tr>`;
    });
    table.innerHTML = `<thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body.join('')}</tbody>`;
  }

  /** 거래량 패널. 거래량이 전부 0 이면 (CSV 에 거래량이 없을 때) 그리지 않는다. */
  function volumePanel(volume, open, close) {
    if (!volume || !volume.some((x) => x > 0)) return null;
    return {
      weight: 0.7,
      yLabel: '거래량',
      fmt: (x) => Math.round(x).toLocaleString('en-US'),
      tickFmt: (x) => (x === 0 ? '0' : BT.charts.compact(x)),
      series: [
        { name: '거래량', kind: 'bars', values: volume, rising: close.map((c, i) => c >= open[i]), color: '--price', up: '--candle-up', down: '--candle-down', noLegend: true },
      ],
    };
  }

  function updateLinesButton() {
    $('rp-lines-clear').hidden = !ui.drawings.length;
  }

  function setMsg(text, info) {
    $('rp-msg').textContent = text || '';
    $('rp-msg').classList.toggle('info', !!info);
  }

  // ------------------------------------------------------------ 조작
  function next() {
    const s = ui.session;
    if (!s) return;
    setMsg('');
    s.next();
    renderPlay();
  }

  function trade(side) {
    const s = ui.session;
    if (!s) return;
    stopAuto();
    try {
      const mode = ratioMode();
      const amount = $('rp-amount').value;
      const fill =
        mode === 'amount'
          ? side === 'buy' ? s.buyAmount(amount) : s.sellAmount(amount)
          : mode === 'shares'
            ? side === 'buy' ? s.buyShares(amount) : s.sellShares(amount)
            : side === 'buy' ? s.buy(Number(mode)) : s.sell(Number(mode));
      setMsg('');
      renderPlay();
    } catch (err) {
      setMsg(err.message || String(err));
    }
  }

  function startAuto() {
    if (!ui.session || !ui.session.canAdvance()) return;
    ui.timer = setInterval(() => {
      if (!ui.session || !ui.session.canAdvance()) return stopAuto();
      next();
    }, Number($('rp-speed').value));
    $('rp-play-btn').innerHTML = '❚❚ 일시정지 <kbd>Space</kbd>';
  }

  function stopAuto() {
    clearInterval(ui.timer);
    ui.timer = null;
    $('rp-play-btn').innerHTML = '▶ 자동 재생 <kbd>Space</kbd>';
  }

  const toggleAuto = () => (ui.timer ? stopAuto() : startAuto());

  function finish() {
    const s = ui.session;
    if (!s) return;
    stopAuto();
    const result = s.finish();
    result.drawings = ui.drawings.map((d) => ({ ...d }));
    const saved = BT.replayStore.save(result);
    ui.session = null;
    BT.app.unlock();
    BT.app.showTab('replay');
    showResult(result, saved ? '' : '브라우저 저장소를 쓸 수 없어 이 세션은 저장되지 않았습니다.');
  }

  function onKey(e) {
    if (!ui.session || ui.tab !== 'replay' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target === $('rp-amount')) {
      if (e.key === 'Escape') return e.target.blur();
      if (!['KeyB', 'KeyS', 'KeyN'].includes(e.code)) return;
    } else if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== 'radio') return;
    // e.code 를 써서 한글 입력 상태에서도 동작하게 한다
    const actions = { KeyN: next, ArrowRight: next, KeyB: () => trade('buy'), KeyS: () => trade('sell'), Space: toggleAuto };
    const fn = actions[e.code];
    if (fn) {
      e.preventDefault();
      fn();
    }
  }

  // ------------------------------------------------------------ 결과
  // 결과 머리 문장: 내 매매가 규칙 전략과 단순 보유보다 나았는지
  function verdictLine(r) {
    const u = U();
    const tr = (x) => x.metrics.total_return;
    const mine = tr(r.mine);
    const signed = `${mine > 0 ? '+' : mine < 0 ? '−' : ''}${u.fmtNum(Math.abs(mine) * 100, 1)}%`;
    const others = [
      [ENTITY.rule.name, r.rule],
      [ENTITY.hold.name, r.hold],
    ].filter(([, x]) => x && Number.isFinite(tr(x)) && Number.isFinite(mine));
    if (!others.length) return `내 매매 수익률은 ${signed}입니다.`;
    const parts = others.map(([name, x], k) => {
      const diff = (mine - tr(x)) * 100;
      const end = k === others.length - 1;
      if (Math.abs(diff) < 0.05) {
        const c = name.charCodeAt(name.length - 1) - 0xac00;
        const wa = c >= 0 && c < 11172 && c % 28 ? '과' : '와'; // 받침 있으면 '과'
        return `${name}${wa} 거의 ${end ? '같습니다' : '같고'}`;
      }
      return `${name}보다 ${u.fmtNum(Math.abs(diff), 1)}%p ${diff > 0 ? (end ? '높습니다' : '높고') : end ? '낮습니다' : '낮고'}`;
    });
    return `내 매매 수익률은 ${signed}로, ${parts.join(' ')}.`;
  }

  function showResult(r, note) {
    ui.viewing = r;
    showPanel('result');
    const u = U();
    const first = BT.fmtDate(r.t[0]);
    const last = BT.fmtDate(r.t[r.t.length - 1]);
    const spec = BT.strategyByKey(r.strategy.key);
    const ps = Object.entries(r.strategy.params).map(([k, v]) => `${spec && spec.params[k] ? spec.params[k].label : k} ${v}`).join(', ');
    $('rp-result-head').innerHTML =
      `<div class="verdict"><h2>${u.esc(verdictLine(r))}</h2></div>` +
      `<p class="rp-head-meta">${r.hidden ? '공개된 종목 ' : ''}<b>${u.esc(r.label)}</b>, ${first} ~ ${last}, 캔들 ${r.t.length}개, ` +
      `비교 전략 ${u.esc(r.strategy.name)}${ps ? ` (${u.esc(ps)})` : ''}</p>` +
      (note ? `<div class="rp-msg">${u.esc(note)}</div>` : '');

    const rows = [
      ['mine', r.mine],
      ['rule', r.rule],
      ['hold', r.hold],
    ];
    $('rp-result-kpis').innerHTML = rows
      .map(([k, x]) => {
        const m = x ? x.metrics : null;
        return `<div class="kpi"><div class="label"><i class="swatch swatch-line" style="--c:var(${ENTITY[k].color})"></i>${ENTITY[k].name} 수익률</div>
          <div class="value">${m ? BT.formatMetric('total_return', m.total_return) : '-'}</div>
          <div class="delta">${m ? `MDD ${BT.formatMetric('max_drawdown', m.max_drawdown)}, 샤프 ${BT.formatMetric('sharpe', m.sharpe)}` : '비교하려면 2개 이상 캔들이 필요합니다'}</div></div>`;
      })
      .join('');

    const keys = BT.app.COMPARE_KEYS;
    $('rp-compare').innerHTML =
      `<thead><tr><th>지표</th>${rows.map(([k]) => `<th>${ENTITY[k].name}</th>`).join('')}</tr></thead><tbody>` +
      keys.map((k) => `<tr><td>${BT.METRIC_INFO[k][0]}</td>${rows.map(([, x]) => `<td>${x ? BT.formatMetric(k, x.metrics[k]) : '-'}</td>`).join('')}</tr>`).join('') +
      '</tbody>';

    renderLog($('rp-result-log'), r.fills, (i, f) => BT.fmtDate(f.t));
    redrawResult();
  }

  function redrawResult() {
    const r = ui.viewing;
    if (!r || $('rp-result').hidden) return;
    const series = [['rule', r.rule], ['hold', r.hold], ['mine', r.mine]].filter(([, x]) => x);
    const u = U();
    chart('rp-equity').setData({
      t: r.t,
      height: 420,
      panels: [
        { weight: 2.3, yLabel: '자산 ($)', fmt: u.fmtMoney, series: series.map(([k, x]) => ({ name: ENTITY[k].name, values: x.equity, color: ENTITY[k].color, width: 2 })) },
        {
          weight: 1,
          yLabel: '낙폭 (%)',
          fmt: (v) => u.fmtNum(v, 1) + '%',
          tickFmt: (v) => v.toFixed(0) + '%',
          series: series.map(([k, x]) => ({ name: ENTITY[k].name + ' 낙폭', values: BT.drawdown(x.equity).map((v) => v * 100), color: ENTITY[k].color, width: 1.5, noLegend: true })),
        },
      ],
    });
    // 시작 전 캔들(최대 60개)도 보여 주고, 시작 지점에 세로 점선을 긋는다
    const b = r.bars;
    const resVol = b.volume ? volumePanel(b.volume, b.open, b.close) : null; // 예전에 저장된 세션은 거래량이 없다
    chart('rp-result-price').setData({
      t: b.t,
      height: resVol ? 510 : 420,
      drawings: r.drawings || [],
      xOffset: b.from,
      panels: [
        {
          yLabel: '가격 ($)',
          fmt: u.fmtPrice,
          vlines: r.start > b.from ? [r.start - b.from] : [],
          series: [{ name: '캔들', kind: 'candle', color: '--price', up: '--candle-up', down: '--candle-down', open: b.open, high: b.high, low: b.low, close: b.close, values: b.close }],
          markers: r.fills.map((f) => ({
            i: f.i - b.from,
            y: f.side === 'buy' ? b.low[f.i - b.from] : b.high[f.i - b.from],
            dir: f.side === 'buy' ? 'up' : 'down',
            color: f.side === 'buy' ? '--buy' : '--sell',
            legend: f.side === 'buy' ? '내 매수' : '내 매도',
            label: `${f.side === 'buy' ? '매수' : '매도'} ${u.fmtPrice(f.price)}${f.memo ? ', 메모: ' + u.esc(f.memo) : ''}`,
          })),
        },
        ...(resVol ? [resVol] : []),
      ],
    });
  }

  function downloadLog() {
    const r = ui.viewing;
    if (!r) return;
    const memo = r.fills.some((f) => f.memo);
    U().download(`replay_${r.label}_${BT.fmtDate(r.t[0])}.csv`, [
      ['date', 'side', 'price', 'shares', 'fee', 'pnl', ...(memo ? ['memo'] : [])],
      ...r.fills.map((f) => [BT.fmtDate(f.t), f.side, f.price.toFixed(4), f.shares, f.fee.toFixed(4), f.pnl === null ? '' : f.pnl.toFixed(2), ...(memo ? [f.memo || ''] : [])]),
    ]);
  }

  // ------------------------------------------------------------ 지난 세션
  function renderHistory() {
    const list = BT.replayStore.list();
    const st = BT.replayStats(list);
    const u = U();
    const card = (label, value, sub) => `<div class="kpi"><div class="label">${label}</div><div class="value">${value}</div><div class="delta">${sub || '&nbsp;'}</div></div>`;
    $('rp-stats').innerHTML = !list.length ? '' : [
      card('저장된 세션', `${st.sessions}`),
      card('누적 승률', BT.formatMetric('win_rate', st.winRate), `청산 ${st.trades}건 기준`),
      card('평균 손익비', st.payoff === Infinity ? '∞' : BT.formatMetric('profit_factor', st.payoff), `평균 수익 ${BT.formatMetric('avg_win', st.avgWin)} / 손실 ${BT.formatMetric('avg_loss', st.avgLoss)}`),
      card('규칙 전략보다 좋았던 세션', st.comparable ? `${st.beatRule} / ${st.comparable}` : '-'),
    ].join('');
    $('rp-clear').disabled = !list.length;
    if (!list.length) {
      $('rp-history').innerHTML = '<tbody><tr><td class="muted">아직 저장된 세션이 없습니다.</td></tr></tbody>';
      return;
    }
    const pct = (m) => (m ? BT.formatMetric('total_return', m.metrics.total_return) : '-');
    $('rp-history').innerHTML =
      '<thead><tr><th>저장 시각</th><th>종목</th><th>구간</th><th>캔들</th><th>내 매매</th><th>규칙 전략</th><th>단순 보유</th><th>청산 거래</th><th></th></tr></thead><tbody>' +
      list
        .map(
          (r) => `<tr><td>${u.esc(r.savedAt.slice(0, 16).replace('T', ' '))}</td><td>${u.esc(r.label)}</td>
          <td>${BT.fmtDate(r.t[0])} ~ ${BT.fmtDate(r.t[r.t.length - 1])}</td><td>${r.t.length}</td>
          <td>${pct(r.mine)}</td><td>${pct(r.rule)}</td><td>${pct(r.hold)}</td><td>${r.mine.trades.filter((x) => !x.isOpen).length}</td>
          <td class="link"><button type="button" class="link" data-view="${u.esc(r.id)}">보기</button><button type="button" class="link" data-del="${u.esc(r.id)}">삭제</button></td></tr>`
        )
        .join('') +
      '</tbody>';
  }

  function onHistoryClick(e) {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.view) {
      const r = BT.replayStore.list().find((x) => x.id === b.dataset.view);
      if (r) showResult(r);
    } else if (b.dataset.del) {
      BT.replayStore.remove(b.dataset.del);
      renderHistory();
    }
  }

  // ------------------------------------------------------------ 연결
  function redraw() {
    if (ui.session) renderPlayChart();
    else redrawResult();
  }

  function init() {
    $('rp-rand-ticker').addEventListener('change', refreshSetup);
    $('rp-rand-date').addEventListener('change', refreshSetup);
    $('rp-start').addEventListener('click', startSession);
    $('rp-next').addEventListener('click', next);
    // 입력 칸 하나를 금액/수량이 같이 쓴다. 칸에 입력하면 마지막으로 고른 쪽(기본 금액)이 선택된다.
    const radio = (v) => document.querySelector(`input[name="rp-ratio"][value="${v}"]`);
    const setInputMode = (m) => {
      ui.inputMode = m;
      const box = $('rp-amount');
      $('rp-unit-pre').hidden = m !== 'amount';
      $('rp-unit-post').hidden = m !== 'shares';
      box.placeholder = m === 'shares' ? '수량' : '금액';
      box.step = m === 'shares' ? '1' : '100';
      box.setAttribute('aria-label', m === 'shares' ? '매매 수량 (주)' : '매매 금액 ($)');
    };
    $('rp-amount').addEventListener('input', () => {
      radio(ui.inputMode).checked = true;
    });
    for (const m of ['amount', 'shares']) {
      radio(m).addEventListener('change', () => {
        setInputMode(m);
        $('rp-amount').focus();
      });
    }
    $('rp-lines-clear').addEventListener('click', () => {
      ui.drawings.length = 0;
      renderPlayChart();
    });
    $('rp-buy').addEventListener('click', () => trade('buy'));
    $('rp-sell').addEventListener('click', () => trade('sell'));
    $('rp-play-btn').addEventListener('click', toggleAuto);
    $('rp-speed').addEventListener('change', () => {
      if (ui.timer) {
        stopAuto();
        startAuto();
      }
    });
    $('rp-window').addEventListener('change', renderPlayChart);
    $('rp-tf').addEventListener('change', renderPlayChart);
    $('rp-finish').addEventListener('click', finish);
    $('rp-new').addEventListener('click', () => showPanel('setup'));
    $('rp-dl').addEventListener('click', downloadLog);
    $('rp-history').addEventListener('click', onHistoryClick);
    $('rp-clear').addEventListener('click', () => {
      if (confirm('저장된 리플레이 세션을 모두 지울까요?')) {
        BT.replayStore.clear();
        renderHistory();
      }
    });
    document.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', (e) => {
      if (ui.session) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  BT.replayUI = { onTab, redraw, _ui: ui };
  init();
})();
