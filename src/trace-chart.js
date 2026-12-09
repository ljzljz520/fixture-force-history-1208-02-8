/*!
 * TraceChart —— 拉伸试验断裂点选取画布
 *  - 一条不可变原号的力值曲线（曲线键仍是 origId，更名不拆）；
 *  - 高亮当前试样窗口，窗口外淡出；点击窗口内任一点即改选断裂点；
 *  - 断裂点/峰值以十字标出，并标注该时刻的夹具名称与原号。
 * 浏览器经典脚本，挂到 globalThis.TraceChart。
 */
(function (root) {
  'use strict';

  const E = root.ReviewEngine;

  function hexRgba(hex, alpha) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '#5b9dff');
    if (!m) return 'rgba(91,157,255,' + alpha + ')';
    const n = parseInt(m[1], 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
  }

  class TraceChart {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.wrap = canvas.parentElement;
      this.store = options.store;
      this.band = options.band;
      this.specimen = options.specimen;
      this.fractureIndex = options.fractureIndex;
      this.callbacks = options.callbacks || {};
      this._hoverT = null;
      this._raf = 0;
      this._ro = null;
      this._geom = null;

      this._onDown = (e) => this._pointerDown(e);
      this._onMove = (e) => {
        const p = this._eventTime(e);
        this._hoverT = p.t;
        this.requestDraw();
      };
      this._onLeave = () => {
        this._hoverT = null;
        this.requestDraw();
      };
      canvas.addEventListener('pointerdown', this._onDown);
      canvas.addEventListener('pointermove', this._onMove);
      canvas.addEventListener('pointerleave', this._onLeave);

      this.resize();
      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(() => this.resize());
        this._ro.observe(this.wrap);
      }
    }

    destroy() {
      cancelAnimationFrame(this._raf);
      this._ro && this._ro.disconnect();
      this.canvas.removeEventListener('pointerdown', this._onDown);
      this.canvas.removeEventListener('pointermove', this._onMove);
      this.canvas.removeEventListener('pointerleave', this._onLeave);
    }

    setContext(store, band, specimen, fractureIndex) {
      this.store = store;
      this.band = band;
      this.specimen = specimen;
      this.fractureIndex = fractureIndex;
      this.requestDraw();
    }

    resize() {
      const rect = this.wrap.getBoundingClientRect();
      const w = Math.max(320, rect.width);
      const h = Math.max(220, rect.height);
      const dpr = Math.min(2, root.devicePixelRatio || 1);
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this._cssW = w;
      this._cssH = h;
      this.requestDraw();
    }

    requestDraw() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = 0;
        this.draw();
      });
    }

    _geometry() {
      const W = this._cssW;
      const H = this._cssH;
      const m = { l: 56, r: 16, t: 16, b: 56 };
      const pw = W - m.l - m.r;
      const ph = H - m.t - m.b;
      const tMin = this.store.tMin;
      const tMax = this.store.tMax;
      let yMin = Infinity;
      let yMax = -Infinity;
      const b = this.band;
      if (b) {
        const stride = Math.max(1, Math.floor(b.n / 2400));
        for (let i = 0; i < b.n; i += stride) {
          if (b.f[i] < yMin) yMin = b.f[i];
          if (b.f[i] > yMax) yMax = b.f[i];
        }
      }
      if (!isFinite(yMin)) { yMin = 0; yMax = 1; }
      const pad = (yMax - yMin) * 0.12 || 1;
      yMin -= pad;
      yMax += pad;
      const x = (t) => m.l + ((t - tMin) / (tMax - tMin || 1)) * pw;
      const y = (v) => m.t + ph - ((v - yMin) / (yMax - yMin || 1)) * ph;
      return { W, H, m, pw, ph, tMin, tMax, yMin, yMax, x, y };
    }

    _eventTime(e) {
      const rect = this.canvas.getBoundingClientRect();
      const g = this._geom || this._geometry();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const ratio = Math.min(1, Math.max(0, (mx - g.m.l) / g.pw));
      return { mx, my, t: g.tMin + ratio * (g.tMax - g.tMin) };
    }

    _pointerDown(e) {
      if (!this.band) return;
      const p = this._eventTime(e);
      const spec = this.specimen;
      const t = Math.round(p.t);
      if (t < spec.fromMs || t > spec.toMs) {
        this.callbacks.onOutOfWindow && this.callbacks.onOutOfWindow(t);
        return;
      }
      const c = this.band;
      const idx = nearestIndex(c, t);
      if (idx >= 0) this.callbacks.onPick && this.callbacks.onPick(idx);
    }

    _visiblePoints(g) {
      const c = this.band;
      const n = c.n;
      const maxPts = Math.max(360, Math.floor(g.pw * 2));
      if (n <= maxPts) {
        const all = new Array(n);
        for (let i = 0; i < n; i++) all[i] = i;
        return all;
      }
      const step = Math.ceil(n / maxPts);
      const idx = [];
      for (let i = 0; i < n; i += step) idx.push(i);
      if (idx[idx.length - 1] !== n - 1) idx.push(n - 1);
      return idx;
    }

    draw() {
      if (!this.store || !this.band || !this.specimen) return;
      const ctx = this.ctx;
      const g = this._geometry();
      this._geom = g;
      const { m, pw, ph, x, y } = g;
      const c = this.band;
      const spec = this.specimen;
      const fx = this.store.fixtures.get(spec.fixtureOrigId) || {};
      const color = fx.color || '#5b9dff';
      ctx.clearRect(0, 0, g.W, g.H);

      // 字体/基色
      ctx.fillStyle = 'rgba(13, 21, 38, 0.55)';
      ctx.fillRect(m.l, m.t, pw, ph);

      // 网格：力值横线 + 整分竖线
      const niceStep = (range, target) => {
        const raw = range / target;
        const mag = Math.pow(10, Math.floor(Math.log10(raw)));
        const norm = raw / mag;
        return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
      };
      const step = niceStep(g.yMax - g.yMin, 4);
      ctx.font = '10px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let v = Math.ceil(g.yMin / step) * step; v <= g.yMax; v += step) {
        const py = y(v);
        ctx.strokeStyle = 'rgba(255,255,255,0.05)';
        ctx.beginPath(); ctx.moveTo(m.l, py); ctx.lineTo(m.l + pw, py); ctx.stroke();
        ctx.fillStyle = '#8b99b8';
        ctx.fillText(v >= 1000 ? (v / 1000).toFixed(1) + 'k' : v.toFixed(0), m.l - 7, py);
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const tStep = 30000;
      for (let t = 0; t <= g.tMax; t += tStep) {
        const px = x(t);
        if (px < m.l - 1 || px > m.l + pw + 1) continue;
        ctx.strokeStyle = 'rgba(255,255,255,0.045)';
        ctx.beginPath(); ctx.moveTo(px, m.t); ctx.lineTo(px, m.t + ph); ctx.stroke();
        ctx.fillStyle = '#8b99b8';
        ctx.fillText(E.formatClock(t, false), px, m.t + ph + 8);
      }

      // 试样窗口高亮
      const wFrom = Math.max(spec.fromMs, g.tMin);
      const wTo = Math.min(spec.toMs, g.tMax);
      const wx1 = x(wFrom);
      const wx2 = x(wTo);
      // 窗口外压暗
      ctx.fillStyle = 'rgba(5, 9, 18, 0.55)';
      if (wx1 > m.l) ctx.fillRect(m.l, m.t, wx1 - m.l, ph);
      if (wx2 < m.l + pw) ctx.fillRect(wx2, m.t, m.l + pw - wx2, ph);
      ctx.strokeStyle = hexRgba(color, 0.55);
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(wx1, m.t); ctx.lineTo(wx1, m.t + ph); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(wx2, m.t); ctx.lineTo(wx2, m.t + ph); ctx.stroke();
      ctx.fillStyle = hexRgba(color, 0.10);
      ctx.fillRect(wx1, m.t, wx2 - wx1, ph);

      // 窗口标题
      ctx.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillStyle = hexRgba(color, 0.9);
      ctx.fillText(spec.specimenId + ' 窗口 ' + E.formatClock(spec.fromMs, false) + '–' + E.formatClock(spec.toMs, false),
        Math.max(m.l + 4, wx1 + 4), m.t + 12);

      // 力值曲线
      const idx = this._visiblePoints(g);
      ctx.save();
      ctx.beginPath();
      for (let j = 0; j < idx.length; j++) {
        const i = idx[j];
        const px = x(c.t[i]);
        const py = y(c.f[i]);
        if (j === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.7;
      ctx.lineJoin = 'round';
      ctx.globalAlpha = 0.9;
      ctx.stroke();
      ctx.restore();

      // 逐点（点数少时）
      if (c.n <= 900) {
        ctx.fillStyle = hexRgba(color, 0.85);
        for (let i = 0; i < c.n; i++) {
          ctx.beginPath();
          ctx.arc(x(c.t[i]), y(c.f[i]), 1.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 断裂点标记
      const fi = this.fractureIndex;
      if (fi >= 0 && fi < c.n) {
        const ft = c.t[fi];
        const ff = c.f[fi];
        const px = x(ft);
        const py = y(ff);
        ctx.save();
        ctx.strokeStyle = '#eaf2ff';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(px, m.t); ctx.lineTo(px, m.t + ph); ctx.stroke();
        ctx.restore();
        ctx.beginPath();
        ctx.arc(px, py, 6, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 107, 129, 0.9)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#fff';
        ctx.stroke();

        // 标签框
        const label = E.traceForceText(ff);
        const nameAt = this.store.labelAt(spec.fixtureOrigId, ft);
        ctx.font = '600 10.5px ui-monospace, Menlo, Consolas, monospace';
        const line1 = label + ' · ' + E.formatClock(ft, true);
        const line2 = nameAt + ' / ' + spec.fixtureOrigId;
        const w = Math.max(ctx.measureText(line1).width, ctx.measureText(line2).width) + 14;
        const h = 34;
        let lx = px + 10;
        if (lx + w > m.l + pw - 2) lx = px - w - 10;
        let ly = py - h - 10;
        if (ly < m.t + 2) ly = py + 12;
        ctx.fillStyle = 'rgba(11, 16, 28, 0.92)';
        ctx.strokeStyle = 'rgba(255,107,129,0.7)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(lx, ly, w, h);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#ffd3da';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(line1, lx + 7, ly + 4);
        ctx.fillStyle = '#b9c8e6';
        ctx.fillText(line2, lx + 7, ly + 19);
      }

      // 悬停十字
      if (this._hoverT != null) {
        const px = x(this._hoverT);
        if (px >= m.l && px <= m.l + pw) {
          ctx.strokeStyle = 'rgba(234,242,255,0.3)';
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(px, m.t); ctx.lineTo(px, m.t + ph); ctx.stroke();
        }
      }

      // 边框与轴标题
      ctx.strokeStyle = 'rgba(53,72,107,0.8)';
      ctx.lineWidth = 1;
      ctx.strokeRect(m.l + 0.5, m.t + 0.5, pw - 1, ph - 1);
      ctx.save();
      ctx.translate(13, m.t + ph / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = '#6f7d9c';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('力值 F (N)', 0, 0);
      ctx.restore();
    }
  }

  function nearestIndex(c, t) {
    const i = E.lowerBound(c.t, t);
    if (i <= 0) return 0;
    if (i >= c.n) return c.n - 1;
    return t - c.t[i - 1] <= c.t[i] - t ? i - 1 : i;
  }

  root.TraceChart = TraceChart;
})(typeof globalThis !== 'undefined' ? globalThis : this);
