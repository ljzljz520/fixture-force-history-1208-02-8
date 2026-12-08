#!/usr/bin/env node
/*!
 * 性能基准：
 *  A. 四核（4 个 worker_threads lane）并行接收 8000 笔/秒 × 60 s = 480 000 笔；
 *  B. 在合并后的完整库上，随机跳回任一“旧名时段”，测量
 *     seek 标签解析 + 显示载荷构造（页面更新当时标签的同构路径）的 P95，
 *     验收线 P95 < 95 ms。
 *
 * 运行：npm run bench            （可用 ITERS=5000 DURATION=60 调整）
 * 输出：bench/results.json 与控制台摘要；P95 不达标时退出码 1。
 */
'use strict';

const { Worker } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../src/engine.js');
const D = require('../src/demo-data.js');

const ITERS = Number(process.env.ITERS || 3000);
const WARMUP = Number(process.env.WARMUP || 300);
const DURATION_SEC = Number(process.env.DURATION || D.LOAD_CONFIG.durationSec);
const THRESHOLD_MS = 95;

const config = Object.assign({}, D.LOAD_CONFIG, { durationSec: DURATION_SEC });

function runLane(lane, lanes) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'ingest-worker.js'), {
      workerData: { lane, lanes, config }
    });
    let settled = false;
    worker.on('message', (msg) => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      resolve(msg);
    });
    worker.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    worker.on('exit', (code) => {
      // 收到消息后主动 terminate 也会触发 exit（code 可能为 1），属正常路径
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`lane ${lane} worker exited code ${code}`));
      }
    });
  });
}

async function main() {
  const startedAt = new Date().toISOString();
  const wall0 = performance.now();
  const laneMessages = await Promise.all(
    Array.from({ length: config.lanes }, (_, lane) => runLane(lane, config.lanes))
  );
  const wallMs = performance.now() - wall0;

  const totalRecords = laneMessages.reduce((s, m) => s + m.total, 0);
  const maxLaneMs = Math.max(...laneMessages.map((m) => m.ingestMs));
  const laneStats = laneMessages
    .slice()
    .sort((a, b) => a.lane - b.lane)
    .map((m) => ({
      lane: m.lane,
      records: m.total,
      ingestMs: Number(m.ingestMs.toFixed(2)),
      ratePerSec: Math.round(m.total / (m.ingestMs / 1000))
    }));
  const ingest = {
    targetRatePerSec: config.targetRatePerSec,
    durationSec: DURATION_SEC,
    totalRecords,
    lanes: config.lanes,
    parallelComputeMs: Number(maxLaneMs.toFixed(2)),
    wallIncludingSpawnMs: Number(wallMs.toFixed(2)),
    aggregateRatePerSec: Math.round(totalRecords / (maxLaneMs / 1000)),
    wallRatePerSec: Math.round(totalRecords / (wallMs / 1000)),
    keepsUpTarget: totalRecords / (maxLaneMs / 1000) >= config.targetRatePerSec,
    lanes: laneStats
  };

  // 用四核回传的列存合并成回看库（与页面同一 ReviewStore 路径）
  const store = new E.ReviewStore();
  for (const fx of config.fixtures) store.addFixture(fx.origId, fx);
  const curves = laneMessages.flatMap((m) => m.curves);
  store.loadColumnar(curves, null, config.renames);
  store.finalize();

  const seek = E.runSeekBench(store, { iters: ITERS, warmup: WARMUP, seed: 20261208, oldRatio: 0.85, thresholdMs: THRESHOLD_MS });

  // 额外做一次“真实 UI 写 DOM 文本”量级的载荷计时（字符串拼接已含在 bench 内），
  // 并统计旧名区间覆盖情况
  const oldIntervals = E.collectOldIntervals(store);
  const result = {
    generatedAt: startedAt,
    host: { node: process.version, platform: process.platform, arch: process.arch },
    ingest,
    seek: {
      iters: seek.iters,
      warmup: WARMUP,
      oldNameRatio: 0.85,
      sampledOldNameHits: seek.sampledOld,
      oldNameIntervals: seek.oldIntervals,
      p50Ms: Number(seek.p50.toFixed(4)),
      p95Ms: Number(seek.p95.toFixed(4)),
      p99Ms: Number(seek.p99.toFixed(4)),
      maxMs: Number(seek.max.toFixed(3)),
      meanMs: Number(seek.mean.toFixed(4)),
      thresholdMs: THRESHOLD_MS,
      pass: seek.pass
    },
    store: {
      points: store.totalPoints(),
      fixtures: store.curves.size,
      timeRangeMs: [store.tMin, store.tMax],
      renameEvents: store.allRenames().length
    },
    overallPass: ingest.keepsUpTarget && seek.pass
  };

  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify(result, null, 2));

  console.log('\n=== 四核 8000 笔/秒 接收 + 旧名回看 P95 基准 ===\n');
  console.log(`负载：${config.fixtures.length} 件夹具 × ${DURATION_SEC}s，目标 ${config.targetRatePerSec} 笔/s，共 ${totalRecords.toLocaleString()} 笔`);
  console.log(`摄入（4 worker 并行）：单 lane 最长计算 ${maxLaneMs.toFixed(1)} ms，聚合 ${ingest.aggregateRatePerSec.toLocaleString()} 笔/s`);
  for (const l of laneStats) {
    console.log(`  lane ${l.lane}: ${l.records.toLocaleString()} 笔 / ${l.ingestMs} ms = ${l.ratePerSec.toLocaleString()} 笔/s`);
  }
  console.log(`\n回看跳转到旧名时段 -> 显示当时标签（${ITERS} 次，${seek.sampledOld} 次命中旧名区间，${seek.oldIntervals} 段旧名区间）：`);
  console.log(`  P50=${seek.p50.toFixed(3)} ms  P95=${seek.p95.toFixed(3)} ms  P99=${seek.p99.toFixed(3)} ms  max=${seek.max.toFixed(2)} ms`);
  console.log(`  验收线 P95 < ${THRESHOLD_MS} ms：${seek.pass ? 'PASS' : 'FAIL'}`);
  console.log(`\n结果已写入 bench/results.json；总判定：${result.overallPass ? 'PASS' : 'FAIL'}\n`);

  process.exit(result.overallPass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
