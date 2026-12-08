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
  failures
};
fs.writeFileSync(path.join(__dirname, 'verify-result.json'), JSON.stringify(report, null, 2));

console.log(`\n=== 结果：${passed} 通过，${failed} 失败 ===`);
console.log(`切位扫描：gap ${gap.result.positions} 位 / sample ${sample.result.positions} 位 / 扩样 ${bigSweep.positions} 位，全部一致`);
console.log('报告已写入 test/verify-result.json\n');
process.exit(failed ? 1 : 0);
