/*
 * 외부 라이브러리 없이 canvas 로 그리는 차트.
 *  - TimeChart: 여러 패널을 위아래로 쌓은 선/영역 차트 (마우스를 올리면 세로선과 툴팁)
 *  - heatTable: 값에 따라 칸 색이 바뀌는 표
 * 색은 CSS 변수(--series-1 등)를 그릴 때마다 읽어서 라이트/다크 모드를 따라간다.
 */
(function (root) {
  'use strict';
  const BT = (root.BT = root.BT || {});

  function cssVar(el, value) {
    if (typeof value === 'string' && value.startsWith('--')) {
      return getComputedStyle(el).getPropertyValue(value).trim() || '#888';
    }
    return value;
  }

  function niceTicks(min, max, count = 5) {
    if (!(max > min)) return [min];
    const span = max - min;
    const step0 = span / count;
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const err = step0 / mag;
    const step = (err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1) * mag;
    const ticks = [];
    for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
    return ticks;
  }

  function logTicks(min, max) {
    const ticks = [];
    for (let e = Math.floor(Math.log10(min)); e <= Math.ceil(Math.log10(max)); e++) {
      for (const m of [1, 2, 5]) {
        const v = m * Math.pow(10, e);
        if (v >= min && v <= max) ticks.push(v);
      }
    }
    return ticks.length >= 2 ? ticks : niceTicks(min, max);
  }

  function compact(v) {
    const a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
    if (a >= 1e4) return (v / 1e3).toFixed(0) + 'k';
    if (a >= 1e3) return (v / 1e3).toFixed(1) + 'k';
    if (a >= 100) return v.toFixed(0);
    if (a >= 1) return v.toFixed(1).replace(/\.0$/, '');
    return v.toFixed(2);
  }

  /** 눈금 간격보다 정밀하게 표시한다 (간격이 좁으면 10k, 10k 처럼 겹치지 않게). */
  function tickLabel(v, step) {
    if (!step) return compact(v);
    if (step >= 1000 && step % 1000 === 0) return compact(v);
    if (step >= 1) return Math.round(v).toLocaleString('en-US');
    return v.toFixed(Math.min(6, -Math.floor(Math.log10(step))));
  }

  const MONTHS = ['1월', '2월', '3월', '4월', '5월', '6월', '7월', '8월', '9월', '10월', '11월', '12월'];

  class TimeChart {
    /**
     * spec = {
     *   t: [ms] 또는 labels: [문자열] (가로축),
     *   height: 픽셀,
     *   panels: [{ weight, yLabel, log, fmt, hlines: [], vlines: [봉 위치], series: [{ name, values, color, width, fill, dash, points }],
     *              markers: [{ i, y, color, dir: 'up'|'down', label }] }],
     *   drawings: [{ h: 가격 } | { a: [i, 가격], b: [i, 가격] }]  첫 패널에 그릴 선 (i 는 xOffset 을 더한 위치),
     *   xOffset: 0번 봉의 위치, editable: 우클릭으로 선 추가/삭제, onDrawingsChange: 바뀐 뒤 호출,
     *   toLocal/fromLocal: 선의 위치 ↔ 화면 봉 번호 변환 (주봉처럼 xOffset 으로 안 되는 경우),
     *   padRight: 마지막 봉 오른쪽에 비워 둘 봉 수
     * 계열 kind: 'bars' 는 0 에서 올라가는 막대 (거래량). rising[i] 가 참이면 up 색, 아니면 down 색.
     * }
     */
    constructor(container) {
      this.el = container;
      this.el.classList.add('chart');
      this.legend = document.createElement('div');
      this.legend.className = 'chart-legend';
      this.stage = document.createElement('div');
      this.stage.className = 'chart-stage';
      this.base = document.createElement('canvas');
      this.overlay = document.createElement('canvas');
      this.overlay.className = 'chart-overlay';
      this.tip = document.createElement('div');
      this.tip.className = 'chart-tip';
      this.tip.hidden = true;
      this.stage.append(this.base, this.overlay, this.tip);
      this.el.append(this.legend, this.stage);
      this.hoverIdx = null;
      this.stage.addEventListener('mousemove', (e) => this.onMove(e));
      this.stage.addEventListener('mouseleave', () => this.setHover(null));
      this.stage.addEventListener('touchmove', (e) => this.onMove(e.touches[0]), { passive: true });
      // 우클릭 선 긋기: 끌면 추세선, 제자리 클릭이면 수평선, 선 위에서 클릭하면 삭제
      this.stage.addEventListener('contextmenu', (e) => {
        if (this.spec && this.spec.editable) e.preventDefault();
      });
      this.stage.addEventListener('mousedown', (e) => this.onDrawStart(e));
      this.onDrawMove = this.onDrawMove.bind(this);
      this.onDrawEnd = this.onDrawEnd.bind(this);
      this.onDrawKey = this.onDrawKey.bind(this);
      this.blockMenu = (e) => e.preventDefault();
      new ResizeObserver(() => this.draw()).observe(this.stage);
    }

    setData(spec) {
      this.spec = spec;
      this.renderLegend();
      this.draw();
    }

    renderLegend() {
      const items = [];
      for (const p of this.spec.panels) {
        for (const s of p.series) if (!s.noLegend) items.push({ name: s.name, color: s.kind === 'candle' && s.up ? s.up : s.color, color2: s.kind === 'candle' && s.down, kind: s.kind === 'candle' ? (s.up ? 'candle2' : 'candle') : 'line', dash: s.dash });
        const seen = new Set();
        for (const m of p.markers || []) {
          if (seen.has(m.dir)) continue;
          seen.add(m.dir);
          items.push({ name: m.legend, color: m.color, kind: m.dir });
        }
      }
      this.legend.replaceChildren(
        ...items.map((it) => {
          const span = document.createElement('span');
          span.className = 'legend-item';
          const sw = document.createElement('i');
          sw.className = 'swatch ' + (it.kind === 'line' ? 'swatch-line' + (it.dash ? ' dashed' : '') : 'swatch-' + it.kind);
          sw.style.setProperty('--c', it.color.startsWith('--') ? `var(${it.color})` : it.color);
          if (it.color2) sw.style.setProperty('--c2', it.color2.startsWith('--') ? `var(${it.color2})` : it.color2);
          span.append(sw, document.createTextNode(it.name));
          return span;
        })
      );
      this.legend.hidden = items.length < 2;
    }

    n() {
      return this.spec.t ? this.spec.t.length : this.spec.labels.length;
    }

    layout() {
      const w = this.stage.clientWidth;
      const h = this.spec.height || 360;
      const m = { l: 58, r: 14, t: 10, b: 26 };
      const gap = 18;
      const panels = this.spec.panels;
      const totalW = panels.reduce((s, p) => s + (p.weight || 1), 0);
      const avail = h - m.t - m.b - gap * (panels.length - 1);
      let y = m.t;
      const boxes = panels.map((p) => {
        const ph = (avail * (p.weight || 1)) / totalW;
        const box = { x: m.l, y, w: Math.max(10, w - m.l - m.r), h: ph };
        y += ph + gap;
        return box;
      });
      return { w, h, boxes };
    }

    /** 가로축 전체가 몇 봉 간격인지 (오른쪽 여백 포함). */
    span() {
      return Math.max(0, this.n() - 1) + ((this.spec && this.spec.padRight) || 0);
    }

    xOf(i, box) {
      const span = this.span();
      return span <= 0 ? box.x + box.w / 2 : box.x + (i / span) * box.w;
    }

    toLocal(pos) {
      return this.spec.toLocal ? this.spec.toLocal(pos) : pos - (this.spec.xOffset || 0);
    }

    fromLocal(i) {
      return this.spec.fromLocal ? this.spec.fromLocal(i) : i + (this.spec.xOffset || 0);
    }

    scaleFor(p, box) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const s of p.series) {
        if (s.kind === 'bars') {
          lo = Math.min(lo, 0);
          hi = Math.max(hi, 0);
        }
        for (const arr of s.kind === 'candle' ? [s.high, s.low] : [s.values]) {
          for (const v of arr) if (Number.isFinite(v) && (!p.log || v > 0)) {
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
      }
      for (const v of p.hlines || []) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
      for (const m of p.markers || []) {
        lo = Math.min(lo, m.y);
        hi = Math.max(hi, m.y);
      }
      if (p.series.some((s) => s.fill)) {
        lo = Math.min(lo, 0);
        hi = Math.max(hi, 0);
      }
      if (!Number.isFinite(lo)) [lo, hi] = [0, 1];
      if (p.log) {
        const pad = Math.pow(hi / lo, 0.04);
        lo /= pad;
        hi *= pad;
        const L = Math.log(lo);
        const H = Math.log(hi);
        return {
          ticks: logTicks(lo, hi),
          y: (v) => box.y + box.h - ((Math.log(v) - L) / (H - L || 1)) * box.h,
          v: (y) => Math.exp(L + ((box.y + box.h - y) / box.h) * (H - L)),
        };
      }
      const pad = (hi - lo || Math.abs(hi) || 1) * 0.06;
      if (lo !== 0) lo -= pad;
      if (hi !== 0) hi += pad;
      return {
        ticks: niceTicks(lo, hi, Math.max(3, Math.round(box.h / 50))),
        y: (v) => box.y + box.h - ((v - lo) / (hi - lo || 1)) * box.h,
        v: (y) => lo + ((box.y + box.h - y) / box.h) * (hi - lo),
      };
    }

    xTicks(box) {
      const n = this.n();
      if (this.spec.labels) {
        const every = Math.max(1, Math.ceil(n / Math.max(2, box.w / 60)));
        const out = [];
        for (let i = 0; i < n; i += every) out.push({ i, text: String(this.spec.labels[i]) });
        return out;
      }
      const t = this.spec.t;
      const years = (t[n - 1] - t[0]) / 3.156e10;
      const maxTicks = Math.max(2, Math.floor(box.w / 70));
      const out = [];
      if (years < 0.3) {
        // 몇 달 이내: 일정한 캔들 간격으로 월/일 표시
        const every = Math.max(1, Math.ceil(n / maxTicks));
        for (let i = 0; i < n; i += every) {
          const d = new Date(t[i]);
          out.push({ i, text: `${d.getUTCMonth() + 1}/${d.getUTCDate()}` });
        }
        return out;
      }
      let prevKey = null;
      const stepYears = Math.max(1, Math.ceil(years / maxTicks));
      const stepMonths = [1, 2, 3, 6].find((s) => (years * 12) / s <= maxTicks) || 12;
      for (let i = 0; i < n; i++) {
        const d = new Date(t[i]);
        const y = d.getUTCFullYear();
        const mo = d.getUTCMonth();
        if (years > 2.5) {
          if (y !== prevKey && i > 0 && y % stepYears === 0) out.push({ i, text: String(y) });
          prevKey = y;
        } else {
          const key = y * 12 + mo;
          if (key !== prevKey && i > 0 && mo % stepMonths === 0) out.push({ i, text: mo === 0 ? `${y}` : MONTHS[mo] });
          prevKey = key;
        }
      }
      return out;
    }

    draw() {
      if (!this.spec) return;
      const { w, h, boxes } = this.layout();
      const dpr = window.devicePixelRatio || 1;
      for (const cv of [this.base, this.overlay]) {
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
        cv.style.width = w + 'px';
        cv.style.height = h + 'px';
      }
      this.stage.style.height = h + 'px';
      const ctx = this.base.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const el = this.el;
      const ink2 = cssVar(el, '--text-secondary');
      const grid = cssVar(el, '--grid');
      const axis = cssVar(el, '--axis');
      const surface = cssVar(el, '--surface-1');
      const font = getComputedStyle(el).fontFamily;
      ctx.font = `11px ${font}`;
      this.scales = [];
      this.boxes = boxes;

      this.spec.panels.forEach((p, k) => {
        const box = boxes[k];
        const sc = this.scaleFor(p, box);
        this.scales.push(sc);
        // 격자와 y축 눈금
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        const step = sc.ticks.length > 1 ? Math.abs(sc.ticks[1] - sc.ticks[0]) : 0;
        const tickFmt = p.tickFmt || ((v) => tickLabel(v, step));
        for (const v of sc.ticks) {
          const y = Math.round(sc.y(v)) + 0.5;
          if (y < box.y - 1 || y > box.y + box.h + 1) continue;
          ctx.strokeStyle = grid;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(box.x, y);
          ctx.lineTo(box.x + box.w, y);
          ctx.stroke();
          ctx.fillStyle = ink2;
          ctx.fillText(tickFmt(v), box.x - 8, y);
        }
        ctx.strokeStyle = axis;
        ctx.beginPath();
        ctx.moveTo(box.x, Math.round(box.y + box.h) + 0.5);
        ctx.lineTo(box.x + box.w, Math.round(box.y + box.h) + 0.5);
        ctx.stroke();
        if (p.yLabel) {
          ctx.save();
          ctx.translate(12, box.y + box.h / 2);
          ctx.rotate(-Math.PI / 2);
          ctx.textAlign = 'center';
          ctx.fillStyle = ink2;
          ctx.fillText(p.yLabel, 0, 0);
          ctx.restore();
        }
        for (const i of p.vlines || []) {
          const x = Math.round(this.xOf(i, box)) + 0.5;
          ctx.strokeStyle = axis;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(x, box.y);
          ctx.lineTo(x, box.y + box.h);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        for (const v of p.hlines || []) {
          const y = Math.round(sc.y(v)) + 0.5;
          ctx.strokeStyle = axis;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(box.x, y);
          ctx.lineTo(box.x + box.w, y);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        ctx.save();
        ctx.beginPath();
        ctx.rect(box.x, box.y - 2, box.w, box.h + 4);
        ctx.clip();
        for (const s of p.series) {
          const color = cssVar(el, s.color);
          const vals = s.values;
          if (s.kind === 'candle') {
            this.drawCandles(ctx, s, sc, box, color, surface, s.up && cssVar(el, s.up), s.down && cssVar(el, s.down));
            continue;
          }
          if (s.kind === 'bars') {
            this.drawBars(ctx, s, sc, box, color, s.up && cssVar(el, s.up), s.down && cssVar(el, s.down));
            continue;
          }
          if (s.fill) {
            const y0 = sc.y(0);
            ctx.fillStyle = color;
            ctx.globalAlpha = s.fillAlpha || 0.16;
            ctx.beginPath();
            let open = false;
            let lastX = 0;
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isFinite(vals[i])) continue;
              const x = this.xOf(i, box);
              if (!open) {
                ctx.moveTo(x, y0);
                open = true;
              }
              ctx.lineTo(x, sc.y(vals[i]));
              lastX = x;
            }
            ctx.lineTo(lastX, y0);
            ctx.closePath();
            ctx.fill();
            ctx.globalAlpha = 1;
          }
          ctx.strokeStyle = color;
          ctx.lineWidth = s.width || 1.5;
          ctx.lineJoin = 'round';
          ctx.setLineDash(s.dash ? [5, 4] : []);
          ctx.beginPath();
          let pen = false;
          for (let i = 0; i < vals.length; i++) {
            const v = vals[i];
            if (!Number.isFinite(v) || (p.log && v <= 0)) {
              pen = false;
              continue;
            }
            const x = this.xOf(i, box);
            const y = sc.y(v);
            if (pen) ctx.lineTo(x, y);
            else ctx.moveTo(x, y);
            pen = true;
          }
          ctx.stroke();
          ctx.setLineDash([]);
          if (s.points) {
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isFinite(vals[i])) continue;
              ctx.beginPath();
              ctx.arc(this.xOf(i, box), sc.y(vals[i]), 4, 0, Math.PI * 2);
              ctx.fillStyle = color;
              ctx.fill();
              ctx.lineWidth = 2;
              ctx.strokeStyle = surface;
              ctx.stroke();
            }
          }
        }
        for (const m of p.markers || []) {
          const x = this.xOf(m.i, box);
          const y = sc.y(m.y);
          const s = 6;
          const off = m.dir === 'up' ? s + 4 : -(s + 4);
          ctx.beginPath();
          if (m.dir === 'up') {
            ctx.moveTo(x, y + off - s);
            ctx.lineTo(x + s, y + off + s * 0.8);
            ctx.lineTo(x - s, y + off + s * 0.8);
          } else {
            ctx.moveTo(x, y + off + s);
            ctx.lineTo(x + s, y + off - s * 0.8);
            ctx.lineTo(x - s, y + off - s * 0.8);
          }
          ctx.closePath();
          ctx.fillStyle = cssVar(el, m.color);
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = surface;
          ctx.stroke();
        }
        if (k === 0 && this.spec.drawings) this.drawLines(ctx, box, sc, this.spec.drawings);
        ctx.restore();
      });

      // 가로축 (마지막 패널 아래)
      const last = boxes[boxes.length - 1];
      ctx.fillStyle = ink2;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const tk of this.xTicks(last)) ctx.fillText(tk.text, this.xOf(tk.i, last), last.y + last.h + 7);
      this.drawOverlay();
    }

    /** 캔들: 양봉은 속이 빈 몸통, 음봉은 채운 몸통 (매수·매도 마커 색과 겹치지 않게 무채색). */
    /** up/down 색이 있으면 상승·하락을 색으로 채우고, 없으면 한 색으로 (상승은 속이 빈) 그린다. */
    drawCandles(ctx, s, sc, box, color, surface, upColor, downColor) {
      const n = this.n();
      const bw = Math.max(1, Math.min(14, (box.w / Math.max(this.span(), 1)) * 0.68));
      ctx.lineWidth = 1;
      for (let i = 0; i < n; i++) {
        const o = s.open[i];
        const c = s.close[i];
        if (!Number.isFinite(o) || !Number.isFinite(c)) continue;
        const x = Math.round(this.xOf(i, box)) + 0.5;
        const yh = sc.y(s.high[i]);
        const yl = sc.y(s.low[i]);
        const yo = sc.y(o);
        const yc = sc.y(c);
        const rising = c >= o;
        const col = rising ? upColor || color : downColor || color;
        ctx.strokeStyle = col;
        ctx.beginPath();
        ctx.moveTo(x, yh);
        ctx.lineTo(x, yl);
        ctx.stroke();
        const top = Math.min(yo, yc);
        const hgt = Math.max(1, Math.abs(yc - yo));
        ctx.fillStyle = upColor ? col : rising ? surface : color;
        ctx.fillRect(x - bw / 2, top, bw, hgt);
        ctx.strokeRect(x - bw / 2, top, bw, hgt);
      }
    }

    /** 막대: 0 에서 값까지. 캔들과 같은 폭, 조금 옅게. */
    drawBars(ctx, s, sc, box, color, upColor, downColor) {
      const n = this.n();
      const bw = Math.max(1, Math.min(14, (box.w / Math.max(this.span(), 1)) * 0.68));
      const y0 = sc.y(0);
      ctx.save();
      ctx.globalAlpha = 0.6;
      for (let i = 0; i < n; i++) {
        const v = s.values[i];
        if (!Number.isFinite(v) || v <= 0) continue;
        const x = Math.round(this.xOf(i, box)) + 0.5;
        const y = sc.y(v);
        ctx.fillStyle = s.rising ? (s.rising[i] ? upColor || color : downColor || color) : color;
        ctx.fillRect(x - bw / 2, y, bw, Math.max(1, y0 - y));
      }
      ctx.restore();
    }

    /** 그린 내용을 모두 지운다 (화면에 남은 데이터가 없도록). */
    clear() {
      this.spec = null;
      this.boxes = null;
      this.hoverIdx = null;
      for (const cv of [this.base, this.overlay]) cv.getContext('2d').clearRect(0, 0, cv.width, cv.height);
      this.legend.replaceChildren();
      this.tip.hidden = true;
      this.tip.replaceChildren();
    }

    onMove(e) {
      if (!this.spec || !this.boxes || this.drag) return;
      const rect = this.stage.getBoundingClientRect();
      const box = this.boxes[0];
      const x = e.clientX - rect.left;
      const n = this.n();
      let i = Math.round(((x - box.x) / box.w) * this.span());
      i = Math.max(0, Math.min(n - 1, i));
      this.setHover(i, e.clientX - rect.left, e.clientY - rect.top);
    }

    setHover(i, mx, my) {
      this.hoverIdx = i;
      this.drawOverlay();
      if (i === null) {
        this.tip.hidden = true;
        return;
      }
      const spec = this.spec;
      const head = spec.labels ? `${spec.xName || ''} ${spec.labels[i]}` : BT.fmtDate(spec.t[i]);
      const rows = [];
      for (const p of spec.panels) {
        for (const s of p.series) {
          const v = s.values[i];
          if (!Number.isFinite(v) || s.noTip) continue;
          if (s.kind === 'candle') {
            const f = p.fmt || compact;
            for (const [k, arr] of [['시가', s.open], ['고가', s.high], ['저가', s.low], ['종가', s.close]]) {
              rows.push(`<div class="tip-row"><span>${k}</span><b>${f(arr[i])}</b></div>`);
            }
            continue;
          }
          rows.push(`<div class="tip-row"><i class="swatch swatch-line" style="--c:${s.color.startsWith('--') ? `var(${s.color})` : s.color}"></i><span>${s.name}</span><b>${(p.fmt || compact)(v)}</b></div>`);
        }
        for (const m of p.markers || []) {
          if (m.i === i) rows.push(`<div class="tip-row"><i class="swatch swatch-${m.dir}" style="--c:${m.color.startsWith('--') ? `var(${m.color})` : m.color}"></i><span>${m.label}</span></div>`);
        }
      }
      this.tip.innerHTML = `<div class="tip-head">${head}</div>${rows.join('')}`;
      this.tip.hidden = false;
      const tw = this.tip.offsetWidth;
      const th = this.tip.offsetHeight;
      const W = this.stage.clientWidth;
      let left = mx + 14;
      if (left + tw > W - 4) left = mx - tw - 14;
      this.tip.style.left = Math.max(4, left) + 'px';
      this.tip.style.top = Math.max(0, Math.min(my - th / 2, this.stage.clientHeight - th)) + 'px';
    }

    // ------------------------------------------------------------ 선 긋기
    linePx(d, box, sc) {
      if (d.h !== undefined) return { x1: box.x, y1: sc.y(d.h), x2: box.x + box.w, y2: sc.y(d.h) };
      return { x1: this.xOf(this.toLocal(d.a[0]), box), y1: sc.y(d.a[1]), x2: this.xOf(this.toLocal(d.b[0]), box), y2: sc.y(d.b[1]) };
    }

    drawLines(ctx, box, sc, list, preview) {
      const ink = cssVar(this.el, '--text-primary');
      const fmt = this.spec.panels[0].fmt || compact;
      ctx.save();
      ctx.beginPath();
      ctx.rect(box.x, box.y, box.w, box.h);
      ctx.clip();
      ctx.strokeStyle = ink;
      ctx.fillStyle = ink;
      ctx.lineWidth = 1.5;
      ctx.lineCap = 'round';
      if (preview) ctx.setLineDash([5, 4]);
      for (const d of list) {
        const p = this.linePx(d, box, sc);
        ctx.beginPath();
        ctx.moveTo(p.x1, p.y1);
        ctx.lineTo(p.x2, p.y2);
        ctx.stroke();
        if (d.h !== undefined) {
          // 수평선 가격 표시
          ctx.textAlign = 'right';
          ctx.textBaseline = 'bottom';
          ctx.fillText(fmt(d.h), box.x + box.w - 4, p.y1 - 3);
        }
      }
      ctx.restore();
    }

    /**
     * 마우스 위치 → 첫 패널 기준 (봉 위치, 값).
     * inside 면 패널 밖일 때 null. 아니면 패널 밖도 같은 비율로 이어서 계산한다
     * (끌다가 차트 밖으로 나가도 선의 기울기가 그대로 유지되고, 패널 밖 부분은 잘려 보인다).
     */
    pointAt(e, inside) {
      if (!this.boxes || !this.scales) return null;
      const rect = this.stage.getBoundingClientRect();
      const box = this.boxes[0];
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (inside && (x < box.x || x > box.x + box.w || y < box.y || y > box.y + box.h)) return null;
      const span = this.span();
      const i = span <= 0 ? 0 : ((x - box.x) / box.w) * span;
      return { x, y, i: this.fromLocal(i), v: this.scales[0].v(y) };
    }

    hitLine(pt) {
      const box = this.boxes[0];
      const sc = this.scales[0];
      const list = this.spec.drawings || [];
      for (let k = list.length - 1; k >= 0; k--) {
        const p = this.linePx(list[k], box, sc);
        const dx = p.x2 - p.x1;
        const dy = p.y2 - p.y1;
        const len2 = dx * dx + dy * dy;
        const t = len2 ? Math.max(0, Math.min(1, ((pt.x - p.x1) * dx + (pt.y - p.y1) * dy) / len2)) : 0;
        if (Math.hypot(pt.x - (p.x1 + t * dx), pt.y - (p.y1 + t * dy)) <= 6) return k;
      }
      return -1;
    }

    onDrawStart(e) {
      if (e.button !== 2 || !this.spec || !this.spec.editable || !this.spec.drawings) return;
      const pt = this.pointAt(e, true);
      if (!pt) return;
      e.preventDefault();
      if (this.drag) this.stopDrag();
      this.drag = { start: pt, end: pt };
      this.setHover(null);
      window.addEventListener('mousemove', this.onDrawMove);
      window.addEventListener('mouseup', this.onDrawEnd);
      window.addEventListener('keydown', this.onDrawKey, true);
      // 차트 밖에서 버튼을 놓아도 (Windows 는 놓을 때) 브라우저 우클릭 메뉴가 뜨지 않게
      window.addEventListener('contextmenu', this.blockMenu, true);
    }

    stopDrag() {
      window.removeEventListener('mousemove', this.onDrawMove);
      window.removeEventListener('mouseup', this.onDrawEnd);
      window.removeEventListener('keydown', this.onDrawKey, true);
      // contextmenu 는 mouseup 바로 뒤에 오므로 한 박자 늦게 푼다
      setTimeout(() => window.removeEventListener('contextmenu', this.blockMenu, true), 0);
      this.drag = null;
      this.drawOverlay();
    }

    onDrawMove(e) {
      if (!this.drag) return;
      // 브라우저 창 밖에서 버튼을 놓으면 mouseup 이 오지 않는다: 버튼이 풀린 것을 보면 거기서 끝낸다
      if (!(e.buttons & 2)) {
        this.onDrawEnd(e, true);
        return;
      }
      this.drag.end = this.pointAt(e, false);
      this.drawOverlay();
    }

    /** Esc: 긋던 선 취소 */
    onDrawKey(e) {
      if (e.key !== 'Escape' || !this.drag) return;
      e.preventDefault();
      e.stopPropagation();
      this.stopDrag();
    }

    onDrawEnd(e, released) {
      if (!released && e.button !== 2) return; // 끄는 중 다른 버튼은 무시
      const drag = this.drag;
      this.stopDrag();
      if (!drag || !this.spec || !this.boxes) return;
      const { start } = drag;
      const end = released ? drag.end : this.pointAt(e, false) || drag.end;
      const list = this.spec.drawings;
      if (Math.hypot(end.x - start.x, end.y - start.y) < 5) {
        const hit = this.hitLine(start);
        if (hit >= 0) list.splice(hit, 1);
        else list.push({ h: start.v });
      } else {
        list.push({ a: [start.i, start.v], b: [end.i, end.v] });
      }
      this.draw();
      if (this.spec.onDrawingsChange) this.spec.onDrawingsChange(list);
    }

    drawOverlay() {
      if (!this.boxes) return;
      const ctx = this.overlay.getContext('2d');
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
      if (this.drag && this.drag.end) {
        const { start, end } = this.drag;
        this.drawLines(ctx, this.boxes[0], this.scales[0], [{ a: [start.i, start.v], b: [end.i, end.v] }], true);
        return;
      }
      const i = this.hoverIdx;
      if (i === null || i === undefined) return;
      const el = this.el;
      const surface = cssVar(el, '--surface-1');
      ctx.strokeStyle = cssVar(el, '--text-secondary');
      ctx.lineWidth = 1;
      this.spec.panels.forEach((p, k) => {
        const box = this.boxes[k];
        const x = Math.round(this.xOf(i, box)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, box.y);
        ctx.lineTo(x, box.y + box.h);
        ctx.stroke();
        for (const s of p.series) {
          const v = s.values[i];
          if (s.kind === 'bars' || !Number.isFinite(v) || (p.log && v <= 0)) continue;
          ctx.beginPath();
          ctx.arc(x, this.scales[k].y(v), 4, 0, Math.PI * 2);
          ctx.fillStyle = cssVar(el, s.color);
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = surface;
          ctx.stroke();
          ctx.strokeStyle = cssVar(el, '--text-secondary');
          ctx.lineWidth = 1;
        }
      });
    }
  }

  // ------------------------------------------------------------ 히트맵 표
  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    return [0, 2, 4].map((k) => parseInt(h.slice(k, k + 2), 16));
  }
  function mix(a, b, t) {
    const A = hexToRgb(a);
    const B = hexToRgb(b);
    return A.map((v, k) => Math.round(v + (B[k] - v) * t));
  }
  function rampColor(stops, t) {
    t = Math.max(0, Math.min(1, t));
    for (let k = 1; k < stops.length; k++) {
      if (t <= stops[k][0]) {
        const [p0, c0] = stops[k - 1];
        const [p1, c1] = stops[k];
        return mix(c0, c1, (t - p0) / (p1 - p0 || 1));
      }
    }
    return hexToRgb(stops[stops.length - 1][1]);
  }
  const luminance = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

  /**
   * opts = { rowLabels, colLabels, values: [[...]], fmt, tip(r, c, v), scale: 'diverging'|'sequential',
   *          rowHeader, highlight: [r, c] }
   */
  function heatTable(container, opts) {
    const el = container;
    const neg = cssVar(el, '--div-neg');
    const mid = cssVar(el, '--div-mid');
    const pos = cssVar(el, '--div-pos');
    const seqLo = cssVar(el, '--seq-lo');
    const seqMid = cssVar(el, '--seq-mid');
    const seqHi = cssVar(el, '--seq-hi');
    const flat = opts.values.flat().filter(Number.isFinite);
    let lo = Math.min(...flat);
    let hi = Math.max(...flat);
    const bound = Math.max(Math.abs(lo), Math.abs(hi)) || 1;
    const color = (v) => {
      if (opts.scale === 'diverging') return rampColor([[0, neg], [0.5, mid], [1, pos]], 0.5 + v / (2 * bound));
      return rampColor([[0, seqLo], [0.5, seqMid], [1, seqHi]], hi > lo ? (v - lo) / (hi - lo) : 0.5);
    };
    const table = document.createElement('table');
    table.className = 'heat';
    const thead = table.createTHead().insertRow();
    const corner = document.createElement('th');
    corner.textContent = opts.rowHeader || '';
    thead.append(corner);
    for (const c of opts.colLabels) {
      const th = document.createElement('th');
      th.textContent = c;
      thead.append(th);
    }
    const body = table.createTBody();
    opts.rowLabels.forEach((rl, r) => {
      const tr = body.insertRow();
      const th = document.createElement('th');
      th.textContent = rl;
      tr.append(th);
      opts.colLabels.forEach((_, c) => {
        const td = tr.insertCell();
        const v = opts.values[r][c];
        if (!Number.isFinite(v)) {
          td.className = 'empty';
          return;
        }
        const rgb = color(v);
        td.style.background = `rgb(${rgb.join(',')})`;
        td.style.color = luminance(rgb) > 0.55 ? '#191919' : '#ffffff';
        td.textContent = opts.fmt(v);
        td.title = opts.tip ? opts.tip(r, c, v) : '';
        if (opts.highlight && opts.highlight[0] === r && opts.highlight[1] === c) td.classList.add('best');
      });
    });
    container.replaceChildren(table);
  }

  BT.charts = { TimeChart, heatTable, compact };
})(typeof window !== 'undefined' ? window : globalThis);
