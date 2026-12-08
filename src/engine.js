/*!
 * 夹具力值回看 · 核心引擎（无 DOM 依赖）
 *
 * 身份模型：夹具的唯一身份是不可变的“原号” origId；更名只改变某一时刻起生效的
 * 显示名称（alias），不改变曲线归属。因此一件夹具更名前后始终是同一条曲线；
 * 两件同名夹具 origId 不同，仍是两条可分别点选的曲线。
 *
 * 同时以 UMD 形式暴露：浏览器经典 <script> 挂到 globalThis.ReviewEngine，
 * Node(CJS) 中 require('../src/engine.js') 即可用于核验与基准。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ReviewEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ---------------- 基础工具 ---------------- */

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** 有序数组中第一个 arr[i] >= x 的下标 */
  function lowerBound(arr, x) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** 有序数组中第一个 arr[i] > x 的下标 */
  function upperBound(arr, x) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function deepEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  /** 毫秒 -> mm:ss.t（时间轴/核对表用） */
  function formatClock(ms, withTenth) {
    if (!Number.isFinite(ms)) return '--:--';
    const neg = ms < 0;
    const v = Math.abs(ms);
    const totalSec = v / 1000;
    const m = Math.floor(totalSec / 60);
    const s = Math.floor(totalSec % 60);
    const tenth = Math.floor((v % 1000) / 100);
    const pad = (n) => String(n).padStart(2, '0');
    let out = pad(m) + ':' + pad(s);
    if (withTenth) out += '.' + tenth;
    return (neg ? '-' : '') + out;
  }

  function formatForce(f) {
    if (!Number.isFinite(f)) return '—';
    return f >= 1000 ? (f / 1000).toFixed(2) + ' kN' : f.toFixed(1) + ' N';
  }

  /* ---------------- 示例力值带生成 ----------------
   * 每个夹具一条“压装力带”：加载斜坡 - 保压 - 卸载的周期波形，叠加
   * 波纹、漂移与确定性噪声。同一种子在浏览器 / Node / Worker 中结果一致，
   * 保证切位核验与性能基准使用完全相同的输入。 */
  function buildBandValues(cfg, slots, dtMs) {
    const rnd = mulberry32(cfg.seed || 1);
    const t = new Float64Array(slots);
    const f = new Float64Array(slots);
    const period = Math.max(2, cfg.periodSlots || 40);
    const phase = ((cfg.phaseSlots || 0) % period + period) % period;
    const mean = cfg.mean || 1000;
    const amp = cfg.amp || mean * 0.15;
    const noiseAmp = cfg.noise || 0;
    const driftAmp = cfg.drift || mean * 0.01;
    const rippleSeed = (cfg.seed || 1) % 13;

    for (let i = 0; i < slots; i++) {
      t[i] = i * dtMs;
      const p = (((i + phase) % period) + period) % period / period;
      let wave;
      if (p < 0.10) {
        const u = p / 0.10;
        wave = u * u * (3 - 2 * u); // 平滑加载
      } else if (p < 0.52) {
        wave = 1 - 0.05 * Math.sin(((p - 0.10) / 0.42) * Math.PI); // 保压微降
      } else if (p < 0.70) {
        wave = 1 - (p - 0.52) / 0.18; // 卸载
      } else {
        wave = 0;
      }
      const press = mean * (0.30 + 0.70 * wave);
      const ripple = amp * 0.22 * Math.sin((2 * Math.PI * i) / (period * 2.3) + rippleSeed);
      const drift = driftAmp * Math.sin((2 * Math.PI * i) / Math.max(8, slots * 0.5));
      const noise = (rnd() * 2 - 1) * noiseAmp;
      f[i] = Math.max(0, press + ripple + drift + noise);
    }
    return { t, f };
  }

  /* ---------------- 回看存储：原号为唯一曲线键 ---------------- */

  class ReviewStore {
    constructor() {
      /** @type {Map<string, {origId:string, initialName:string, color:string, bandPct:number, order:number}>} */
      this.fixtures = new Map();
      /** @type {Map<string, {origId:string, t:Array<number>|Float64Array, f:Array<number>|Float64Array, n:number, aliasAt?:Float64Array, aliasName?:string[]}>} */
      this.curves = new Map();
      /** @type {Map<string, Array<{at:number, name:string}>>} 更名事件（不含基线） */
      this.renames = new Map();
      this.tMin = null;
      this.tMax = null;
      this.ingested = 0;
      this.finalized = false;
    }

    addFixture(origId, spec) {
      const o = String(origId);
      if (this.fixtures.has(o)) return this.fixtures.get(o);
      const fx = {
        origId: o,
        initialName: (spec && spec.initialName) || String(o),
        color: (spec && spec.color) || '#5b9dff',
        bandPct: spec && Number.isFinite(spec.bandPct) ? spec.bandPct : 0.02,
        order: this.fixtures.size
      };
      this.fixtures.set(o, fx);
      this.curves.set(o, { origId: o, t: [], f: [], n: 0 });
      this.renames.set(o, []);
      return fx;
    }

    /** 录入一笔力值：{t, o|origId, f} */
    addRecord(r) {
      const o = String(r.o != null ? r.o : r.origId);
      let c = this.curves.get(o);
      if (!c) {
        this.addFixture(o);
        c = this.curves.get(o);
      }
      c.t.push(r.t);
      c.f.push(r.f);
      this.ingested += 1;
      if (this.tMin == null || r.t < this.tMin) this.tMin = r.t;
      if (this.tMax == null || r.t > this.tMax) this.tMax = r.t;
      return this;
    }

    /** 录入一条更名字段：{origId, at, name}，at 起（含）新名生效 */
    addRename(e) {
      const o = String(e.origId != null ? e.origId : e.o);
      if (!this.renames.has(o)) this.addFixture(o);
      this.renames.get(o).push({ at: e.at != null ? e.at : e.t, name: e.name });
      return this;
    }

    /** 从列存（Worker 回传的 TypedArray）装载，时间序列假定已升序 */
    loadColumnar(curves, fixtureSpecs, renameEvents) {
      if (Array.isArray(fixtureSpecs)) {
        for (const fx of fixtureSpecs) this.addFixture(fx.origId, fx);
      }
      for (const c of curves) {
        const o = String(c.origId);
        if (!this.fixtures.has(o)) this.addFixture(o);
        this.curves.set(o, { origId: o, t: c.t, f: c.f, n: c.n || c.t.length });
        if (this.tMin == null || c.t[0] < this.tMin) this.tMin = c.t[0];
        if (this.tMax == null || c.t[c.n - 1] > this.tMax) this.tMax = c.t[c.n - 1];
        this.ingested += c.n;
      }
      if (Array.isArray(renameEvents)) for (const r of renameEvents) this.addRename(r);
      return this;
    }

    /** 排序、列化并构建每个原号的别名生效索引 */
    finalize() {
      for (const [o, c] of this.curves) {
        if (!(c.t instanceof Float64Array)) {
          const n = c.t.length;
          const order = new Array(n);
          for (let i = 0; i < n; i++) order[i] = i;
          order.sort((a, b) => c.t[a] - c.t[b] || a - b);
          const tt = new Float64Array(n);
          const ff = new Float64Array(n);
          for (let i = 0; i < n; i++) {
            tt[i] = c.t[order[i]];
            ff[i] = c.f[order[i]];
          }
          c.t = tt;
          c.f = ff;
          c.n = n;
        }
        const evs = (this.renames.get(o) || []).slice().sort((a, b) => a.at - b.at);
        const at = new Float64Array(evs.length + 1);
        const name = new Array(evs.length + 1);
        const fx = this.fixtures.get(o);
        at[0] = -Infinity;
        name[0] = fx ? fx.initialName : (evs.length ? evs[0].name : o);
        for (let i = 0; i < evs.length; i++) {
          at[i + 1] = evs[i].at;
          name[i + 1] = evs[i].name;
        }
        c.aliasAt = at;
        c.aliasName = name;
      }
      this.finalized = true;
      return this;
    }

    /** 某原号在时刻 t 生效的夹具名称（更名边界含 at 当刻） */
    labelAt(origId, t) {
      const c = this.curves.get(String(origId));
      if (!c || !c.aliasAt) return null;
      const i = upperBound(c.aliasAt, t) - 1; // 最右 at <= t
      return c.aliasName[Math.max(0, i)];
    }

    /** 某原号在 t 附近最近的一笔点 */
    nearestIndex(origId, t) {
      const c = this.curves.get(String(origId));
      if (!c || c.n === 0) return -1;
      const i = lowerBound(c.t, t);
      if (i === 0) return 0;
      if (i >= c.n) return c.n - 1;
      return t - c.t[i - 1] <= c.t[i] - t ? i - 1 : i;
    }

    /**
     * 跳到时刻 t 的回看快照：每个原号给出“当时标签”和最近一笔点。
     * 这是“跳回旧名时段 → 显示当时标签”的热路径。
     */
    seek(t) {
      const labels = [];
      const nearest = [];
      for (const [o, c] of this.curves) {
        const fx = this.fixtures.get(o) || {};
        const name = this.labelAt(o, t);
        const idx = this.nearestIndex(o, t);
        const pt = idx >= 0
          ? { origId: o, index: idx, t: c.t[idx], f: c.f[idx], name: this.labelAt(o, c.t[idx]) }
          : null;
        labels.push({ origId: o, name, color: fx.color || '#5b9dff', initialName: fx.initialName || o });
        nearest.push(pt);
      }
      return { t, labels, nearest };
    }

    countsByFixture() {
      const out = {};
      for (const [o, c] of this.curves) out[o] = c.n;
      return out;
    }

    totalPoints() {
      let n = 0;
      for (const c of this.curves.values()) n += c.n;
      return n;
    }

    /** 每一点的 {t, origId, f, name}，按原号登记顺序、时间升序 */
    pointRows() {
      const rows = [];
      for (const [o, c] of this.curves) {
        for (let i = 0; i < c.n; i++) {
          rows.push({ t: c.t[i], origId: o, f: c.f[i], name: this.labelAt(o, c.t[i]) });
        }
      }
      return rows;
    }

    /** 别名生效列表：逐点解析出的当时名称（切位核验的比较对象） */
    aliasEffectiveList() {
      const list = [];
      for (const [o, c] of this.curves) {
        for (let i = 0; i < c.n; i++) {
          list.push([c.t[i], o, this.labelAt(o, c.t[i])]);
        }
      }
      return list;
    }

    /** 某原号的别名区间（裁剪到数据时间域），用于更名时间线与旧名时段采样 */
    aliasSegments(origId) {
      const o = String(origId);
      const c = this.curves.get(o);
      if (!c || !c.aliasAt) return [];
      const segs = [];
      for (let i = 0; i < c.aliasAt.length; i++) {
        const rawFrom = i === 0 ? -Infinity : c.aliasAt[i];
        const rawTo = i + 1 < c.aliasAt.length ? c.aliasAt[i + 1] : Infinity;
        const from = Math.max(rawFrom, this.tMin);
        const to = Math.min(rawTo, this.tMax);
        if (to >= from) {
          segs.push({
            name: c.aliasName[i],
            from,
            to,
            renameAt: i === 0 ? null : c.aliasAt[i]
          });
        }
      }
      return segs;
    }

    /** 全部更名事件，按生效时间排序 */
    allRenames() {
      const evs = [];
      for (const [o, list] of this.renames) {
        for (const e of list) evs.push({ at: e.at, origId: o, name: e.name, color: (this.fixtures.get(o) || {}).color });
      }
      evs.sort((a, b) => a.at - b.at || String(a.origId).localeCompare(String(b.origId)));
      return evs;
    }
  }

  /** 列存接收器：Worker/分片录入时直接攒 TypedArray 来源数组 */
  function createColumnarSink() {
    const buckets = new Map();
    return {
      push(r) {
        const o = String(r.o != null ? r.o : r.origId);
        let b = buckets.get(o);
        if (!b) {
          b = { t: [], f: [] };
          buckets.set(o, b);
        }
        b.t.push(r.t);
        b.f.push(r.f);
      },
      finalize() {
        const out = [];
        for (const [origId, b] of buckets) {
          out.push({ origId, t: Float64Array.from(b.t), f: Float64Array.from(b.f), n: b.t.length });
        }
        return out;
      }
    };
  }

  /* ---------------- 切位一致性核验 ----------------
   * 把同一条示例力值带的“更名字段”依次插到每个可能的切位 k（0..N）：
   *   - 完整输入：全部力值点 + 该位置的更名字段一次性建库（参考结果）；
   *   - 切流输入：前 k 个时间批 -> 更名字段 -> 其余批次，模拟分批/分片到达；
   * 逐切位比较点数、逐点别名生效列表、力值行，以及独立直解参考。 */

  function bandForceAt(bands, origId, i) {
    const b = bands[origId];
    if (b == null) return NaN;
    if (b.f instanceof Float64Array || Array.isArray(b.f)) return b.f[i];
    if (b instanceof Float64Array || Array.isArray(b)) return b[i];
    return b.values[i];
  }

  /** 独立参考解析：不经过 ReviewStore，直接按“最右 at<=t”过滤 */
  function directAliasList(fixtures, records, renameEvents) {
    const baseline = new Map();
    for (const fx of fixtures) baseline.set(String(fx.origId), fx.initialName);
    const byOrig = new Map();
    for (const r of renameEvents) {
      const o = String(r.origId);
      if (!byOrig.has(o)) byOrig.set(o, []);
      byOrig.get(o).push({ at: r.at, name: r.name });
    }
    for (const list of byOrig.values()) list.sort((a, b) => a.at - b.at);
    const resolve = (o, t) => {
      let name = baseline.get(o) || o;
      const list = byOrig.get(o);
      if (list) for (const e of list) if (e.at <= t) name = e.name;
      return name;
    };
    return records
      .slice()
      .sort((a, b) => a.t - b.t || String(a.origId).localeCompare(String(b.origId)))
      .map((r) => [r.t, String(r.origId), resolve(String(r.origId), r.t)]);
  }

  /**
   * @param {object} spec
   * @param {number} spec.slots      时间槽数 N（t_i = i*dtMs）
   * @param {number} spec.dtMs        槽间隔
   * @param {Array}  spec.fixtures   [{origId, initialName, color, bandPct}]
   * @param {Object} spec.bands      origId -> {t:Float64Array, f:Float64Array} 或数组
   * @param {{origId:string,name:string}} spec.rename 被切位扫描的更名字段
   * @param {'gap'|'sample'} [spec.mode] gap=切在相邻槽中点（含两端）；sample=切在槽时刻
   */
  function equivalenceSweep(spec) {
    const N = spec.slots;
    const dt = spec.dtMs;
    const tAt = (i) => i * dt;
    const fixtures = spec.fixtures;
    const bands = spec.bands;
    const field = spec.rename;
    const mode = spec.mode || 'gap';
    const cuts = [];
    let allPassed = true;

    const buildComplete = (cutTime) => {
      const store = new ReviewStore();
      for (const fx of fixtures) store.addFixture(fx.origId, fx);
      for (let i = 0; i < N; i++) {
        for (const fx of fixtures) {
          store.addRecord({ t: tAt(i), o: fx.origId, f: bandForceAt(bands, fx.origId, i) });
        }
      }
      store.addRename({ origId: field.origId, at: cutTime, name: field.name });
      store.finalize();
      return store;
    };

    for (let k = 0; k <= N; k++) {
      let cutTime;
      if (mode === 'sample') {
        cutTime = k < N ? tAt(k) : tAt(N - 1) + dt;
      } else if (k === 0) {
        cutTime = tAt(0); // 更名位于带首：首点起即新名
      } else if (k === N) {
        cutTime = tAt(N - 1) + dt / 2; // 更名位于带尾之后：全程旧名
      } else {
        cutTime = (tAt(k - 1) + tAt(k)) / 2; // 第 k-1 与第 k 槽之间
      }

      const ref = buildComplete(cutTime);

      // 切流：按时间批切开，更名字段插在切位
      const cut = new ReviewStore();
      for (const fx of fixtures) cut.addFixture(fx.origId, fx);
      const pushBatch = (i, store) => {
        for (const fx of fixtures) {
          store.addRecord({ t: tAt(i), o: fx.origId, f: bandForceAt(bands, fx.origId, i) });
        }
      };
      for (let i = 0; i < k; i++) pushBatch(i, cut);
      cut.addRename({ origId: field.origId, at: cutTime, name: field.name });
      for (let i = k; i < N; i++) pushBatch(i, cut);
      cut.finalize();

      const countsRef = ref.countsByFixture();
      const countsCut = cut.countsByFixture();
      const listRef = aliasSignature(ref);
      const listCut = aliasSignature(cut);
      const rowsRef = ref.pointRows();
      const rowsCut = cut.pointRows();
      const direct = directAliasList(
        fixtures,
        rowsRef.map((r) => ({ t: r.t, origId: r.origId })),
        [{ origId: field.origId, at: cutTime, name: field.name }]
      ).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

      const countsEqual = deepEqual(countsRef, countsCut);
      const aliasEqual = deepEqual(listRef, listCut);
      const referenceEqual = deepEqual(listRef, direct);
      const pointsEqual = deepEqual(
        rowsRef.map((r) => [r.t, r.origId, r.f]).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)),
        rowsCut.map((r) => [r.t, r.origId, r.f]).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1))
      );
      const pass = countsEqual && aliasEqual && referenceEqual && pointsEqual;
      allPassed = allPassed && pass;

      const sweptCurve = ref.curves.get(String(field.origId));
      let oldCount = 0;
      let newCount = 0;
      if (sweptCurve) {
        for (let i = 0; i < sweptCurve.n; i++) {
          if (sweptCurve.aliasName[upperBound(sweptCurve.aliasAt, sweptCurve.t[i]) - 1] === field.name) newCount++;
          else oldCount++;
        }
      }

      cuts.push({
        k,
        cutTime,
        mode,
        oldCount,
        newCount,
        counts: countsCut,
        countsEqual,
        aliasEqual,
        referenceEqual,
        pointsEqual,
        pass
      });
    }

    return { mode, positions: N + 1, slots: N, allPassed, cuts };
  }

  /** 别名生效列表的规范签名：按 (时间, 原号) 排序的 [t, origId, name] */
  function aliasSignature(store) {
    return store.aliasEffectiveList().slice().sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  }

  /** 固定复杂场景的分块到达等价性（事件流按随机块大小切块喂入） */
  function chunkedEquivalence(scenario, chunkSeed) {
    const rnd = mulberry32(chunkSeed || 1);
    const dt = scenario.dtMs;
    const N = scenario.slots;
    const fixtures = scenario.fixtures;

    // 完整输入参考
    const ref = new ReviewStore();
    for (const fx of fixtures) ref.addFixture(fx.origId, fx);
    for (const r of scenario.records) ref.addRecord(r);
    for (const rn of scenario.renames) ref.addRename(rn);
    ref.finalize();

    // 按时间顺序构造事件流：每个时间槽先提交该槽生效的更名，再提交该槽全部力值批
    const events = [];
    const renamesAtSlot = new Map();
    for (const rn of scenario.renames) {
      const slot = Math.round(rn.at / dt); // 演示数据的更名都落在槽边界
      if (!renamesAtSlot.has(slot)) renamesAtSlot.set(slot, []);
      renamesAtSlot.get(slot).push({ kind: 'rename', rn });
    }
    for (let s = 0; s < N; s++) {
      for (const ev of renamesAtSlot.get(s) || []) events.push(ev);
      for (const fx of fixtures) {
        const b = scenario.bands[fx.origId];
        events.push({ kind: 'record', rec: { t: s * dt, o: fx.origId, f: b.f[s] } });
      }
    }

    // 把事件流切成大小 1..12 的块，逐块摄入（模拟分批到达）
    const stream = new ReviewStore();
    for (const fx of fixtures) stream.addFixture(fx.origId, fx);
    let pos = 0;
    let chunkIndex = 0;
    while (pos < events.length) {
      const size = 1 + Math.floor(rnd() * 12);
      const end = Math.min(events.length, pos + size);
      for (let i = pos; i < end; i++) {
        const ev = events[i];
        if (ev.kind === 'rename') stream.addRename(ev.rn);
        else stream.addRecord(ev.rec);
      }
      chunkIndex++;
      pos = end;
    }
    stream.finalize();

    const rowsSig = (st) => st.pointRows().map((r) => [r.t, r.origId, r.f]).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
    return {
      chunks: chunkIndex,
      pass:
        deepEqual(ref.countsByFixture(), stream.countsByFixture()) &&
        deepEqual(aliasSignature(ref), aliasSignature(stream)) &&
        deepEqual(rowsSig(ref), rowsSig(stream)),
      refCounts: ref.countsByFixture(),
      streamCounts: stream.countsByFixture()
    };
  }

  /** 四核分片：记录按原号路由到 4 条摄入 lane，更名字段走控制面汇总后合并 */
  function shardedEquivalence(scenario, lanes) {
    const L = lanes || 4;
    const shards = Array.from({ length: L }, () => new ReviewStore());
    const laneOf = new Map();
    scenario.fixtures.forEach((fx, idx) => laneOf.set(String(fx.origId), idx % L));
    for (let li = 0; li < L; li++) {
      for (const fx of scenario.fixtures) {
        if (laneOf.get(String(fx.origId)) === li) shards[li].addFixture(fx.origId, fx);
      }
    }
    for (const r of scenario.records) {
      const o = String(r.o != null ? r.o : r.origId);
      shards[laneOf.get(o)].addRecord(r);
    }
    for (const s of shards) s.finalize();

    const merged = new ReviewStore();
    for (const fx of scenario.fixtures) merged.addFixture(fx.origId, fx);
    for (const s of shards) {
      for (const [o, c] of s.curves) merged.loadColumnar([{ origId: o, t: c.t, f: c.f, n: c.n }]);
    }
    for (const rn of scenario.renames) merged.addRename(rn);
    merged.finalize();

    const ref = new ReviewStore();
    for (const fx of scenario.fixtures) ref.addFixture(fx.origId, fx);
    for (const r of scenario.records) ref.addRecord(r);
    for (const rn of scenario.renames) ref.addRename(rn);
    ref.finalize();

    return {
      lanes: L,
      laneCounts: shards.map((s) => s.countsByFixture()),
      pass:
        deepEqual(ref.countsByFixture(), merged.countsByFixture()) &&
        deepEqual(aliasSignature(ref), aliasSignature(merged))
    };
  }

  /* ---------------- 回看延迟基准：跳回旧名时段 -> 当时标签 + 显示载荷 ---------------- */

  function collectOldIntervals(store) {
    const intervals = [];
    for (const [o] of store.curves) {
      const segs = store.aliasSegments(o);
      // 除最后一段（当前名）外，其余都是“旧名时段”
      for (let i = 0; i < segs.length - 1; i++) {
        const g = segs[i];
        if (g.to > g.from) intervals.push({ origId: o, from: g.from, to: g.to, name: g.name });
      }
    }
    return intervals;
  }

  /** 构造与 UI 文本更新同构的显示载荷（名称/原号/力值/点时间） */
  function buildLabelPaint(snap) {
    return snap.labels.map((l, i) => {
      const p = snap.nearest[i];
      return {
        origId: l.origId,
        name: l.name,
        color: l.color,
        forceText: p ? formatForce(p.f) : '—',
        pointClock: p ? formatClock(p.t, true) : '—',
        index: p ? p.index : -1
      };
    });
  }

  function percentile(sortedAsc, q) {
    if (!sortedAsc.length) return 0;
    const pos = (sortedAsc.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sortedAsc[lo];
    return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (pos - lo);
  }

  /**
   * @returns {{iters:number, p50:number,p95:number,p99:number,max:number,mean:number,
   *            thresholdMs:number, pass:boolean, oldIntervals:number, sampledOld:number}}
   * 延迟单位毫秒；计时覆盖 seek 解析 + 显示载荷构造（即“到显示当时标签”的核心路径）。
   */
  function runSeekBench(store, opts) {
    const o = opts || {};
    const iters = o.iters || 2000;
    const warmup = o.warmup || 200;
    const batch = o.batchSize || 1; // 每样本连测 batch 次取均值，规避粗粒度计时器
    const oldRatio = o.oldRatio == null ? 0.85 : o.oldRatio;
    const thresholdMs = o.thresholdMs || 95;
    const rnd = mulberry32(o.seed || 20261208);
    const oldIntervals = collectOldIntervals(store);
    const tMin = store.tMin;
    const tMax = store.tMax;
    const now = () => (typeof performance !== 'undefined' && performance.now)
      ? performance.now()
      : Number(process.hrtime.bigint()) / 1e6;

    const pickT = () => {
      if (oldIntervals.length && rnd() < oldRatio) {
        const g = oldIntervals[Math.floor(rnd() * oldIntervals.length)];
        return { t: g.from + rnd() * (g.to - g.from), old: true };
      }
      return { t: tMin + rnd() * (tMax - tMin), old: false };
    };

    const one = (t) => {
      const snap = store.seek(t);
      return buildLabelPaint(snap);
    };

    for (let i = 0; i < warmup; i++) {
      const p = pickT();
      one(p.t);
    }

    const samples = new Float64Array(iters);
    let sampledOld = 0;
    for (let i = 0; i < iters; i++) {
      const a = now();
      for (let b = 0; b < batch; b++) {
        const p = pickT();
        if (p.old && oldIntervals.some((g) => p.t >= g.from && p.t < g.to)) sampledOld++;
        one(p.t);
      }
      samples[i] = (now() - a) / batch;
    }
    const sorted = Array.from(samples).sort((x, y) => x - y);
    const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
    const p95 = percentile(sorted, 0.95);
    return {
      iters,
      probes: iters * batch,
      batchSize: batch,
      p50: percentile(sorted, 0.5),
      p95,
      p99: percentile(sorted, 0.99),
      max: sorted[sorted.length - 1],
      mean,
      thresholdMs,
      pass: p95 < thresholdMs,
      oldIntervals: oldIntervals.length,
      sampledOld
    };
  }

  return {
    mulberry32,
    lowerBound,
    upperBound,
    deepEqual,
    formatClock,
    formatForce,
    buildBandValues,
    ReviewStore,
    createColumnarSink,
    equivalenceSweep,
    directAliasList,
    chunkedEquivalence,
    shardedEquivalence,
    collectOldIntervals,
    buildLabelPaint,
    runSeekBench
  };
});
