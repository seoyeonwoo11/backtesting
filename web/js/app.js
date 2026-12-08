/* 화면 제어: 입력값을 읽어 백테스트를 돌리고 결과를 그린다. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const DAY = 86400000;
  const fmtMoney = (v) => '$' + v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  const fmtPrice = (v) => '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtNum = (v, d = 2) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  const KPI_KEYS = ['total_return', 'cagr', 'max_drawdown', 'sharpe', 'num_trades', 'win_rate'];
  const DELTA_KEYS = new Set(['total_return', 'cagr', 'max_drawdown', 'sharpe']);
  const COMPARE_KEYS = [
    'final_equity', 'total_return', 'cagr', 'volatility', 'sharpe', 'sortino', 'max_drawdown', 'max_drawdown_days',
    'calmar', 'exposure', 'num_trades', 'win_rate', 'avg_win', 'avg_loss', 'profit_factor', 'avg_bars_held',
  ];
  const OPT_METRICS = ['sharpe', 'cagr', 'total_return', 'calmar', 'sortino', 'max_drawdown', 'profit_factor'];
  const OVERLAY_COLORS = ['--series-3', '--series-4', '--series-5', '--series-7'];
  const MAX_COMBOS = 2000;

  const state = {
    source: 'tickers',
    full: null, // 불러온 전체 데이터
    label: '',
    cache: new Map(),
    sliced: null,
    result: null,
    opt: null,
    charts: {},
    paramValues: {}, // 전략별로 입력값 기억
  };

  // ------------------------------------------------------------ 시작
  async function init() {
    for (const s of BT.STRATEGIES) $('strategy').add(new Option(s.name, s.key));
    for (const k of OPT_METRICS) $('opt-metric').add(new Option(BT.METRIC_INFO[k][0], k));
    renderParams();

    document.querySelectorAll('input[name="source"]').forEach((r) => r.addEventListener('change', () => setSource(r.value)));
    $('ticker').addEventListener('change', () => loadData());
    $('csv').addEventListener('change', () => loadData());
    $('strategy').addEventListener('change', () => {
      renderParams();
      renderOptParams();
      schedule();
    });
    $('controls').addEventListener('input', (e) => {
      if (e.target.closest('#params')) state.paramValues[$('strategy').value] = readParams();
      if (!['csv', 'ticker'].includes(e.target.id)) schedule();
    });
    $('ranges').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b && state.full) setRange(Number(b.dataset.years));
    });
    $('log').addEventListener('change', () => state.result && renderEquity(state.result));
    document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
    $('dl-trades').addEventListener('click', downloadTrades);
    $('dl-data').addEventListener('click', downloadData);
    $('opt-go').addEventListener('click', runOptimization);
    $('opt-apply').addEventListener('click', applyBest);
    $('opt-metric').addEventListener('change', () => state.opt && renderOptResult());
    const redrawAll = () => {
      if (state.result) render(state.result);
      if (BT.replayUI) BT.replayUI.redraw();
    };
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redrawAll);
    // 웹 글꼴이 늦게 도착하면 캔버스 눈금 글자를 새 글꼴로 다시 그린다
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(redrawAll);
    renderOptParams();

    // GitHub Actions 가 받아 둔 종목 목록
    let index = null;
    try {
      const res = await fetch('data/index.json', { cache: 'no-cache' });
      if (res.ok) index = await res.json();
    } catch (_) {
      /* file:// 로 열었거나 데이터가 아직 없음 */
    }
    if (index && index.tickers && index.tickers.length) {
      state.tickers = index.tickers.map((t) => t.symbol);
      for (const t of index.tickers) $('ticker').add(new Option(t.name ? `${t.symbol} (${t.name})` : t.symbol, t.symbol));
      const preferred = index.tickers.find((t) => t.symbol === 'SPY') || index.tickers[0];
      $('ticker').value = preferred.symbol;
      $('ticker-note').textContent = index.updated ? `${index.updated} 종가까지` : '';
      setSource('tickers');
    } else {
      const radio = document.querySelector('input[name="source"][value="tickers"]');
      radio.disabled = true;
      $('ticker-note').textContent = '';
      setSource('sample');
    }
  }

  function setSource(src) {
    state.source = src;
    document.querySelector(`input[name="source"][value="${src}"]`).checked = true;
    document.querySelectorAll('[data-source]').forEach((el) => (el.hidden = el.dataset.source !== src));
    loadData();
  }

  /** 받아 둔 종목 데이터 (한 번 받으면 기억). 화면에는 아무것도 쓰지 않는다. */
  async function fetchTicker(sym) {
    if (!state.cache.has(sym)) {
      const res = await fetch(`data/${encodeURIComponent(sym)}.json`);
      if (!res.ok) throw new Error(`${sym} 데이터 파일을 찾을 수 없습니다.`);
      state.cache.set(sym, BT.fromCompactJSON(await res.json()));
    }
    return state.cache.get(sym);
  }

  async function loadData() {
    hideError();
    try {
      let data;
      let label;
      if (state.source === 'tickers') {
        const sym = $('ticker').value;
        if (!sym) return;
        if (!state.cache.has(sym)) setBusy(`${sym} 데이터를 불러오는 중...`);
        data = await fetchTicker(sym);
        label = sym;
      } else if (state.source === 'csv') {
        const file = $('csv').files[0];
        if (!file) {
          state.full = null;
          showEmpty('왼쪽에서 CSV 파일을 고르세요.');
          return;
        }
        data = BT.parseCSV(await file.text());
        label = file.name.replace(/\.csv$/i, '');
      } else {
        if (!state.cache.has('__sample')) state.cache.set('__sample', BT.sampleData());
        data = state.cache.get('__sample');
        label = '샘플 데이터 (가상)';
      }
      const prev = state.full;
      state.full = data;
      state.label = label;
      const first = BT.fmtDate(data.t[0]);
      const last = BT.fmtDate(data.t[data.t.length - 1]);
      for (const id of ['start', 'end']) {
        $(id).min = first;
        $(id).max = last;
      }
      // 처음 불러오거나 기존 기간이 범위를 벗어나면 기본 기간으로
      const s = $('start').value;
      const e = $('end').value;
      if (!prev || !s || !e || s < first || s > last || e < first) {
        if (state.source === 'tickers') setRange(10, false);
        else setRange(0, false);
      } else if (e > last || (prev && e === BT.fmtDate(prev.t[prev.t.length - 1]))) {
        $('end').value = last;
      }
      run();
    } catch (err) {
      showError(err.message || String(err));
    }
  }

  function setRange(years, rerun = true) {
    const t = state.full.t;
    const lastT = t[t.length - 1];
    let startT = t[0];
    if (years > 0) {
      const d = new Date(lastT);
      d.setUTCFullYear(d.getUTCFullYear() - years);
      startT = Math.max(t[0], d.getTime());
    }
    $('start').value = BT.fmtDate(startT);
    $('end').value = BT.fmtDate(lastT);
    if (rerun) run();
  }

  // ------------------------------------------------------------ 입력
  function currentStrategy() {
    return BT.strategyByKey($('strategy').value);
  }

  function renderParams() {
    const s = currentStrategy();
    $('strategy-desc').textContent = s.description;
    const saved = state.paramValues[s.key] || {};
    const box = $('params');
    box.replaceChildren();
    for (const [k, spec] of Object.entries(s.params)) {
      const label = document.createElement('label');
      label.className = 'field';
      label.textContent = spec.label;
      const input = document.createElement('input');
      Object.assign(input, { type: 'number', min: spec.min, max: spec.max, step: spec.step, value: saved[k] ?? spec.default });
      input.dataset.param = k;
      label.append(input);
      box.append(label);
    }
  }

  function readParams() {
    const out = {};
    document.querySelectorAll('#params input').forEach((i) => (out[i.dataset.param] = i.value));
    return out;
  }

  function num(id, fallback = 0) {
    const v = parseFloat($(id).value);
    return Number.isFinite(v) ? v : fallback;
  }

  function readConfig() {
    const capital = num('capital', 10000);
    if (capital <= 0) throw new Error('초기 자본은 0보다 커야 합니다.');
    const size = num('size', 100);
    if (size <= 0 || size > 100) throw new Error('투입 비율은 1~100% 사이여야 합니다.');
    return {
      initialCapital: capital,
      commission: Math.max(0, num('commission')) / 100,
      commissionFixed: Math.max(0, num('fixed')),
      slippage: Math.max(0, num('slippage')) / 10000,
      positionSize: size / 100,
      allowShort: $('short').checked,
      fractionalShares: $('fractional').checked,
      stopLoss: num('sl') > 0 ? num('sl') / 100 : null,
      takeProfit: num('tp') > 0 ? num('tp') / 100 : null,
      riskFreeRate: num('rf') / 100,
    };
  }

  // ------------------------------------------------------------ 실행
  let timer = null;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(run, 120);
  }

  function run() {
    if (!state.full || state.locked) return;
    hideError();
    try {
      const strategy = currentStrategy();
      const params = BT.resolveParams(strategy, readParams());
      const cfg = readConfig();
      const from = BT.parseDate($('start').value || BT.fmtDate(state.full.t[0]));
      const to = BT.parseDate($('end').value || BT.fmtDate(state.full.t[state.full.t.length - 1]));
      if (from > to) throw new Error('시작일이 종료일보다 늦습니다.');
      const d = BT.slice(state.full, from, to);
      if (d.t.length < 30) throw new Error('선택한 기간의 데이터가 너무 적습니다 (30봉 이상 필요).');
      state.sliced = d;
      state.params = params;
      state.config = cfg;
      const result = BT.runBacktest(d, strategy, params, cfg);
      result.strategy = strategy;
      result.params = params;
      state.result = result;
      render(result);
    } catch (err) {
      showError(err.message || String(err));
    }
  }

  // ------------------------------------------------------------ 결과 그리기
  function render(r) {
    const d = r.data;
    const ps = Object.entries(r.params).map(([k, v]) => `${r.strategy.params[k].label} ${v}`).join(', ');
    $('title').textContent = state.label;
    $('subtitle').replaceChildren(
      ...[
        `${BT.fmtDate(d.t[0])} ~ ${BT.fmtDate(d.t[d.t.length - 1])}`,
        `${d.t.length.toLocaleString()}봉`,
        r.strategy.name + (ps ? ` (${ps})` : ''),
      ].flatMap((txt, k) => [...(k ? [' '] : []), Object.assign(document.createElement('span'), { textContent: txt })])
    );
    renderVerdict(r);
    renderKpis(r);
    renderEquity(r);
    renderPrice(r);
    renderCompare(r);
    renderMonthly(r);
    renderTrades(r);
    renderDataTab();
    updateOptCount();
  }

  // 결과 탭 첫 줄: 전략이 매수 후 보유보다 나았는지 한 문장으로 말한다.
  function renderVerdict(r) {
    const m = r.metrics;
    const b = r.benchmarkMetrics;
    const signed = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmtNum(Math.abs(v) * 100, 1)}%`;
    let line = `수익률 ${signed(m.total_return)}`;
    if (r.strategy.key === 'buyhold') line += '로, 매수 후 보유 전략입니다.';
    else if (Number.isFinite(m.total_return) && Number.isFinite(b.total_return)) {
      const diff = (m.total_return - b.total_return) * 100;
      if (Math.abs(diff) < 0.05) line += '로, 매수 후 보유와 거의 같습니다.';
      else line += `로, 매수 후 보유보다 ${fmtNum(Math.abs(diff), 1)}%p ${diff > 0 ? '높습니다' : '낮습니다'}.`;
    } else line += '입니다.';
    const last = (a) => a[a.length - 1];
    const item = (label, v, color) =>
      `<span>${color ? `<i class="swatch swatch-line" style="--c:var(${color})"></i>` : ''}${label}<b>${fmtMoney(v)}</b></span>`;
    $('verdict').innerHTML =
      `<h2>${esc(line)}</h2><p class="money">` +
      item('초기 자본', r.benchmark[0]) +
      item('전략 최종', last(r.equity), '--series-1') +
      (r.strategy.key === 'buyhold' ? '' : item('매수 후 보유 최종', last(r.benchmark), '--series-2')) +
      '</p>';
  }

  function renderKpis(r) {
    const m = r.metrics;
    const b = r.benchmarkMetrics;
    $('kpis').replaceChildren(
      ...KPI_KEYS.map((k) => {
        const card = document.createElement('div');
        card.className = 'kpi';
        let delta = '<div class="delta">&nbsp;</div>';
        if (DELTA_KEYS.has(k) && Number.isFinite(m[k]) && Number.isFinite(b[k])) {
          const diff = m[k] - b[k];
          const pct = BT.METRIC_INFO[k][1] === 'pct';
          const txt = pct ? `${diff >= 0 ? '+' : ''}${fmtNum(diff * 100, 1)}%p` : `${diff >= 0 ? '+' : ''}${fmtNum(diff, 2)}`;
          const cls = diff > 0 ? 'good' : diff < 0 ? 'bad' : '';
          const arrow = diff > 0 ? '▲' : diff < 0 ? '▼' : '';
          delta = `<div class="delta ${cls}">${arrow} ${txt} <span class="muted">vs 보유</span></div>`;
        }
        card.innerHTML = `<div class="label">${BT.METRIC_INFO[k][0]}</div><div class="value">${BT.formatMetric(k, m[k])}</div>${delta}`;
        return card;
      })
    );
  }

  function chart(id) {
    if (!state.charts[id]) state.charts[id] = new BT.charts.TimeChart($(id));
    return state.charts[id];
  }

  function renderEquity(r) {
    const dd = BT.drawdown(r.equity).map((v) => v * 100);
    const ddb = BT.drawdown(r.benchmark).map((v) => v * 100);
    const pct = (v) => fmtNum(v, 1) + '%';
    chart('equity-chart').setData({
      t: r.data.t,
      height: 460,
      panels: [
        {
          weight: 2.3,
          yLabel: '자산 ($)',
          log: $('log').checked,
          fmt: fmtMoney,
          series: [
            { name: '전략', values: r.equity, color: '--series-1', width: 2 },
            { name: '매수 후 보유', values: r.benchmark, color: '--series-2', width: 2 },
          ],
        },
        {
          weight: 1,
          yLabel: '낙폭 (%)',
          fmt: pct,
          tickFmt: (v) => v.toFixed(0) + '%',
          series: [
            { name: '전략 낙폭', values: dd, color: '--series-1', fill: true, width: 1.5, noLegend: true },
            { name: '보유 낙폭', values: ddb, color: '--series-2', width: 1.5, noLegend: true },
          ],
        },
      ],
    });
  }

  function renderPrice(r) {
    const lines = r.strategy.indicators(r.data, r.params);
    const overlays = lines.filter((x) => x.overlay);
    const lowers = lines.filter((x) => !x.overlay);
    const markers = r.fills.map((f) => ({
      i: f.i,
      y: f.price,
      dir: f.side === 'buy' ? 'up' : 'down',
      color: f.side === 'buy' ? '--buy' : '--sell',
      legend: f.side === 'buy' ? '매수' : '매도',
      label: `${f.side === 'buy' ? '매수' : '매도'} ${f.action} ${fmtPrice(f.price)} × ${fmtNum(f.shares, f.shares % 1 ? 2 : 0)}주`,
    }));
    const panels = [
      {
        weight: 2.6,
        yLabel: '가격 ($)',
        fmt: fmtPrice,
        series: [
          { name: '종가', values: r.data.close, color: '--price', width: 1.4 },
          ...overlays.map((x, k) => ({ name: x.name, values: x.values, color: OVERLAY_COLORS[k % OVERLAY_COLORS.length], width: 1.4 })),
        ],
        markers,
      },
    ];
    if (lowers.length) {
      panels.push({
        weight: 1,
        fmt: (v) => fmtNum(v, 2),
        hlines: lowers.flatMap((x) => x.levels || []),
        series: lowers.map((x, k) => ({ name: x.name, values: x.values, color: OVERLAY_COLORS[k % OVERLAY_COLORS.length], width: 1.4 })),
      });
    }
    chart('price-chart').setData({ t: r.data.t, height: lowers.length ? 520 : 440, panels });
  }

  function renderCompare(r) {
    const rows = COMPARE_KEYS.map(
      (k) => `<tr><td>${BT.METRIC_INFO[k][0]}</td><td>${BT.formatMetric(k, r.metrics[k])}</td><td>${BT.formatMetric(k, r.benchmarkMetrics[k])}</td></tr>`
    );
    $('compare').innerHTML = `<thead><tr><th>지표</th><th>전략</th><th>매수 후 보유</th></tr></thead><tbody>${rows.join('')}</tbody>`;
  }

  function renderMonthly(r) {
    const pr = BT.periodReturns(r.data.t, r.equity);
    const cols = ['1월', '2월', '3월', '4월', '5월', '6월', '7월', '8월', '9월', '10월', '11월', '12월', '연간'];
    BT.charts.heatTable($('monthly'), {
      rowLabels: pr.years.map(String),
      colLabels: cols,
      rowHeader: '연도',
      values: pr.rows.map((row) => row.map((v) => v * 100)),
      fmt: (v) => fmtNum(v, 1),
      tip: (ri, ci, v) => `${pr.years[ri]}년 ${cols[ci]}: ${fmtNum(v, 2)}%`,
      scale: 'diverging',
    });
  }

  function renderTrades(r) {
    const tr = r.trades;
    $('trade-count').textContent = tr.length ? `${tr.filter((x) => !x.isOpen).length}건` + (tr.some((x) => x.isOpen) ? ' + 보유 중 1건' : '') : '';
    if (!tr.length) {
      $('trades').innerHTML = '<tbody><tr><td class="muted">이 기간에는 거래가 없었습니다.</td></tr></tbody>';
      return;
    }
    const head = ['#', '방향', '진입일', '진입가', '청산일', '청산가', '수량', '손익', '수익률', '보유 봉', '청산 사유'];
    const body = tr.map((x, k) => {
      const cls = x.pnl > 0 ? 'pos' : x.pnl < 0 ? 'neg' : '';
      return `<tr class="${x.isOpen ? 'open' : ''}"><td>${k + 1}</td><td>${x.direction}</td><td>${BT.fmtDate(x.entryT)}</td><td>${fmtPrice(x.entryPrice)}</td>
        <td>${BT.fmtDate(x.exitT)}</td><td>${fmtPrice(x.exitPrice)}</td><td>${fmtNum(x.shares, x.shares % 1 ? 2 : 0)}</td>
        <td class="${cls}">${x.pnl < 0 ? '−' : '+'}$${fmtNum(Math.abs(x.pnl), 2)}</td><td class="${cls}">${fmtNum(x.returnPct * 100, 2)}%</td>
        <td>${x.barsHeld}</td><td>${x.exitReason}</td></tr>`;
    });
    $('trades').innerHTML = `<thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body.join('')}</tbody>`;
  }

  function renderDataTab() {
    const d = state.sliced;
    if (!d) return;
    const n = d.t.length;
    $('data-summary').textContent = `${n.toLocaleString()}봉 중 최근 ${Math.min(n, 300)}개, 수정주가`;
    const rows = [];
    for (let i = n - 1; i >= Math.max(0, n - 300); i--) {
      rows.push(`<tr><td>${BT.fmtDate(d.t[i])}</td><td>${fmtNum(d.open[i])}</td><td>${fmtNum(d.high[i])}</td><td>${fmtNum(d.low[i])}</td><td>${fmtNum(d.close[i])}</td><td>${Math.round(d.volume[i]).toLocaleString()}</td></tr>`);
    }
    $('data-table').innerHTML = `<thead><tr><th>날짜</th><th>시가</th><th>고가</th><th>저가</th><th>종가</th><th>거래량</th></tr></thead><tbody>${rows.join('')}</tbody>`;
  }

  // ------------------------------------------------------------ 다운로드
  function download(name, rows) {
    const csv = '﻿' + rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : c)).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function downloadTrades() {
    const r = state.result;
    if (!r) return;
    download(`trades_${state.label}.csv`, [
      ['direction', 'entry_date', 'entry_price', 'exit_date', 'exit_price', 'shares', 'pnl', 'return_pct', 'bars_held', 'exit_reason'],
      ...r.trades.map((x) => [x.direction, BT.fmtDate(x.entryT), x.entryPrice.toFixed(4), BT.fmtDate(x.exitT), x.exitPrice.toFixed(4), x.shares, x.pnl.toFixed(2), (x.returnPct * 100).toFixed(4), x.barsHeld, x.exitReason]),
    ]);
  }

  function downloadData() {
    const d = state.sliced;
    if (!d) return;
    download(`${state.label}.csv`, [
      ['Date', 'Open', 'High', 'Low', 'Close', 'Volume'],
      ...d.t.map((t, i) => [BT.fmtDate(t), d.open[i], d.high[i], d.low[i], d.close[i], d.volume[i]]),
    ]);
  }

  // ------------------------------------------------------------ 최적화
  function frange(lo, hi, step, isInt) {
    if (!(step > 0) || hi < lo) return [];
    const out = [];
    const count = Math.floor((hi - lo) / step + 1e-9) + 1;
    for (let k = 0; k < Math.min(count, 5000); k++) {
      const v = lo + k * step;
      out.push(isInt ? Math.round(v) : Math.round(v * 1e10) / 1e10);
    }
    return out;
  }

  function renderOptParams() {
    const s = currentStrategy();
    const box = $('opt-params');
    box.replaceChildren();
    state.opt = state.opt && state.opt.key === s.key ? state.opt : null;
    $('opt-result').hidden = !state.opt;
    const keys = Object.keys(s.params);
    if (!keys.length) {
      box.innerHTML = '<p class="muted">이 전략에는 조정할 파라미터가 없습니다.</p>';
      $('opt-go').disabled = true;
      $('opt-count').textContent = '';
      return;
    }
    keys.forEach((k, idx) => {
      const spec = s.params[k];
      const isInt = spec.type === 'int';
      const lo = isInt ? Math.max(spec.min, Math.round(spec.default * 0.5)) : Math.max(spec.min, spec.default * 0.5);
      const hi = isInt ? Math.min(spec.max, Math.max(lo + spec.step, Math.round(spec.default * 2))) : Math.min(spec.max, spec.default * 1.5);
      const step = isInt ? Math.max(spec.step, Math.round((hi - lo) / 10)) : spec.step * 2;
      const div = document.createElement('div');
      div.className = 'opt-param';
      div.innerHTML = `<label class="check"><input type="checkbox" data-k="${k}" ${idx < 2 ? 'checked' : ''}> <b>${esc(spec.label)}</b></label>
        <div class="row3">
          <label class="field">최소<input type="number" data-role="lo" value="${+lo.toFixed(4)}" min="${spec.min}" max="${spec.max}" step="${spec.step}"></label>
          <label class="field">최대<input type="number" data-role="hi" value="${+hi.toFixed(4)}" min="${spec.min}" max="${spec.max}" step="${spec.step}"></label>
          <label class="field">간격<input type="number" data-role="step" value="${+step.toFixed(4)}" min="${spec.step}" step="${spec.step}"></label>
        </div>`;
      div.dataset.k = k;
      box.append(div);
    });
    box.oninput = updateOptCount;
    box.onchange = (e) => {
      if (e.target.type === 'checkbox') {
        const checked = box.querySelectorAll('input[type="checkbox"]:checked');
        if (checked.length > 2) e.target.checked = false;
      }
      updateOptCount();
    };
    updateOptCount();
  }

  function readGrid() {
    const s = currentStrategy();
    const grid = {};
    document.querySelectorAll('#opt-params .opt-param').forEach((div) => {
      const k = div.dataset.k;
      const on = div.querySelector('input[type="checkbox"]').checked;
      div.classList.toggle('off', !on);
      if (!on) return;
      const get = (role) => parseFloat(div.querySelector(`[data-role="${role}"]`).value);
      grid[k] = frange(get('lo'), get('hi'), get('step'), s.params[k].type === 'int').filter((v) => v >= s.params[k].min && v <= s.params[k].max);
      grid[k] = [...new Set(grid[k])];
    });
    return grid;
  }

  function updateOptCount() {
    const grid = readGrid();
    const keys = Object.keys(grid);
    const total = keys.length ? keys.reduce((p, k) => p * grid[k].length, 1) : 0;
    $('opt-count').textContent = keys.length ? `조합 ${total.toLocaleString()}개` + (total > MAX_COMBOS ? ` (최대 ${MAX_COMBOS.toLocaleString()}개)` : '') : '파라미터를 1~2개 고르세요';
    $('opt-go').disabled = !keys.length || total === 0 || total > MAX_COMBOS || !state.sliced;
  }

  async function runOptimization() {
    const s = currentStrategy();
    const grid = readGrid();
    const keys = Object.keys(grid);
    let combos = [{}];
    for (const k of keys) combos = combos.flatMap((c) => grid[k].map((v) => ({ ...c, [k]: v })));
    const base = readParams();
    const d = state.sliced;
    const cfg = readConfig();
    const rows = [];
    const bar = $('opt-progress');
    bar.hidden = false;
    $('opt-go').disabled = true;
    let last = performance.now();
    for (let i = 0; i < combos.length; i++) {
      let params;
      try {
        params = BT.resolveParams(s, { ...base, ...combos[i] });
      } catch (_) {
        continue; // 단기 >= 장기 같은 무효 조합은 건너뜀
      }
      const r = BT.runBacktest(d, s, params, cfg);
      rows.push({ params, metrics: r.metrics });
      if (performance.now() - last > 40) {
        bar.value = (i + 1) / combos.length;
        await new Promise((res) => setTimeout(res));
        last = performance.now();
      }
    }
    bar.hidden = true;
    $('opt-go').disabled = false;
    state.opt = { key: s.key, keys, grid, rows };
    renderOptResult();
  }

  function renderOptResult() {
    const o = state.opt;
    const s = BT.strategyByKey(o.key);
    $('opt-result').hidden = false;
    if (!o.rows.length) {
      $('opt-best').innerHTML = '유효한 조합이 없습니다. 범위를 확인하세요.';
      $('opt-apply').hidden = true;
      $('opt-chart').replaceChildren();
      $('opt-table').innerHTML = '';
      return;
    }
    const metric = $('opt-metric').value;
    const val = (r) => (Number.isFinite(r.metrics[metric]) || r.metrics[metric] === Infinity ? r.metrics[metric] : -Infinity);
    const ranked = [...o.rows].sort((a, b) => val(b) - val(a));
    const best = ranked[0];
    o.best = best;
    $('opt-apply').hidden = false;
    $('opt-best').innerHTML =
      '최고 조합: ' + o.keys.map((k) => `<b>${esc(s.params[k].label)} ${best.params[k]}</b>`).join(', ') +
      ` → ${BT.METRIC_INFO[metric][0]} <b>${BT.formatMetric(metric, best.metrics[metric])}</b>` +
      ` <span class="muted">(${o.rows.length.toLocaleString()}개 조합 중)</span>`;

    const isPct = BT.METRIC_INFO[metric][1] === 'pct';
    const scaleV = (v) => (isPct ? v * 100 : v);
    const label = BT.METRIC_INFO[metric][0] + (isPct ? ' (%)' : '');
    if (o.keys.length === 2) {
      const [a, b] = o.keys;
      const rowsV = o.grid[a];
      const colsV = o.grid[b];
      const lookup = new Map(o.rows.map((r) => [`${r.params[a]}|${r.params[b]}`, r.metrics[metric]]));
      $('opt-chart-title').textContent = `${label} (세로 ${s.params[a].label}, 가로 ${s.params[b].label})`;
      BT.charts.heatTable($('opt-chart'), {
        rowLabels: rowsV.map(String),
        colLabels: colsV.map(String),
        rowHeader: `${s.params[a].label} \\ ${s.params[b].label}`,
        values: rowsV.map((ra) => colsV.map((cb) => {
          const v = lookup.get(`${ra}|${cb}`);
          return v === undefined || !Number.isFinite(v) ? NaN : scaleV(v);
        })),
        fmt: (v) => fmtNum(v, Math.abs(v) >= 100 ? 0 : isPct ? 1 : 2),
        tip: (ri, ci, v) => `${s.params[a].label} ${rowsV[ri]}, ${s.params[b].label} ${colsV[ci]}: ${fmtNum(v, 2)}`,
        scale: 'sequential',
        highlight: [rowsV.indexOf(best.params[a]), colsV.indexOf(best.params[b])],
      });
    } else {
      const k = o.keys[0];
      const sorted = [...o.rows].sort((x, y) => x.params[k] - y.params[k]);
      $('opt-chart-title').textContent = `${s.params[k].label}에 따른 ${label}`;
      const holder = $('opt-chart');
      if (!state.charts.opt || !holder.contains(state.charts.opt.el)) {
        holder.replaceChildren();
        const div = document.createElement('div');
        holder.append(div);
        state.charts.opt = new BT.charts.TimeChart(div);
      }
      state.charts.opt.setData({
        labels: sorted.map((r) => r.params[k]),
        xName: s.params[k].label,
        height: 320,
        panels: [{ fmt: (v) => fmtNum(v, 2), series: [{ name: label, values: sorted.map((r) => scaleV(r.metrics[metric])), color: '--series-1', width: 2, points: sorted.length <= 60 }] }],
      });
    }

    const cols = ['total_return', 'cagr', 'max_drawdown', 'sharpe', 'num_trades', 'win_rate'];
    const head = [...o.keys.map((k) => s.params[k].label), ...cols.map((c) => BT.METRIC_INFO[c][0])];
    const body = ranked.slice(0, 20).map(
      (r) => `<tr>${o.keys.map((k) => `<td>${r.params[k]}</td>`).join('')}${cols.map((c) => `<td>${BT.formatMetric(c, r.metrics[c])}</td>`).join('')}</tr>`
    );
    $('opt-table').innerHTML = `<thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body.join('')}</tbody>`;
  }

  function applyBest() {
    const o = state.opt;
    if (!o || !o.best) return;
    document.querySelectorAll('#params input').forEach((i) => {
      if (o.best.params[i.dataset.param] !== undefined) i.value = o.best.params[i.dataset.param];
    });
    state.paramValues[o.key] = readParams();
    run();
    showTab('result');
  }

  // ------------------------------------------------------------ 기타
  function showTab(name) {
    document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
    for (const t of ['result', 'opt', 'data', 'replay']) $('tab-' + t).hidden = t !== name;
    if (name === 'result') Object.values(state.charts).forEach((c) => c.draw());
    if (BT.replayUI) BT.replayUI.onTab(name);
  }

  // ------------------------------------------------------------ 리플레이 모드 연결
  /*
   * 리플레이 중에는 미래 캔들이 다른 화면으로 새지 않도록
   * 결과·최적화·데이터 탭 내용을 지우고, 사이드바와 다른 탭을 잠근다.
   */
  function lockForReplay(hideInfo) {
    state.locked = true;
    clearTimeout(timer);
    const sidebar = document.querySelector('.sidebar');
    sidebar.inert = true;
    sidebar.classList.add('locked');
    sidebar.classList.toggle('masked', !!hideInfo);
    document.querySelectorAll('.tabs button').forEach((b) => (b.disabled = b.dataset.tab !== 'replay'));
    $('title').textContent = '리플레이 가상매매';
    $('subtitle').textContent = hideInfo ? '종목명과 날짜는 세션이 끝나면 공개됩니다.' : '';
    for (const id of ['verdict', 'kpis', 'compare', 'monthly', 'trades', 'trade-count', 'data-table', 'data-summary', 'opt-table', 'opt-best', 'opt-chart']) $(id).replaceChildren();
    Object.values(state.charts).forEach((c) => c.clear());
    state.opt = null;
    $('opt-result').hidden = true;
    state.result = null;
    hideError();
  }

  function unlockAfterReplay() {
    state.locked = false;
    const sidebar = document.querySelector('.sidebar');
    sidebar.inert = false;
    sidebar.classList.remove('locked', 'masked');
    document.querySelectorAll('.tabs button').forEach((b) => (b.disabled = false));
    state.charts = Object.fromEntries(Object.entries(state.charts).filter(([k]) => k !== 'opt'));
    renderOptParams();
    run();
  }

  BT.app = {
    /** 리플레이를 시작할 때 쓰는 현재 입력값 (데이터는 불러온 전체). */
    context() {
      if (!state.full) throw new Error('먼저 데이터를 불러오세요.');
      const strategy = currentStrategy();
      return { data: state.full, label: state.label, strategy, params: BT.resolveParams(strategy, readParams()), config: readConfig() };
    },
    /** 리플레이 무작위 종목 후보: 받아 둔 종목을 쓰는 중일 때만 그 목록, 아니면 빈 목록. */
    tickerSymbols: () => (state.source === 'tickers' && state.tickers ? state.tickers.slice() : []),
    loadSymbol: fetchTicker,
    lock: lockForReplay,
    unlock: unlockAfterReplay,
    showTab,
    isLocked: () => !!state.locked,
    COMPARE_KEYS,
    util: { download, fmtMoney, fmtPrice, fmtNum, esc },
  };

  function showError(msg) {
    $('error').textContent = msg;
    $('error').hidden = false;
  }
  function hideError() {
    $('error').hidden = true;
  }
  function setBusy(msg) {
    $('subtitle').textContent = msg;
  }
  function showEmpty(msg) {
    $('title').textContent = '백테스트';
    $('subtitle').textContent = msg;
  }

  init();
})();
