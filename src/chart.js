/*!
 * ReviewChart —— Canvas 力值带曲线图
 *  - 一条原号一条连续曲线（更名不拆路径）；
 *  - 像素桶抽稀保证 18k+ 点拖拽仍 60fps；
 *  - 更名边界虚线 + 顶部避让标签；光标线、悬停命中、点选回调。
 * 浏览器经典脚本，挂到 globalThis.ReviewChart。
 */
(function (root) {
  'use strict';

  function hexRgba(hex, alpha) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '#5b9dff');
    if (!m) return 'rgba(91,157,255,' + alpha + ')';
    const n = parseInt(m[1], 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
  }

  function niceStep(range, targetCount) {
    if (!(range > 0)) return 1;
    const raw = range / targetCount;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    let step;
    if (norm <= 1) step = 1;
    else if (norm <= 2) step = 2;
    else if (norm <= 5) step = 5;
    else step = 10;
    return step * mag;
  }

  // 时间轴只取“整秒/整分”的人类友好步长，刻度落在整齐的钟点上
  const TIME_STEPS_MS = [1000, 2000, 5000, 10000, 15000, 20000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000];
  function niceTimeStep(rangeMs, targetCount) {
    const raw = rangeMs / Math.max(1, targetCount);
    for (const s of TIME_STEPS_MS) if (s >= raw) return s;
    return TIME_STEPS_MS[TIME_STEPS_MS.length - 1];
  }

  function timeTicks(tMin, tMax, targetCount) {
    const step = niceTimeStep(Math.max(1, tMax - tMin), targetCount);
    const out = [];
    for (let t = Math.ceil(tMin / step) * step; t <= tMax + step * 1e-6; t += step) out.push(t);
    const end = Math.ceil(tMax / step) * step;
    if (end > tMax && end <= tMax + step) out.push(end);
    return { step, ticks: out };
  }

  function shortForce(v) {
    const a = Math.abs(v);
    if (a >= 10000) return (v / 1000).toFixed(0) + 'k';
    if (a >= 1000) return (v / 1000).toFixed(1) + 'k';
    return v.toFixed(0);
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  class ReviewChart {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.wrap = canvas.parentElement;
      this.store = options.store;
      this.callbacks = options.callbacks || {};
      this.cursorT = 0;
      this.visible = new Set();
      this.selected = null;
      this.showBands = true;
      this.showMarkers = true;
      this.hover = null;
      this._dragging = false;
      this._downPos = null;
      this._raf = 0;
      this._geom = null;
      this._ro = null;

      this._onPointerDown = (e) => this._pointerDown(e);
      this._onPointerMove = (e) => this._pointerMove(e);
      this._onPointerUp = (e) => this._pointerUp(e);
      this._onPointerLeave = () => {
        this.hover = null;
        this.callbacks.onHover && this.callbacks.onHover(null);
        this.requestDraw();
      };
      canvas.addEventListener('pointerdown', this._onPointerDown);
      canvas.addEventListener('pointermove', this._onPointerMove);
      window.addEventListener('pointerup', this._onPointerUp);
      canvas.addEventListener('pointerleave', this._onPointerLeave);

      this.resize();
      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(() => this.resize());
        this._ro.observe(this.wrap);
      }
    }

    setStore(store) {
      this.store = store;
      this.requestDraw();
    }

    setCursor(t) {
      this.cursorT = t;
      this.requestDraw();
    }

    setView(view) {
      if (view.visible) this.visible = new Set(view.visible);
      if (view.selected !== undefined) this.selected = view.selected;
      if (view.showBands !== undefined) this.showBands = view.showBands;
      if (view.showMarkers !== undefined) this.showMarkers = view.showMarkers;
      this.requestDraw();
    }

    resize() {
      const rect = this.wrap.getBoundingClientRect();
      const w = Math.max(320, rect.width);
      const h = Math.max(260, rect.height);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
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

    destroy() {
      cancelAnimationFrame(this._raf);
      this._ro && this._ro.disconnect();
      this.canvas.removeEventListener('pointerdown', this._onPointerDown);
      this.canvas.removeEventListener('pointermove', this._onPointerMove);
      window.removeEventListener('pointerup', this._onPointerUp);
      this.canvas.removeEventListener('pointerleave', this._onPointerLeave);
    }

    /* ---------------- 坐标 ---------------- */

    _geometry() {
      const W = this._cssW;
      const H = this._cssH;
      const m = { l: 60, r: 18, t: 52, b: 62 };
      const pw = W - m.l - m.r;
      const ph = H - m.t - m.b;
      const tMin = this.store.tMin;
      const tMax = this.store.tMax;
      let yMin = Infinity;
      let yMax = -Infinity;
      for (const [o, c] of this.store.curves) {
        if (!this.visible.has(o)) continue;
        const fx = this.store.fixtures.get(o) || {};
        const pct = fx.bandPct != null ? fx.bandPct : 0.02;
        for (let i = 0; i < c.n; i += 3) {
          const v = c.f[i];
          if (this.showBands) {
            if (v * (1 - pct) < yMin) yMin = v * (1 - pct);
            if (v * (1 + pct) > yMax) yMax = v * (1 + pct);
          } else {
            if (v < yMin) yMin = v;
            if (v > yMax) yMax = v;
          }
        }
      }
      if (!isFinite(yMin)) { yMin = 0; yMax = 1; }
      const pad = (yMax - yMin) * 0.08 || 1;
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
      const t = g.tMin + ratio * (g.tMax - g.tMin);
      return { mx, my, t, rect };
    }

    _pointerDown(e) {
      const p = this._eventTime(e);
      this._dragging = true;
      this._downPos = { x: p.mx, y: p.my };
      this.canvas.setPointerCapture && this.canvas.setPointerCapture(e.pointerId);
      this.callbacks.onScrub && this.callbacks.onScrub(p.t, 'down');
    }

    _pointerMove(e) {
      const p = this._eventTime(e);
      if (this._dragging) {
        this.callbacks.onScrub && this.callbacks.onScrub(p.t, 'drag');
        return;
      }
      this._updateHover(p.mx, p.my, p.t);
    }

    _pointerUp(e) {
      const wasDragging = this._dragging;
      this._dragging = false;
      const p = this._eventTime(e);
      const moved = this._downPos ? Math.hypot(p.mx - this._downPos.x, p.my - this._downPos.y) : 99;
      if (wasDragging) {
        this.callbacks.onScrub && this.callbacks.onScrub(p.t, 'up');
      }
      if (moved < 6) {
        const hit = this._pickNearest(p.mx, p.my, p.t);
        if (hit) this.callbacks.onPick && this.callbacks.onPick(hit);
      }
    }

    _visibleCurves() {
      const out = [];
      for (const [o, c] of this.store.curves) {
        if (this.visible.has(o)) out.push({ o, c, fx: this.store.fixtures.get(o) || {} });
      }
      return out;
    }

    /** 悬停：取每个可见夹具距光标时刻最近的点，按像素距离筛选 */
    _updateHover(mx, my, t) {
      const g = this._geom || this._geometry();
      const hits = [];
      for (const { o, c, fx } of this._visibleCurves()) {
        const idx = this.store.nearestIndex(o, t);
        if (idx < 0) continue;
        const px = g.x(c.t[idx]);
        const py = g.y(c.f[idx]);
        const dist = Math.hypot(px - mx, py - my);
        if (dist <= 26) {
          hits.push({
            origId: o, index: idx, t: c.t[idx], f: c.f[idx],
            name: this.store.labelAt(o, c.t[idx]),
            color: fx.color || '#5b9dff', x: px, y: py, dist
          });
        }
      }
      hits.sort((a, b) => a.dist - b.dist);
      this.hover = { t, mx, my, hits: hits.slice(0, 6) };
      this.callbacks.onHover && this.callbacks.onHover(this.hover);
      this.requestDraw();
    }

    /** 点击点选：在时间最近点中选像素距离最近者 */
    _pickNearest(mx, my, t) {
      const g = this._geom || this._geometry();
      let best = null;
      for (const { o, c, fx } of this._visibleCurves()) {
        const idx = this.store.nearestIndex(o, t);
        if (idx < 0) continue;
        const px = g.x(c.t[idx]);
        const py = g.y(c.f[idx]);
        const dist = Math.hypot(px - mx, py - my);
        if (!best || dist < best.dist) {
          best = {
            origId: o, index: idx, t: c.t[idx], f: c.f[idx],
            name: this.store.labelAt(o, c.t[idx]),
            color: fx.color || '#5b9dff', x: px, y: py, dist
          };
        }
      }
      return best && best.dist <= 40 ? best : null;
    }

    /* ---------------- 绘制 ---------------- */

    draw() {
      if (!this.store || !this.store.finalized) return;
      const ctx = this.ctx;
      const g = this._geometry();
      this._geom = g;
      const { W, H, m, pw, ph } = g;
      ctx.clearRect(0, 0, W, H);

      // 绘图区底色
      ctx.fillStyle = 'rgba(13, 21, 38, 0.55)';
      roundRect(ctx, m.l, m.t, pw, ph, 8);
      ctx.fill();

      this._drawGrid(ctx, g);
      if (this.showMarkers) this._drawRenameMarkers(ctx, g);
      this._drawBands(ctx, g);
      this._drawCurves(ctx, g);
      this._drawCursor(ctx, g);
      this._drawHover(ctx, g);
      this._drawFrame(ctx, g);
    }

    _drawGrid(ctx, g) {
      const { m, pw, ph, yMin, yMax, x, y } = g;
      // 横向力值网格
      const step = niceStep((yMax - yMin), 5);
      const first = Math.ceil(yMin / step) * step;
      ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let v = first; v <= yMax; v += step) {
        const py = y(v);
        ctx.strokeStyle = 'rgba(255,255,255,0.06)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(m.l, py);
        ctx.lineTo(m.l + pw, py);
        ctx.stroke();
        ctx.fillStyle = '#8b99b8';
        ctx.fillText(shortForce(v), m.l - 9, py);
      }
      // 纵向时间网格：整秒/整分对齐的友好刻度（如 00:00 / 00:30 / 01:00 … 03:00）
      const { ticks: xTicks } = timeTicks(g.tMin, g.tMax, 7);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const t of xTicks) {
        const px = x(t);
        if (px < m.l - 1 || px > m.l + pw + 1) continue;
        ctx.strokeStyle = 'rgba(255,255,255,0.045)';
        ctx.beginPath();
        ctx.moveTo(px, m.t);
        ctx.lineTo(px, m.t + ph);
        ctx.stroke();
        ctx.fillStyle = '#8b99b8';
        ctx.fillText(ReviewEngine.formatClock(t, false), px, m.t + ph + 10);
      }
      // 纵轴标题
      ctx.save();
      ctx.translate(15, m.t + ph / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#6f7d9c';
      ctx.font = '11px var(--sans), sans-serif';
      ctx.fillText('力值 F (N)', 0, 0);
      ctx.restore();
    }

    _drawFrame(ctx, g) {
      const { m, pw, ph } = g;
      ctx.strokeStyle = 'rgba(53, 72, 107, 0.8)';
      ctx.lineWidth = 1;
      roundRect(ctx, m.l + 0.5, m.t + 0.5, pw - 1, ph - 1, 8);
      ctx.stroke();
    }

    _drawRenameMarkers(ctx, g) {
      const { m, pw, ph, x } = g;
      const evs = this.store.allRenames();
      const lanes = [0, 0, 0]; // 每条避让 lane 的最右 x
      ctx.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
      for (const ev of evs) {
        if (ev.at < g.tMin || ev.at > g.tMax) continue;
        const px = x(ev.at);
        const color = ev.color || '#4ea1ff';
        ctx.save();
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = hexRgba(color, 0.5);
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(px, m.t);
        ctx.lineTo(px, m.t + ph);
        ctx.stroke();
        ctx.restore();

        const label = ev.origId.replace(/^FJ-?/, '') + '·' + ev.name;
        const tw = ctx.measureText(label).width;
        const w = tw + 14;
        let lane = 0;
        while (lane < lanes.length && px - w / 2 < lanes[lane] + 6) lane++;
        if (lane < lanes.length) {
          lanes[lane] = px + w / 2;
          const ly = 5 + lane * 15;
          const lx = Math.min(m.l + pw - w - 2, Math.max(m.l + 2, px - w / 2));
          roundRect(ctx, lx, ly, w, 14, 7);
          ctx.fillStyle = hexRgba(color, 0.18);
          ctx.fill();
          ctx.strokeStyle = hexRgba(color, 0.55);
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = color;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, lx + w / 2, ly + 7.5);
        }
        // 顶部三角
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(px - 4, m.t);
        ctx.lineTo(px + 4, m.t);
        ctx.lineTo(px, m.t + 6);
        ctx.closePath();
        ctx.fill();
      }
    }

    _decimatedIndices(c, maxPoints) {
      const n = c.n;
      if (n <= maxPoints) {
        const all = new Array(n);
        for (let i = 0; i < n; i++) all[i] = i;
        return all;
      }
      const step = Math.ceil(n / maxPoints);
      const idx = [];
      for (let i = 0; i < n; i += step) idx.push(i);
      if (idx[idx.length - 1] !== n - 1) idx.push(n - 1);
      return idx;
    }

    _drawBands(ctx, g) {
      if (!this.showBands) return;
      const maxPts = Math.max(240, Math.floor(g.pw * 1.2));
      for (const { o, c, fx } of this._visibleCurves()) {
        const pct = fx.bandPct != null ? fx.bandPct : 0.02;
        const idx = this._decimatedIndices(c, maxPts);
        ctx.beginPath();
        for (let j = 0; j < idx.length; j++) {
          const i = idx[j];
          const px = g.x(c.t[i]);
          const py = g.y(c.f[i] * (1 + pct));
          if (j === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        for (let j = idx.length - 1; j >= 0; j--) {
          const i = idx[j];
          ctx.lineTo(g.x(c.t[i]), g.y(c.f[i] * (1 - pct)));
        }
        ctx.closePath();
        ctx.fillStyle = hexRgba(fx.color || '#5b9dff', this.selected && this.selected !== o ? 0.035 : 0.08);
        ctx.fill();
      }
    }

    _drawCurves(ctx, g) {
      const maxPts = Math.max(300, Math.floor(g.pw * 1.6));
      const curves = this._visibleCurves();
      // 先画非选中，再画选中，保证选中在最上层
      curves.sort((a, b) => (a.o === this.selected ? 1 : 0) - (b.o === this.selected ? 1 : 0));
      for (const { o, c, fx } of curves) {
        const color = fx.color || '#5b9dff';
        const isSel = this.selected === o;
        const dimmed = this.selected && !isSel;
        const idx = this._decimatedIndices(c, maxPts);
        ctx.save();
        ctx.beginPath();
        for (let j = 0; j < idx.length; j++) {
          const i = idx[j];
          const px = g.x(c.t[i]);
          const py = g.y(c.f[i]);
          if (j === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = color;
        ctx.globalAlpha = dimmed ? 0.4 : 0.96;
        ctx.lineWidth = isSel ? 2.6 : 1.7;
        if (isSel) {
          ctx.shadowColor = hexRgba(color, 0.7);
          ctx.shadowBlur = 10;
        }
        ctx.stroke();
        ctx.restore();

        // 选中夹具且点数不多时，叠加逐点圆点
        if (isSel && c.n <= 1400) {
          ctx.fillStyle = color;
          for (let i = 0; i < c.n; i++) {
            ctx.beginPath();
            ctx.arc(g.x(c.t[i]), g.y(c.f[i]), 1.6, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }

    _drawCursor(ctx, g) {
      const px = g.x(this.cursorT);
      if (px < g.m.l - 1 || px > g.m.l + g.pw + 1) return;
      ctx.save();
      ctx.strokeStyle = 'rgba(234, 242, 255, 0.95)';
      ctx.lineWidth = 1.6;
      ctx.shadowColor = 'rgba(160, 200, 255, 0.8)';
      ctx.shadowBlur = 6;
      ctx.beginPath();
      ctx.moveTo(px, g.m.t);
      ctx.lineTo(px, g.m.t + g.ph);
      ctx.stroke();
      ctx.restore();
      // 底部游标三角
      ctx.fillStyle = '#eaf2ff';
      ctx.beginPath();
      ctx.moveTo(px - 5, g.m.t + g.ph + 1);
      ctx.lineTo(px + 5, g.m.t + g.ph + 1);
      ctx.lineTo(px, g.m.t + g.ph + 8);
      ctx.closePath();
      ctx.fill();
    }

    _drawHover(ctx, g) {
      if (!this.hover || !this.hover.hits.length) return;
      const { mx, my, hits } = this.hover;
      ctx.save();
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = 'rgba(234,242,255,0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(mx, g.m.t);
      ctx.lineTo(mx, g.m.t + g.ph);
      ctx.stroke();
      ctx.restore();
      for (const h of hits) {
        ctx.beginPath();
        ctx.arc(h.x, h.y, 5, 0, Math.PI * 2);
        ctx.fillStyle = h.color;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }
      // 鼠标位置十字小点
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      ctx.fillRect(mx - 0.5, my - 0.5, 1, 1);
    }
  }

  root.ReviewChart = ReviewChart;
})(typeof globalThis !== 'undefined' ? globalThis : this);
