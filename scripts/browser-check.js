#!/usr/bin/env node
/*
 * 真实浏览器（Playwright + 本地 arm64 Chromium headless shell）端到端核验：
 *  - 页面初始化、切位扫描面板 97 位全过；
 *  - 时间轴/图表拖动跨过更名边界，标签在旧名/新名间切换；
 *  - 两件同名夹具分别点选、逐点核对、图表点选钉点；
 *  - 拉伸试验样品追溯卡：48 张整批公差/复看、曲线点选断裂点、
 *    改名后旧卡仍回到原试样断裂瞬间、签发、13 份更名声明首尾停/续；
 *  - 页内 48 万笔 P95 基准与 Node 四核结果面板；
 *  - 浏览器内 “seekTo + DOM 更新 + Canvas 重绘” 全路径 P95 < 95ms；
 *  - file:// 直开同样可用；产出截图、/tmp/browser-check.json 与 test/browser-check-result.json。
 *
 * 运行（需要先 npm install --no-save playwright 并 npx playwright install chromium，
 * 以及本机缺失的 Chromium 系统库通过 LD_LIBRARY_PATH 注入；库路径自动探测 /tmp/pw-deps 等）：
 *   PW_LIB_DIRS=/tmp/pw-deps/root/usr/lib/aarch64-linux-gnu node scripts/browser-check.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const SHELL = process.env.PW_SHELL ||
  '/home/node/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = process.env.BASE_URL || 'http://localhost:8123/';
const SHOT_DIR = '/tmp';
const results = { checks: [], consoleErrors: [], browserLatency: null, pageBench: null };

function check(name, cond, extra) {
  results.checks.push({ name, pass: !!cond, extra: extra || null });
  console.log((cond ? '  ✓ ' : '  ✗ ') + name + (extra ? '  ' + JSON.stringify(extra) : ''));
  if (!cond) process.exitCode = 1;
}

async function attachListeners(page, tag) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') results.consoleErrors.push('[' + tag + '] ' + msg.text());
  });
  page.on('pageerror', (err) => results.consoleErrors.push('[' + tag + '] PAGEERROR ' + err.message));
}

async function runHttpChecks(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 1 });
  await attachListeners(page, 'http');
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => window.__reviewReady && window.__reviewSelfTest, null, { timeout: 20000 });

  const boot = await page.evaluate(() => ({
    ready: !!window.__reviewReady,
    sweep: window.__reviewSelfTest,
    chips: {
      points: document.getElementById('chip-points').textContent.replace(/\s+/g, ' ').trim(),
      fixtures: document.getElementById('chip-fixtures').textContent.replace(/\s+/g, ' ').trim()
    },
    rowCount: document.querySelectorAll('.fx-row').length,
    ptRowCount: document.querySelectorAll('.pt-row').length,
    aliasItems: document.querySelectorAll('.alias-item').length,
    tlTicks: document.querySelectorAll('.tl-tick').length
  }));
  check('页面启动且切位自检完成（97 位全过）', boot.ready && boot.sweep.passed && boot.sweep.positions === 97, boot.sweep);
  check('清单 5 行 / 逐点表 5 行 / 选中 FJ-0101 更名条目 2（基线+1 次更名）/ 时间轴刻度 5',
    boot.rowCount === 5 && boot.ptRowCount === 5 && boot.aliasItems === 2 && boot.tlTicks === 5, boot);
  check('顶栏笔数 18,000、原号 5', /18,000/.test(boot.chips.points) && /5/.test(boot.chips.fixtures), boot.chips);

  const sweepRows = await page.$$eval('#sweep-tbody tr', (trs) => ({
    n: trs.length,
    fail: trs.filter((t) => t.classList.contains('row-fail')).length,
    summary: document.getElementById('sweep-summary').textContent.trim()
  }));
  check('自检表渲染 97 行且无失败行，摘要含“全部 97 个切位一致”',
    sweepRows.n === 97 && sweepRows.fail === 0 && /全部\s*97\s*个切位一致/.test(sweepRows.summary),
    { n: sweepRows.n, fail: sweepRows.fail });

  // 初始时刻 t=0：FJ-0101 仍是旧名
  const nameAt = async (id) => page.textContent('.fx-row[data-id="' + id + '"] .fx-name-text');
  check('t=0 时 FJ-0101 显示旧名“1号压机夹具”', (await nameAt('FJ-0101')) === '1号压机夹具', await nameAt('FJ-0101'));

  // 直接 API 跳到 100s / 170s，核对同名对
  await page.evaluate(() => window.__review.seekTo(100000));
  const at100 = await page.evaluate(() => {
    const ids = ['FJ-0101', 'FJ-0102', 'FJ-0104', 'FJ-0105'];
    return Object.fromEntries(ids.map((id) => [id, document.querySelector('.fx-row[data-id="' + id + '"] .fx-name-text').textContent]));
  });
  check('100s：FJ-0104 与 FJ-0105 同名“备用夹具”（原号不同）',
    at100['FJ-0104'] === '备用夹具' && at100['FJ-0105'] === '备用夹具', at100);
  await page.evaluate(() => window.__review.seekTo(170000));
  const at170 = await page.evaluate(() => {
    const ids = ['FJ-0101', 'FJ-0102', 'FJ-0103'];
    return Object.fromEntries(ids.map((id) => [id, document.querySelector('.fx-row[data-id="' + id + '"] .fx-name-text').textContent]));
  });
  check('170s：FJ-0101/FJ-0102 同名“共用车A”，FJ-0103 为“终检共用台”',
    at170['FJ-0101'] === '共用车A' && at170['FJ-0102'] === '共用车A' && at170['FJ-0103'] === '终检共用台', at170);

  // 时间轴真实拖拽：先拖到 37.8s（FJ-0101 40s 更名之前），再拖到 43.2s（之后）
  const tl = await page.$('#timeline');
  const box = await tl.boundingBox();
  const dragTo = async (ratio) => {
    const y = box.y + box.height / 2;
    const x0 = box.x + 8;
    const x1 = box.x + box.width * ratio;
    await page.mouse.move(x0, y);
    await page.mouse.down();
    await page.mouse.move(x1, y, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(60);
  };
  await dragTo(37800 / 180000);
  const beforeName = await nameAt('FJ-0101');
  const tBefore = await page.evaluate(() => window.__review.state.t);
  check('时间轴拖到更名前（≈37.8s）：FJ-0101 标签回到旧名', beforeName === '1号压机夹具' && tBefore < 40000, { beforeName, tBefore });
  await dragTo(43200 / 180000);
  const afterName = await nameAt('FJ-0101');
  const tAfter = await page.evaluate(() => window.__review.state.t);
  check('时间轴拖到更名后（≈43.2s）：FJ-0101 标签变为“共用车A”且仍只有一条曲线',
    afterName === '共用车A' && tAfter >= 40000 && await page.evaluate(() => window.__review.store.curves.get('FJ-0101').n === 3600),
    { afterName, tAfter });

  // 分别点选同名夹具 FJ-0102
  await page.click('.fx-row[data-id="FJ-0102"]');
  const sel1 = await page.evaluate(() => window.__review.state.selected);
  check('点击清单行可单独选中 FJ-0102（与 FJ-0101 独立）', sel1 === 'FJ-0102', { sel1 });
  await page.click('.fx-row[data-id="FJ-0101"]');
  const sel2 = await page.evaluate(() => window.__review.state.selected);
  check('再点 FJ-0101 可切换选中，两件同名夹具互不影响', sel2 === 'FJ-0101', { sel2 });
  await page.click('.fx-row[data-id="FJ-0102"]');

  // 逐点步进（所选 FJ-0102）
  await page.click('#btn-next-point');
  await page.click('#btn-next-point');
  await page.click('#btn-prev-point');
  const pin = await page.evaluate(() => ({
    pinned: window.__review.state.pinned,
    detailVisible: !document.getElementById('pinned-detail').hidden,
    detailText: document.getElementById('pinned-detail').textContent.replace(/\s+/g, ' ').trim()
  }));
  check('上一点/下一点步进产生钉点，核对卡显示原号 FJ-0102 与当时名称',
    pin.pinned && pin.pinned.origId === 'FJ-0102' && pin.detailVisible &&
    pin.detailText.includes('FJ-0102') && pin.detailText.includes('力值'), pin);

  // 图表上点击 FJ-0103 在 30s 的真实点（该时刻已更名为“终检B组”）
  const target = await page.evaluate(() => {
    const R = window.__review;
    const id = 'FJ-0103';
    const c = R.store.curves.get(id);
    const idx = R.store.nearestIndex(id, 30000);
    const g = R.chart._geom;
    const r = document.getElementById('chart').getBoundingClientRect();
    return { x: r.left + g.x(c.t[idx]), y: r.top + g.y(c.f[idx]), idx, t: c.t[idx], f: c.f[idx] };
  });
  await page.mouse.click(target.x, target.y);
  await page.waitForFunction(() => {
    const p = window.__review.state.pinned;
    return p && p.origId === 'FJ-0103';
  }, null, { timeout: 5000 });
  const chartPick = await page.evaluate(() => ({
    pinned: window.__review.state.pinned,
    selected: window.__review.state.selected,
    aliasItems: document.querySelectorAll('.alias-item').length,
    detail: document.getElementById('pinned-detail').textContent.replace(/\s+/g, ' ').trim()
  }));
  check('点击曲线图上的点：按原号选中 FJ-0103 并钉住，详情含该点时刻名称；更名线变为 3 条',
    chartPick.selected === 'FJ-0103' && chartPick.pinned.index === target.idx &&
    chartPick.aliasItems === 3 && chartPick.detail.includes('终检B组'), { chartPick, target });

  // 更名跳转：先测选中夹具 FJ-0101 自己的别名卡「前/后」按钮（39999 旧名 / 40000 新名）
  await page.click('.fx-row[data-id="FJ-0101"]');
  await page.waitForTimeout(50);
  await page.click('#alias-list .alias-item:nth-child(2) [data-act="before"]');
  const aliasBefore = await page.evaluate(() => ({ t: window.__review.state.t, name: window.__review.store.labelAt('FJ-0101', window.__review.state.t) }));
  check('别名卡「前」：FJ-0101 跳到更名前 1ms 并显示旧名', aliasBefore.t === 39999 && aliasBefore.name === '1号压机夹具', aliasBefore);
  await page.click('#alias-list .alias-item:nth-child(2) [data-act="after"]');
  const aliasAfter = await page.evaluate(() => ({ t: window.__review.state.t, name: window.__review.store.labelAt('FJ-0101', window.__review.state.t) }));
  check('别名卡「后」：FJ-0101 跳到更名当刻并显示新名', aliasAfter.t === 40000 && aliasAfter.name === '共用车A', aliasAfter);

  // 传输栏全局更名按钮：170s 时最近的全局边界是 120s 的 FJ-0103 第二次更名
  await page.evaluate(() => window.__review.seekTo(170000));
  await page.click('#btn-prev-rename');
  const prevRename = await page.evaluate(() => ({ t: window.__review.state.t, name: window.__review.store.labelAt('FJ-0103', window.__review.state.t) }));
  check('全局「更名前」跳到最近边界 120s 前 1ms，FJ-0103 显示上一段名“终检B组”',
    prevRename.t === 119999 && prevRename.name === '终检B组', prevRename);
  await page.click('#btn-next-rename');
  const nextRename = await page.evaluate(() => ({ t: window.__review.state.t, name: window.__review.store.labelAt('FJ-0103', window.__review.state.t) }));
  check('全局「更名后」跳到 120s 当刻，FJ-0103 显示“终检共用台”（仍一条曲线）',
    nextRename.t === 120000 && nextRename.name === '终检共用台' &&
    await page.evaluate(() => window.__review.store.curves.get('FJ-0103').n === 3600), nextRename);

  // ---- 拉伸试验 · 样品追溯卡 ----
  await page.waitForFunction(() => window.__traceBatch, null, { timeout: 20000 });
  const traceBoot = await page.evaluate(() => window.__traceBatch);
  const traceUi = await page.evaluate(() => ({
    rows: document.querySelectorAll('#trace-tbody tr').length,
    options: document.getElementById('trace-specimen').options.length,
    chip: document.getElementById('chip-trace').textContent.replace(/\s+/g, ' ').trim(),
    cardText: document.getElementById('trace-card-view').textContent.replace(/\s+/g, ' ').trim()
  }));
  check('追溯卡：整批 48 张全部在 0.1 N 公差内且可复看，建卡+复看 < 3 s',
    traceBoot.pass && traceBoot.cardCount === 48 && traceBoot.withinCount === 48 &&
    traceBoot.replayCount === 48 && traceBoot.maxAbsDeltaN <= 0.1 && traceBoot.elapsedMs < 3000,
    traceBoot);
  check('追溯卡面板：明细 48 行、试样下拉 48 项、顶栏 48 张、卡面含实物批号与断裂力',
    traceUi.rows === 48 && traceUi.options === 48 && /48/.test(traceUi.chip) &&
    /BATCH-2026-12-A/.test(traceUi.cardText) && /N/.test(traceUi.cardText), traceUi);

  // 曲线点选断裂点：点击窗口内中点后，卡片断裂力必须等于该点力值
  const pickTarget = await page.evaluate(() => {
    const R = window.__trace;
    const s = R.batch.specimens[R.state.specimenIndex];
    const band = R.batch.bands[s.fixtureOrigId];
    const idx = R.store.nearestIndex(s.fixtureOrigId, (s.fromMs + s.toMs) / 2);
    const g = R.chart._geom;
    const r = document.getElementById('trace-chart').getBoundingClientRect();
    return { x: r.left + g.x(band.t[idx]), y: r.top + g.y(band.f[idx]), idx };
  });
  await page.mouse.click(pickTarget.x, pickTarget.y);
  await page.waitForTimeout(150);
  const picked = await page.evaluate(() => {
    const c = window.__traceCard;
    const band = window.__trace.batch.bands[c.fixtureOrigId];
    return { idx: c.fracture.index, f: c.fracture.forceN, atIdx: band.f[c.fracture.index],
      label: c.fracture.labelAtFracture, delta: c.deltaN, within: c.withinTolerance };
  });
  check('力值曲线选取断裂点：卡片断裂力同步为该点力值，偏差按该点与封签值重算并如实标注是否超差',
    picked.idx === pickTarget.idx && Math.abs(picked.f - picked.atIdx) < 1e-9 &&
    picked.label === '拉伸夹具T01' && picked.within === (Math.abs(picked.delta) <= 0.1) &&
    picked.delta < 0, // 窗口中点不是断裂峰，偏差必然为负
    { pickTarget, picked });

  // 窗口外点击被拒绝，卡片不变
  const outsidePt = await page.evaluate(() => {
    const R = window.__trace;
    const s = R.batch.specimens[R.state.specimenIndex];
    const g = R.chart._geom;
    const r = document.getElementById('trace-chart').getBoundingClientRect();
    return { x: r.left + g.x(Math.min(179900, s.toMs + 6000)), y: r.top + 80 };
  });
  await page.mouse.click(outsidePt.x, outsidePt.y);
  await page.waitForTimeout(150);
  const afterOutside = await page.evaluate(() => ({
    idx: window.__traceCard.fracture.index,
    hint: document.getElementById('trace-pick-hint').textContent.trim()
  }));
  check('窗口外点击被拒绝，断裂点与卡片保持不变并提示窗口范围',
    afterOutside.idx === picked.idx && /不在当前试样窗口/.test(afterOutside.hint), afterOutside);

  // 改名后：更名后试样的卡用新名；打开旧卡仍是断裂当时的旧名与原断裂瞬间
  await page.selectOption('#trace-specimen', '30');
  await page.waitForTimeout(200);
  const afterCard = await page.evaluate(() => ({
    id: window.__traceCard.specimenId, label: window.__traceCard.fracture.labelAtFracture, t: window.__traceCard.fracture.tMs
  }));
  await page.evaluate(() => window.__trace.openCard('BATCH-2026-12-A/01'));
  await page.waitForTimeout(200);
  const oldCard = await page.evaluate(() => ({
    id: window.__traceCard.specimenId, label: window.__traceCard.fracture.labelAtFracture,
    t: window.__traceCard.fracture.tMs, idx: window.__traceCard.fracture.index,
    sel: document.getElementById('trace-specimen').value
  }));
  check('夹具改名转给下一批：更名后试样的卡为新名，打开旧卡仍回到原试样断裂瞬间与旧名',
    afterCard.label === '终检共用台' && afterCard.t >= 100000 &&
    oldCard.label === '拉伸夹具T01' && oldCard.t === 27750 && oldCard.idx === 555 && oldCard.id === 'BATCH-2026-12-A/01' && oldCard.sel === '0',
    { afterCard, oldCard });

  // 签发：卡面盖章为已签发；11 份更名声明首尾停/续自检全部一致
  await page.click('#btn-issue');
  await page.waitForTimeout(200);
  const issueStamp = await page.textContent('.tc-stamp');
  await page.click('#btn-trace-bytes');
  await page.waitForFunction(() => window.__traceByteTest, null, { timeout: 10000 });
  const byteTest = await page.evaluate(() => window.__traceByteTest);
  check('签发卡盖章为已签发；13 份更名声明首尾停/续（26 停点）全部与连续解码一致',
    /已签发/.test(issueStamp) && byteTest.pass && byteTest.stops === 26 && byteTest.renames === 13 && byteTest.fails === 0,
    { issueStamp, byteTest });

  // 页内 P95 基准按钮（引擎 48 万笔 + 本页真实 UI 全路径）
  await page.click('#btn-bench');
  await page.waitForFunction(() => window.__reviewBench && window.__reviewBench.pass === true, null, { timeout: 60000 });
  results.pageBench = await page.evaluate(() => window.__reviewBench);
  const benchText = await page.textContent('#bench-result');
  check('页内基准完成：引擎与 UI 全路径 P95 均 < 95ms 且显示 PASS',
    /PASS/.test(benchText) && results.pageBench.engineP95Ms < 95 && results.pageBench.uiP95Ms < 95, results.pageBench);

  // Node 四核结果面板（fetch bench/results.json）
  await page.waitForSelector('#node-bench:not([hidden])', { timeout: 10000 });
  const nodeText = await page.textContent('#node-bench');
  check('页面读取并展示 Node 四核 Worker 基准结果（PASS / 8000 达标）',
    /P95 = [\d.]+ ms/.test(nodeText) && /PASS/.test(nodeText) && /16,460,670|聚合/.test(nodeText), nodeText.slice(0, 200));

  // 浏览器全路径延迟：seekTo（含 DOM 文本更新）+ chart.draw（Canvas 全量重绘）
  results.browserLatency = await page.evaluate(() => {
    const R = window.__review;
    const E = window.ReviewEngine;
    const intervals = E.collectOldIntervals(R.store);
    const rnd = E.mulberry32(20261208);
    const samples = [];
    for (let i = 0; i < 1200; i++) {
      const g = intervals[Math.floor(rnd() * intervals.length)];
      const t = g.from + rnd() * (g.to - g.from);
      const a = performance.now();
      R.seekTo(t);
      R.chart.draw();
      samples.push(performance.now() - a);
    }
    samples.sort((x, y) => x - y);
    const q = (p) => samples[Math.floor((samples.length - 1) * p)];
    return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: samples[samples.length - 1], iters: samples.length };
  });
  check('浏览器内“跳旧名→标签+DOM+Canvas”全路径 P95 < 95ms', results.browserLatency.p95 < 95, results.browserLatency);

  // 截图：回到页顶，分别拍旧名时段（30s）与同名时代（170s）的完整首屏与关键元素
  await page.evaluate(() => { window.scrollTo(0, 0); window.__review.seekTo(30000); });
  await page.waitForTimeout(300);
  await page.screenshot({ path: SHOT_DIR + '/review-top-old.png' });
  await page.locator('#chart').screenshot({ path: SHOT_DIR + '/review-chart-old.png' });
  await page.evaluate(() => window.__review.seekTo(170000));
  await page.waitForTimeout(300);
  await page.screenshot({ path: SHOT_DIR + '/review-top-same.png' });
  await page.locator('#fixture-list').screenshot({ path: SHOT_DIR + '/review-legend-same.png' });
  await page.screenshot({ path: SHOT_DIR + '/review-full.png', fullPage: true });

  await page.close();
}

async function runFileChecks(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await attachListeners(page, 'file');
  await page.goto('file:///workspace/index.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => window.__reviewReady && window.__reviewSelfTest, null, { timeout: 20000 });
  const fileOk = await page.evaluate(() => ({
    sweepPass: window.__reviewSelfTest.passed,
    labelAt100: (() => { window.__review.seekTo(100000); return document.querySelector('.fx-row[data-id="FJ-0105"] .fx-name-text').textContent; })()
  }));
  check('file:// 直开（无需服务器）页面与自检同样可用', fileOk.sweepPass && fileOk.labelAt100 === '备用夹具', fileOk);
  await page.waitForTimeout(300);
  await page.screenshot({ path: SHOT_DIR + '/review-file.png' });
  await page.close();
}

async function main() {
  const libDirs = (process.env.PW_LIB_DIRS || [
    '/tmp/pw-root/usr/lib/aarch64-linux-gnu',
    '/tmp/pw-root/lib/aarch64-linux-gnu',
    '/tmp/pw-deps/root/usr/lib/aarch64-linux-gnu',
    '/tmp/pw-deps/root/lib/aarch64-linux-gnu'
  ].join(':')).split(':').filter((d) => d && fs.existsSync(d));
  const injected = libDirs.join(':');
  process.env.LD_LIBRARY_PATH = [injected, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  const browser = await chromium.launch({
    ...(fs.existsSync(SHELL) ? { executablePath: SHELL } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--force-color-profile=srgb']
  });
  try {
    await runHttpChecks(browser);
    await runFileChecks(browser);
  } finally {
    await browser.close();
  }
  fs.writeFileSync('/tmp/browser-check.json', JSON.stringify(results, null, 2));
  fs.writeFileSync(path.join(__dirname, '..', 'test', 'browser-check-result.json'), JSON.stringify(results, null, 2));
  const failed = results.checks.filter((c) => !c.pass);
  console.log('\n浏览器核验：' + (results.checks.length - failed.length) + '/' + results.checks.length + ' 通过');
  if (results.consoleErrors.length) {
    console.log('控制台/页面错误（' + results.consoleErrors.length + '）：');
    for (const e of results.consoleErrors.slice(0, 20)) console.log('  • ' + e);
  }
  console.log('截图：/tmp/review-top-old.png /tmp/review-chart-old.png /tmp/review-top-same.png /tmp/review-legend-same.png /tmp/review-full.png /tmp/review-file.png');
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(2); });
