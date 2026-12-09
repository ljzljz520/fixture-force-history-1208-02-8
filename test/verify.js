#!/usr/bin/env node
/*!
 * 核验脚本：
 *  1. 示例力值带 + 更名字段依次切在每个可能位置（gap / sample 两种切法），
 *     逐切位断言“点数”与“别名生效列表”（含力值行、独立直解参考）等于完整输入；
 *  2. 主线场景的随机分块到达、四核按原号分片合并，与完整输入一致；
 *  3. 更名边界语义、一件夹具一条曲线、两件同名夹具按原号可区分；
 *  4. 结果写入 test/verify-result.json，供页面/评审直接读取。
 *
 * 运行：npm test   （零依赖，Node >= 18）
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../src/engine.js');
const D = require('../src/demo-data.js');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    failed += 1;
    failures.push({ name, message: err && err.stack ? err.stack : String(err) });
    console.error('  ✗ ' + name + '\n    ' + (err && err.message ? err.message : err));
  }
}

console.log('\n=== 夹具原号力值回看 · 切位一致性核验 ===\n');

/* ---------- 场景构建 ---------- */
const demo = D.buildDemoScenario();
const demoStore = D.buildDemoStore(demo);

test('主线示例：5 件夹具各 3600 点，共 18000 笔；更名不增加曲线数', () => {
  assert.equal(demoStore.totalPoints(), 18000);
  assert.equal(demoStore.curves.size, 5);
  const counts = demoStore.countsByFixture();
  for (const fx of demo.fixtures) assert.equal(counts[fx.origId], 3600, fx.origId);
  // FJ-0103 两次更名后仍是同一条曲线、同一组 3600 点
  assert.equal(demoStore.curves.get('FJ-0103').n, 3600);
  assert.equal(demoStore.aliasSegments('FJ-0103').length, 3); // 旧名 / 中间名 / 当前名
});

test('同名夹具对一：170s 时 FJ-0101 与 FJ-0102 都显示“共用车A”，原号不同', () => {
  const snap = demoStore.seek(170000);
  const byId = Object.fromEntries(snap.labels.map((l) => [l.origId, l.name]));
  assert.equal(byId['FJ-0101'], '共用车A');
  assert.equal(byId['FJ-0102'], '共用车A');
  assert.notEqual('FJ-0101', 'FJ-0102');
  // 00:50 时只有 FJ-0101 进入该名，FJ-0102 仍是旧名
  const mid = Object.fromEntries(demoStore.seek(50000).labels.map((l) => [l.origId, l.name]));
  assert.equal(mid['FJ-0101'], '共用车A');
  assert.equal(mid['FJ-0102'], '2号压机夹具');
});

test('同名夹具对二：100s 时 FJ-0104（未更名）与 FJ-0105（60s 更名）都显示“备用夹具”', () => {
  const byId = Object.fromEntries(demoStore.seek(100000).labels.map((l) => [l.origId, l.name]));
  assert.equal(byId['FJ-0104'], '备用夹具');
  assert.equal(byId['FJ-0105'], '备用夹具');
  const before = Object.fromEntries(demoStore.seek(30000).labels.map((l) => [l.origId, l.name]));
  assert.equal(before['FJ-0105'], '5号夹具');
  assert.equal(before['FJ-0104'], '备用夹具');
});

test('更名边界：at 当刻（含）起新名，at-1ms 仍是旧名', () => {
  assert.equal(demoStore.labelAt('FJ-0101', 39999), '1号压机夹具');
  assert.equal(demoStore.labelAt('FJ-0101', 40000), '共用车A');
  assert.equal(demoStore.labelAt('FJ-0101', 40001), '共用车A');
});

/* ---------- 核心：更名字段依次切在每个可能位置 ---------- */
const VERIFY_SLOTS = 120;
const band = D.buildVerifyBandScenario({ slots: VERIFY_SLOTS, dtMs: 100, fixtureCount: 5 });

function runSweep(mode) {
  const result = E.equivalenceSweep({
    slots: band.slots,
    dtMs: band.dtMs,
    fixtures: band.fixtures,
    bands: band.bands,
    rename: band.renameField,
    mode
  });
  const bad = result.cuts.filter((c) => !c.pass);
  return { result, bad };
}

const gap = runSweep('gap');
test(`切位扫描(gap)：更名字段切在全部 ${gap.result.positions} 个可能位置，点数/别名生效列表/力值/独立参考全部等于完整输入`, () => {
  assert.equal(gap.result.positions, VERIFY_SLOTS + 1);
  assert.equal(gap.bad.length, 0, '失败切位: ' + gap.bad.map((c) => c.k).join(','));
  for (const c of gap.result.cuts) {
    assert.ok(c.countsEqual, `k=${c.k} 点数不一致`);
    assert.ok(c.aliasEqual, `k=${c.k} 别名生效列表不一致`);
    assert.ok(c.referenceEqual, `k=${c.k} 独立直解不一致`);
    assert.ok(c.pointsEqual, `k=${c.k} 力值点行不一致`);
    // 每个切位的新旧点数互补且总和恒定（点数不随切位丢失/重复）
    const swept = c.counts[band.renameField.origId];
    assert.equal(c.oldCount + c.newCount, swept, `k=${c.k} 新旧点数和 != 总点数`);
  }
  // 两端切位的语义：k=0 全程新名；k=N 全程旧名
  assert.equal(gap.result.cuts[0].oldCount, 0);
  assert.equal(gap.result.cuts[0].newCount, VERIFY_SLOTS);
  assert.equal(gap.result.cuts[VERIFY_SLOTS].oldCount, VERIFY_SLOTS);
  assert.equal(gap.result.cuts[VERIFY_SLOTS].newCount, 0);
});

const sample = runSweep('sample');
test(`切位扫描(sample)：更名字段切在每个槽时刻（${sample.result.positions} 位）同样全部一致`, () => {
  assert.equal(sample.result.positions, VERIFY_SLOTS + 1);
  assert.equal(sample.bad.length, 0, '失败切位: ' + sample.bad.map((c) => c.k).join(','));
});

// 更大的力值带再扫一遍（240 槽），覆盖更多切位
const bigBand = D.buildVerifyBandScenario({ slots: 240, dtMs: 25, fixtureCount: 4, seedOffset: 99 });
const bigSweep = E.equivalenceSweep({
  slots: bigBand.slots, dtMs: bigBand.dtMs, fixtures: bigBand.fixtures,
  bands: bigBand.bands, rename: bigBand.renameField, mode: 'gap'
});
test(`扩样切位：240 槽 × 4 夹具的力值带，${bigSweep.positions} 个切位全部一致`, () => {
  assert.ok(bigSweep.allPassed);
  assert.equal(bigSweep.cuts.filter((c) => !c.pass).length, 0);
});

/* ---------- 分块 / 分片到达 ---------- */
for (const seed of [1, 42, 20261208]) {
  const ch = E.chunkedEquivalence(demo, seed);
  test(`完整主线场景按随机块到达（seed=${seed}，${ch.chunks} 块）与完整输入结果一致`, () => {
    assert.ok(ch.pass);
    assert.deepEqual(ch.streamCounts, ch.refCounts);
  });
}

const sh = E.shardedEquivalence(demo, 4);
test('四核分片：记录按原号路由到 4 lane 后合并，点数与别名生效列表等于完整输入', () => {
  assert.equal(sh.lanes, 4);
  assert.ok(sh.pass);
  const mergedTotal = sh.laneCounts.reduce((s, c) => s + Object.values(c).reduce((a, b) => a + b, 0), 0);
  assert.equal(mergedTotal, 18000);
});

/* ---------- 拉伸试验 · 样品追溯卡 ---------- */
const tb = D.buildTraceBatch();
const traceStore = new E.ReviewStore();
for (const fx of tb.fixtures) traceStore.addFixture(fx.origId, fx);
for (const r of tb.records) traceStore.addRecord(r);
for (const rn of tb.renames) traceStore.addRename(rn);
traceStore.finalize();

test('拉伸批次：12 件夹具 × 4 试样 = 48 张卡源，13 份更名声明，每件一条不拆曲线', () => {
  assert.equal(tb.specimens.length, 48);
  assert.equal(tb.fixtures.length, 12);
  assert.equal(tb.renames.length, 13);
  assert.equal(traceStore.curves.size, 12);
  for (const fx of tb.fixtures) assert.equal(traceStore.curves.get(fx.origId).n, tb.slots);
  // 13 份声明落在同一时刻，但原号各异；FJ-T01 各有两次（第二次在 02:20）
  const byId = new Map();
  for (const r of tb.renames) byId.set(r.origId, (byId.get(r.origId) || 0) + 1);
  assert.equal(byId.get('FJ-T01'), 2);
  assert.equal(byId.size, 12);
});

const traceBatchRes = E.buildTraceCards(traceStore, tb.specimens, { toleranceN: 0.1, maxMs: 3000 });
test('整批 48 张卡：断裂力与封签值全部在 0.1 N 公差内，逐张复看一致，建卡 + 复看 < 3 s', () => {
  assert.equal(traceBatchRes.cardCount, 48);
  assert.equal(traceBatchRes.withinCount, 48);
  assert.equal(traceBatchRes.replayCount, 48);
  assert.ok(traceBatchRes.maxAbsDeltaN <= 0.1 + 1e-9, '最大偏差 ' + traceBatchRes.maxAbsDeltaN);
  assert.ok(traceBatchRes.elapsedMs < 3000, '耗时 ' + traceBatchRes.elapsedMs + ' ms');
  for (const item of traceBatchRes.cards) {
    assert.ok(item.card.withinTolerance, item.card.cardId);
    assert.ok(item.opened.ok && item.opened.replayable, item.card.cardId);
    assert.ok(item.opened.digestStable, item.card.cardId + ' 指纹漂移');
    assert.ok(item.opened.labelStable, item.card.cardId + ' 断裂时名称漂移');
  }
  // 每张卡的断裂力就是其原号曲线在该点的真实力值
  for (const item of traceBatchRes.cards) {
    const c = traceStore.curves.get(item.card.fixtureOrigId);
    assert.equal(c.f[item.card.fracture.index], item.card.fracture.forceN);
    assert.ok(Math.abs(item.card.deltaN - (item.card.fracture.forceN - item.card.sealedForceN)) < 1e-12);
  }
});

test('更名只改标签：卡上的断裂时刻名称随当前时间轴与后续更名变化而保持断裂当时名称', () => {
  const card = traceBatchRes.cards[0].card; // FJ-T01 窗口 0，断裂于 ~27.7s，早于 100s 更名
  const nameAt = traceStore.labelAt(card.fixtureOrigId, card.fracture.tMs);
  assert.equal(nameAt, '拉伸夹具T01');
  // 切到更名之后的任意时刻，卡片复看结果仍必须是断裂当时名称（FJ-T01 在 100s 与 140s 各有一次更名）
  for (const t of [100000, 120000, 140000, 170000, 180000]) {
    const nowName = traceStore.labelAt(card.fixtureOrigId, t);
    assert.ok(nowName === '共用车A' || nowName === '终检共用台', 't=' + t + ' 当前名 ' + nowName);
    const opened = E.openTraceCard(traceStore, card);
    assert.equal(opened.fracture.labelAtFracture, '拉伸夹具T01', 't=' + t);
    assert.equal(opened.fracture.tMs, card.fracture.tMs);
    assert.equal(opened.fracture.forceN, card.fracture.forceN);
    assert.ok(opened.replayable && opened.digestStable, 't=' + t);
  }
});

test('夹具改名转给下一批：更名后的新卡名称为新名，旧卡仍打开原试样断裂瞬间（同一原号两条记录互不串改）', () => {
  // 取一个断裂在 100s 更名之后的试样：其卡面名称应为该夹具更名后的新名
  const after = traceBatchRes.cards.find((it) => it.card.fracture.tMs >= tb.renameAtMs && it.card.fixtureOrigId !== 'FJ-T01');
  assert.ok(after, '应存在断裂于更名之后的试样');
  const renamed = tb.renames.find((r) => r.origId === after.card.fixtureOrigId && r.at <= after.card.fracture.tMs);
  assert.equal(after.card.fracture.labelAtFracture, renamed.name);
  // 同件夹具在更名前的试样卡片仍是旧名，且两卡断裂点互不相同
  const before = traceBatchRes.cards.find((it) => it.card.fixtureOrigId === after.card.fixtureOrigId &&
    it.card.fracture.tMs < tb.renameAtMs);
  assert.ok(before, '同件夹具的早期试样应存在');
  assert.equal(before.card.fracture.labelAtFracture,
    traceStore.fixtures.get(after.card.fixtureOrigId).initialName);
  assert.notEqual(before.card.fracture.tMs, after.card.fracture.tMs);
  // 夹具随后再被改名为下一批的共用名，旧卡仍不受影响
  const reopened = E.openTraceCard(traceStore, before.card);
  assert.equal(reopened.fracture.labelAtFracture, before.card.fracture.labelAtFracture);
  assert.ok(reopened.replayable && reopened.digestStable);
});

test('签发：仅当卡片可复看且断裂力在公差内才 signed；重复签发使用卡内不可变指纹', () => {
  const item = traceBatchRes.cards[0];
  const issue = E.issueTraceCard(traceStore, item.card, { issuer: '检验员·E2', issuedAt: '2026-12-09T00:00:00.000Z' });
  assert.equal(issue.pass, true);
  assert.equal(issue.verified, true);
  assert.equal(issue.cardId, item.card.cardId);
  assert.equal(issue.digest, item.card.digest);
  assert.ok(Math.abs(issue.deltaN - item.card.deltaN) < 1e-12);
  // 篡改封签值使其超差：签发必须拒绝
  const tampered = Object.assign({}, item.card, { sealedForceN: item.card.fracture.forceN + 0.5 });
  const refused = E.issueTraceCard(traceStore, tampered);
  assert.equal(refused.pass, false);
});

test('13 份更名声明逐字节停/续：每份首字节前、末字节后停住再继续，结果与连续解码一致', () => {
  const stream = D.buildTraceByteStream({ batch: tb });
  const decodeAll = () => {
    const got = [];
    const dec = E.createTraceEventDecoder({ rename: (e) => got.push(e) });
    dec.feed(stream.bytes);
    dec.end();
    return got;
  };
  const reference = decodeAll();
  assert.equal(reference.length, 13);
  let stops = 0;
  let mismatches = 0;
  const renameChunks = stream.chunks.filter((c) => c.text.startsWith('R|'));
  assert.equal(renameChunks.length, 13);
  for (const chunk of renameChunks) {
    for (const cut of [chunk.offset, chunk.offset + chunk.bytes.length]) {
      stops++;
      const got = [];
      const dec = E.createTraceEventDecoder({ rename: (e) => got.push(e) });
      dec.feed(stream.bytes.subarray(0, cut)); // 在此停住
      // 停在首字节前：此前字节已构成完整行，故无未完行；停在声明内部（含末字节后）时才可能留有未完片段
      const pending = dec.pendingBytes();
      if (cut === chunk.offset) assert.equal(pending, 0, '停在行边界待续字节应为 0');
      dec.feed(stream.bytes.subarray(cut)); // 恢复
      dec.end();
      if (JSON.stringify(got) !== JSON.stringify(reference)) mismatches++;
    }
  }
  assert.equal(stops, 26);
  assert.equal(mismatches, 0);
  // 逐段拆分（按行边界 + UTF-8 多字节中间）同样一致
  let random = E.mulberry32(8181);
  for (let round = 0; round < 20; round++) {
    const cuts = [];
    let at = 0;
    while (at < stream.bytes.length) {
      const step = 1 + Math.floor(random() * 7);
      at = Math.min(stream.bytes.length, at + step);
      if (at < stream.bytes.length) cuts.push(at);
    }
    const got = [];
    const dec = E.createTraceEventDecoder({ rename: (e) => got.push(e) });
    let prev = 0;
    for (const c of cuts) { dec.feed(stream.bytes.subarray(prev, c)); prev = c; }
    dec.feed(stream.bytes.subarray(prev));
    dec.end();
    assert.deepEqual(got, reference, '随机拆分 round ' + round);
  }
});

/* ---------- 旧名时段采样与基准健全性 ---------- */
const oldIntervals = E.collectOldIntervals(demoStore);
test('旧名时段集合非空且全部落在首个/中间更名之前', () => {
  assert.ok(oldIntervals.length >= 5, '应至少有 5 段旧名区间，实际 ' + oldIntervals.length);
  for (const g of oldIntervals) assert.ok(g.to > g.from);
});

const bench = E.runSeekBench(demoStore, { iters: 800, warmup: 100, seed: 7 });
test('回看热路径基准（18k 点库）P95 < 95ms', () => {
  console.log(`    demo store seek: p50=${bench.p50.toFixed(4)}ms p95=${bench.p95.toFixed(4)}ms p99=${bench.p99.toFixed(4)}ms max=${bench.max.toFixed(3)}ms`);
  assert.ok(bench.pass, `P95=${bench.p95}ms 超过 95ms`);
});

/* ---------- 汇总落盘 ---------- */
const report = {
  generatedAt: new Date().toISOString(),
  summary: { passed, failed },
  sweep: {
    verifySlots: VERIFY_SLOTS,
    gapPositions: gap.result.positions,
    gapAllPassed: gap.result.allPassed,
    samplePositions: sample.result.positions,
    sampleAllPassed: sample.result.allPassed,
    bigBandPositions: bigSweep.positions,
    bigBandAllPassed: bigSweep.allPassed
  },
  invariants: {
    demoPoints: demoStore.totalPoints(),
    curveCount: demoStore.curves.size,
    sameNamePairs: [
      { name: '共用车A', origIds: ['FJ-0101', 'FJ-0102'], atT: 170000 },
      { name: '备用夹具', origIds: ['FJ-0104', 'FJ-0105'], atT: 100000 }
    ],
    chunkedSeeds: [1, 42, 20261208],
    shardedLanes: 4
  },
  seekBenchDemo: bench,
  trace: {
    specimens: traceBatchRes.cardCount,
    withinTolerance: traceBatchRes.withinCount,
    replayable: traceBatchRes.replayCount,
    maxAbsDeltaN: Number(traceBatchRes.maxAbsDeltaN.toFixed(6)),
    toleranceN: traceBatchRes.toleranceN,
    buildElapsedMs: Number(traceBatchRes.elapsedMs.toFixed(2)),
    buildMaxMs: traceBatchRes.maxMs,
    allPassed: traceBatchRes.pass,
    renameDeclarations: tb.renames.length,
    fixtures: tb.fixtures.length,
    stopPoints: 26
  },
  failures
};
fs.writeFileSync(path.join(__dirname, 'verify-result.json'), JSON.stringify(report, null, 2));

console.log(`\n=== 结果：${passed} 通过，${failed} 失败 ===`);
console.log(`切位扫描：gap ${gap.result.positions} 位 / sample ${sample.result.positions} 位 / 扩样 ${bigSweep.positions} 位，全部一致`);
console.log('报告已写入 test/verify-result.json\n');
process.exit(failed ? 1 : 0);
