/*!
 * 示例力值带与场景数据（浏览器 / Node / Worker 共用）
 *
 * 主线场景（180 s，20 Hz，5 件夹具，共 18 000 笔）：
 *  - FJ-0101 1号压机夹具 --00:40--> 共用车A
 *  - FJ-0102 2号压机夹具 --01:36--> 共用车A   （与 FJ-0101 同名，原号不同）
 *  - FJ-0103 预装台夹具 --00:24--> 终检B组 --02:00--> 终检共用台（两次更名，仍一条曲线）
 *  - FJ-0104 备用夹具（始终未更名）
 *  - FJ-0105 5号夹具     --01:00--> 备用夹具（与 FJ-0104 同名，原号不同）
 */
(function (root, factory) {
  const Engine = typeof require === 'function' ? require('./engine.js') : root.ReviewEngine;
  const api = factory(Engine);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ReviewDemo = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (E) {
  'use strict';

  const DURATION_MS = 180000;
  const DT_MS = 50; // 20 Hz
  const SLOTS = DURATION_MS / DT_MS; // 3600

  const FIXTURE_SPECS = [
    { origId: 'FJ-0101', initialName: '1号压机夹具', color: '#5b9dff', seed: 101, mean: 1280, amp: 260, periodSlots: 46, phaseSlots: 3, noise: 16, bandPct: 0.022 },
    { origId: 'FJ-0102', initialName: '2号压机夹具', color: '#ffb454', seed: 202, mean: 940, amp: 190, periodSlots: 53, phaseSlots: 17, noise: 13, bandPct: 0.026 },
    { origId: 'FJ-0103', initialName: '预装台夹具', color: '#46d1a3', seed: 303, mean: 1560, amp: 300, periodSlots: 61, phaseSlots: 9, noise: 20, bandPct: 0.02 },
    { origId: 'FJ-0104', initialName: '备用夹具', color: '#c792ea', seed: 404, mean: 620, amp: 120, periodSlots: 39, phaseSlots: 25, noise: 9, bandPct: 0.03 },
    { origId: 'FJ-0105', initialName: '5号夹具', color: '#ff6b81', seed: 505, mean: 1080, amp: 210, periodSlots: 44, phaseSlots: 31, noise: 15, bandPct: 0.024 }
  ];

  const RENAMES = [
    { origId: 'FJ-0101', at: 40000, name: '共用车A' },
    { origId: 'FJ-0102', at: 96000, name: '共用车A' },
    { origId: 'FJ-0103', at: 24000, name: '终检B组' },
    { origId: 'FJ-0103', at: 120000, name: '终检共用台' },
    { origId: 'FJ-0105', at: 60000, name: '备用夹具' }
  ];

  function cloneSpecs(specs) {
    return specs.map((s) => Object.assign({}, s));
  }

  /** 构建主线回看场景（records 为扁平力值笔数组，bands 为逐原号 TypedArray） */
  function buildDemoScenario() {
    const fixtures = cloneSpecs(FIXTURE_SPECS);
    const bands = {};
    const records = [];
    for (const fx of fixtures) {
      const series = E.buildBandValues(fx, SLOTS, DT_MS);
      bands[fx.origId] = series;
      for (let i = 0; i < SLOTS; i++) {
        records.push({ t: series.t[i], o: fx.origId, f: series.f[i] });
      }
    }
    return {
      name: '主线示例 · 五件夹具更名追踪',
      durationMs: DURATION_MS,
      dtMs: DT_MS,
      slots: SLOTS,
      fixtures,
      renames: RENAMES.map((r) => Object.assign({}, r)),
      records,
      bands,
      sweepRename: { origId: 'FJ-0101', name: '切位核验·新名' }
    };
  }

  /**
   * 紧凑核验力值带：复用同一套力值带模型，取前 fixtureCount 件夹具、slots 个槽。
   * 供页面“切位扫描”按钮与 Node 核验使用（每个可能切位都跑完整对比）。
   */
  function buildVerifyBandScenario(opts) {
    const o = opts || {};
    const slots = o.slots || 96;
    const dtMs = o.dtMs || 100;
    const fixtureCount = o.fixtureCount || 5;
    const specs = cloneSpecs(FIXTURE_SPECS.slice(0, fixtureCount)).map((s, i) =>
      Object.assign(s, { seed: (o.seedOffset || 0) + s.seed + i * 17, periodSlots: Math.min(s.periodSlots, Math.max(8, Math.floor(slots / 2))) })
    );
    const bands = {};
    const records = [];
    for (const fx of specs) {
      const series = E.buildBandValues(fx, slots, dtMs);
      bands[fx.origId] = series;
      for (let i = 0; i < slots; i++) records.push({ t: series.t[i], o: fx.origId, f: series.f[i] });
    }
    return {
      name: '切位核验力值带',
      slots,
      dtMs,
      durationMs: slots * dtMs,
      fixtures: specs,
      bands,
      records,
      renameField: { origId: specs[0].origId, name: o.renameName || '切位核验·新名' }
    };
  }

  /** 装入主线场景的 ReviewStore（页面与测试共用） */
  function buildDemoStore(scenario) {
    const sc = scenario || buildDemoScenario();
    const store = new E.ReviewStore();
    for (const fx of sc.fixtures) store.addFixture(fx.origId, fx);
    for (const r of sc.records) store.addRecord(r);
    for (const rn of sc.renames) store.addRename(rn);
    store.finalize();
    return store;
  }

  /* ---------------- 8000 笔/秒 · 四核接收负载 ----------------
   * 6 件夹具的采样率之和恰好 8000 笔/s；4 条摄入 lane 按夹具下标取模分片。 */
  const LOAD_DURATION_SEC = 60;
  const LOAD_FIXTURES = [
    { origId: 'FJ-L01', initialName: '负载夹具1', color: '#5b9dff', rateHz: 1500, seed: 1101, mean: 1240, amp: 260, periodSlots: 40, phaseSlots: 2, noise: 15, bandPct: 0.02 },
    { origId: 'FJ-L02', initialName: '负载夹具2', color: '#ffb454', rateHz: 1400, seed: 1102, mean: 980, amp: 190, periodSlots: 47, phaseSlots: 11, noise: 13, bandPct: 0.024 },
    { origId: 'FJ-L03', initialName: '负载夹具3', color: '#46d1a3', rateHz: 1300, seed: 1103, mean: 1520, amp: 300, periodSlots: 53, phaseSlots: 7, noise: 20, bandPct: 0.02 },
    { origId: 'FJ-L04', initialName: '负载夹具4', color: '#c792ea', rateHz: 1250, seed: 1104, mean: 640, amp: 120, periodSlots: 36, phaseSlots: 20, noise: 9, bandPct: 0.03 },
    { origId: 'FJ-L05', initialName: '负载夹具5', color: '#ff6b81', rateHz: 1300, seed: 1105, mean: 1090, amp: 210, periodSlots: 42, phaseSlots: 28, noise: 15, bandPct: 0.024 },
    { origId: 'FJ-L06', initialName: '负载夹具6', color: '#7ee787', rateHz: 1250, seed: 1106, mean: 880, amp: 170, periodSlots: 49, phaseSlots: 5, noise: 12, bandPct: 0.026 }
  ];
  const LOAD_RENAMES = [
    { origId: 'FJ-L01', at: 12000, name: '重载共用A' },
    { origId: 'FJ-L02', at: 30000, name: '重载共用A' }, // 同名对
    { origId: 'FJ-L03', at: 18000, name: '高压段B' },
    { origId: 'FJ-L03', at: 46000, name: '高压终段C' },
    { origId: 'FJ-L04', at: 25000, name: '备用负载台' },
    { origId: 'FJ-L05', at: 40000, name: '备用负载台' }, // 同名对
    { origId: 'FJ-L06', at: 52000, name: '终检负载' }
  ];

  const LOAD_CONFIG = {
    name: '四核 8000 笔/秒 · 60 秒负载',
    durationSec: LOAD_DURATION_SEC,
    targetRatePerSec: LOAD_FIXTURES.reduce((s, f) => s + f.rateHz, 0), // 8000
    lanes: 4,
    fixtures: LOAD_FIXTURES,
    renames: LOAD_RENAMES
  };

  /** 生成某一条 lane（按夹具下标 % lanes 分片）的列存曲线，Worker 调用 */
  function generateLaneCurves(config, lane, lanes) {
    const out = [];
    config.fixtures.forEach((fx, idx) => {
      if (idx % lanes !== lane) return;
      const n = Math.round(fx.rateHz * config.durationSec);
      const dtMs = 1000 / fx.rateHz;
      const series = E.buildBandValues(fx, n, dtMs);
      out.push({ origId: fx.origId, t: series.t, f: series.f, n });
    });
    return out;
  }

  /** 主线程一次性生成全量负载并建库（页面性能自检按钮使用） */
  function buildLoadStore(opts) {
    const config = Object.assign({}, LOAD_CONFIG, opts || {});
    config.fixtures = (opts && opts.fixtures) || LOAD_FIXTURES;
    config.renames = (opts && opts.renames) || LOAD_RENAMES;
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    const curves = [];
    for (let lane = 0; lane < config.lanes; lane++) {
      curves.push(...generateLaneCurves(config, lane, config.lanes));
    }
    const store = new E.ReviewStore();
    for (const fx of config.fixtures) store.addFixture(fx.origId, fx);
    store.loadColumnar(curves, null, config.renames);
    store.finalize();
    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    return { store, buildMs: t1 - t0, points: store.totalPoints(), config };
  }

  /* ---------------- 48 个拉伸试样 · 13 份更名声明 · 12 件夹具 ----------------
   * 每件夹具 = 一个拉伸试样位 (FJ-T01 … FJ-T12)，每件 4 个试样（共 48 张卡）。
   * 12 件夹具各在 01:40 更名一次；FJ-T01 在 02:20 再更名一次，共 13 份声明，
   * 用于验证“旧卡仍打开原试样的断裂瞬间”与首尾停/续。
   * 封签值 = 断裂力 + 有界偏差（±0.08 N 内），供卡片与封签值比对。
   */
  const TRACE_BATCH = {
    testCount: 48,
    fixturesPerRename: 3,
    renameFields: 13,
    renameAtMs: 100000,
    secondRenameAtMs: 140000
  };

  const TRACE_RENAME_NAMES = ['共用车A', '终检B组', '终检共用台', '备用夹具', '重载共用A'];
  const TRACE_BATCH_LABEL = 'BATCH-2026-12-A';

  function traceFixtureSpecs() {
    const specs = [];
    for (let i = 1; i <= 12; i++) {
      const k = i - 1;
      const origId = 'FJ-T' + String(i).padStart(2, '0');
      const mean = 760 + k * 14;
      specs.push({
        origId,
        initialName: '拉伸夹具T' + String(i).padStart(2, '0'),
        color: ['#5b9dff', '#ffb454', '#46d1a3', '#c792ea', '#ff6b81', '#7ee787', '#67c7d6'][k % 7],
        seed: 4201 + k * 17,
        mean,
        amp: Math.round(mean * 0.28),
        periodSlots: 61 + (k % 7) * 4,
        phaseSlots: (k * 11) % 47,
        noise: 14 + (k % 5) * 2,
        bandPct: 0.02
      });
    }
    return specs;
  }

  /**
   * 生成拉伸批次测试台：12 件夹具 × 4 试样 = 48 个试样窗口；
   * 每件夹具独立 03:00 力值曲线，每个试样在窗口内有一个确定的断裂峰。
   * 返回 fixtures / bands / records / renames（13 份声明）/ specimens（48 张卡源）。
   */
  function buildTraceBatch(opts) {
    const o = opts || {};
    const durationMs = o.durationMs || 180000;
    const dtMs = o.dtMs || 50;
    const slots = Math.round(durationMs / dtMs);
    const fixtures = traceFixtureSpecs();
    const bands = {};
    const records = [];

    for (const fx of fixtures) {
      bands[fx.origId] = E.buildBandValues(fx, slots, dtMs);
    }

    const renameAt = o.renameAtMs || TRACE_BATCH.renameAtMs;
    const secondAt = o.secondRenameAtMs || TRACE_BATCH.secondRenameAtMs;
    // 12 件各更名一次，FJ-T01 再更名一次 = 13 份声明
    const renames = fixtures.map((fx, k) => ({
      origId: fx.origId,
      at: renameAt,
      name: TRACE_RENAME_NAMES[k % TRACE_RENAME_NAMES.length]
    }));
    renames.push({ origId: 'FJ-T01', at: secondAt, name: '终检共用台' });
    for (const fx of fixtures) for (let i = 0; i < slots; i++) {
      records.push({ t: bands[fx.origId].t[i], o: fx.origId, f: bands[fx.origId].f[i] });
    }

    // 48 个试样窗口：每件夹具 4 个等长窗口；断裂峰落在窗口内
    const perFixture = 4;
    const winMs = Math.floor(durationMs / perFixture);
    const specimens = [];
    const rnd = E.mulberry32(o.sealedSeed || 20261209);
    const label = o.batchLabel || TRACE_BATCH_LABEL;
    for (let k = 0; k < fixtures.length; k++) {
      const fx = fixtures[k];
      for (let j = 0; j < perFixture; j++) {
        const fromMs = j * winMs;
        const toMs = (j + 1) * winMs - dtMs;
        const num = k * perFixture + j + 1;
        const specimenId = label + '/' + String(num).padStart(2, '0');
        const peak = E.detectFracture({ t: bands[fx.origId].t, f: bands[fx.origId].f, n: slots }, fromMs, toMs);
        // 封签值：断裂力 + 有界偏差（±0.08 N，落在 0.1 N 公差内）
        const offset = ((rnd() * 2 - 1) * 0.08);
        specimens.push({
          specimenId,
          batchNo: label,
          fixtureOrigId: fx.origId,
          fromMs,
          toMs,
          sealedForceN: peak.forceN + offset
        });
      }
    }

    return {
      fixtures,
      bands,
      records,
      renames,
      specimens,
      slots,
      dtMs,
      durationMs,
      renameAtMs: renameAt,
      secondRenameAtMs: secondAt,
      first: specimens[0],
      last: specimens[specimens.length - 1]
    };
  }

  /** 把 13 份更名声明编成带行协议的 UTF-8 字节流（首尾各插若干力值行便于停/续验证） */
  function renameDeclarationLines(renames) {
    return renames.map((r) => 'R|' + r.origId + '|' + r.at + '|' + r.name + '\n');
  }

  /** 生成完整字节流：两份更名声明的首/尾字节区间被单独返回，便于精确停住 */
  function buildTraceByteStream(opts) {
    const o = opts || {};
    const batch = o.batch || buildTraceBatch(o);
    const enc = (s) => Uint8Array.from(E.utf8Bytes(s));
    const lines = [];
    lines.push('# tensile-trace rename stream\n');
    for (const fx of batch.fixtures) lines.push('F|' + fx.origId + '|' + fx.initialName + '|' + fx.color + '\n');
    for (const l of renameDeclarationLines(batch.renames)) lines.push(l);
    const chunks = lines.map((s) => ({ text: s, bytes: enc(s) }));
    const full = new Uint8Array(chunks.reduce((s, c) => s + c.bytes.length, 0));
    let off = 0;
    for (const c of chunks) { full.set(c.bytes, off); c.offset = off; off += c.bytes.length; }
    const firstRename = chunks.find((c) => c.text.startsWith('R|'));
    const lastRename = chunks.slice().reverse().find((c) => c.text.startsWith('R|'));
    return { batch, bytes: full, chunks, firstRename, lastRename };
  }

  return {
    DURATION_MS,
    DT_MS,
    SLOTS,
    FIXTURE_SPECS,
    RENAMES,
    LOAD_CONFIG,
    TRACE_BATCH,
    buildDemoScenario,
    buildVerifyBandScenario,
    buildDemoStore,
    generateLaneCurves,
    buildLoadStore,
    buildTraceBatch,
    buildTraceByteStream,
    traceFixtureSpecs
  };
});
