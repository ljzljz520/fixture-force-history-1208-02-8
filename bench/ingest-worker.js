'use strict';
/*
 * 四核摄入 lane Worker：按夹具下标 % 4 分片，各自生成并录入负载力值带，
 * 完成后把列存 TypedArray 通过 Transferable 零拷贝回传主线程。
 */
const { parentPort, workerData } = require('worker_threads');
const D = require('../src/demo-data.js');

const { lane, lanes, config } = workerData;
const t0 = process.hrtime.bigint();
const curves = D.generateLaneCurves(config, lane, lanes);
const t1 = process.hrtime.bigint();
const ingestMs = Number(t1 - t0) / 1e6;
const total = curves.reduce((s, c) => s + c.n, 0);

const transferList = [];
for (const c of curves) {
  transferList.push(c.t.buffer, c.f.buffer);
}

parentPort.postMessage({ lane, total, ingestMs, curves }, transferList);
