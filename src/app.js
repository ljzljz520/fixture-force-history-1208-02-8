/*!
 * 仪表回看页控制器：状态 + 时间轴 + 清单/核对面板 + 自检与基准入口。
 * 全部数据来自 src/engine.js 与 src/demo-data.js（与 Node 核验/基准同一实现）。
 */
(function () {
  'use strict';

  const E = window.ReviewEngine;
  const D = window.ReviewDemo;
  if (!E || !D || !window.ReviewChart) {
    document.body.insertAdjacentHTML('beforeend', '<div style="padding:20px;color:#ff6b81">脚本加载失败，请通过 <code>npm run serve</code> 或静态服务器打开本页。</div>');
    return;
  }

  const $ = (id) => document.getElementById(id);
  const fmtClock = E.formatClock;
  const fmtForce = E.formatForce;
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

  /* ---------------- 数据与状态 ---------------- */
  const scenario = D.buildDemoScenario();
  const store = D.buildDemoStore(scenario);
  const duration = scenario.durationMs;
  const fixtureIds = scenario.fixtures.map((f) => f.origId);
  const fxById = new Map(scenario.fixtures.map((f) => [f.origId, f]));

  const state = {
    t: 0,
    playing: false,
    speed: 4,
    selected: fixtureIds[0],
    visible: new Set(fixtureIds),
    pinned: null,
    snap: null
  };

  const rows = new Map();   // origId -> 清单行元素与子节点
  const ptRows = new Map(); // origId -> 逐点核对行
  const aliasItems = [];    // 更名时间线条目 {el, from, to}
  let sweepDetailBox = null;
  let playRaf = 0;
  let lastFrameTs = null;

  $('chip-points').querySelector('b').textContent = store.totalPoints().toLocaleString('zh-CN');
  $('chip-fixtures').querySelector('b').textContent = String(store.curves.size);
  $('cursor-range').textContent = '数据域 ' + fmtClock(store.tMin, false) + ' – ' + fmtClock(store.tMax, false);
  $('clock').textContent = fmtClock(0, true) + ' / ' + fmtClock(duration, false);
  $('tl-scale').innerHTML = [0, 1, 2, 3, 4, 5, 6].map((i) =>
    '<span>' + fmtClock((duration * i) / 6, false) + '</span>'
  ).join('');

  /* ---------------- 图表 ---------------- */
  const tooltip = $('chart-tooltip');
  const chart = new window.ReviewChart($('chart'), {
    store,
    callbacks: {
      onScrub: (t) => seekTo(t),
      onHover: (hover) => renderTooltip(hover),
      onPick: (hit) => {
        selectFixture(hit.origId, { clearPin: false });
        state.pinned = { origId: hit.origId, index: hit.index };
        seekTo(hit.t);
        renderPinned();
      }
    }
  });
  chart.setView({ visible: state.visible, selected: state.selected, showBands: true, showMarkers: true });

  /* ---------------- 夹具清单 ---------------- */
  function buildFixtureList() {
    const list = $('fixture-list');
    list.innerHTML = '';
    for (const fx of scenario.fixtures) {
      const renames = store.renames.get(fx.origId) || [];
      const row = document.createElement('div');
      row.className = 'fx-row' + (fx.origId === state.selected ? ' selected' : '');
      row.dataset.id = fx.origId;
      row.style.setProperty('--fx-color', fx.color);
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-label', '选择夹具 ' + fx.initialName + '，原号 ' + fx.origId);

      const history = renames.length
        ? renames.map((r) =>
            '<span class="h-item">' +
            '<button type="button" data-jump-at="' + r.at + '" title="跳到 ' + fmtClock(r.at, true) + ' 更名生效当刻">' +
            fmtClock(r.at, false) + ' ' + esc(r.name) + '</button></span>'
          ).join('<span class="h-arrow">›</span>')
        : '<span class="h-item">未更名 · 全程沿用初始名</span>';

      row.innerHTML =
        '<div class="fx-top">' +
          '<input type="checkbox" class="fx-check" checked aria-label="显示/隐藏 ' + esc(fx.origId) + ' 曲线" />' +
          '<span class="fx-dot"></span>' +
          '<div class="fx-name-wrap">' +
            '<div class="fx-name"><span class="fx-name-text">' + esc(fx.initialName) + '</span>' +
            '<span class="rename-tag" hidden></span></div>' +
            '<div class="fx-orig">原号 <b>' + esc(fx.origId) + '</b></div>' +
          '</div>' +
          '<div class="fx-live"><div class="fx-live-f">–</div></div>' +
        '</div>' +
        '<div class="fx-history">' +
          '<span>更名记录：</span>' + history +
        '</div>';

      const check = row.querySelector('.fx-check');
      check.addEventListener('change', () => {
        if (check.checked) state.visible.add(fx.origId);
        else state.visible.delete(fx.origId);
        row.classList.toggle('dimmed', !check.checked);
        chart.setView({ visible: state.visible });
      });
      row.addEventListener('click', (ev) => {
        if (ev.target.closest('input')) return;
        const jumpBtn = ev.target.closest('button[data-jump-at]');
        if (jumpBtn) {
          selectFixture(fx.origId);
          seekTo(Number(jumpBtn.dataset.jumpAt));
          return;
        }
        selectFixture(fx.origId);
        clearPinned();
      });
      row.addEventListener('keydown', (ev) => {
        if (ev.target === row && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
          selectFixture(fx.origId);
          clearPinned();
        }
      });
      list.appendChild(row);
      rows.set(fx.origId, {
        row,
        nameText: row.querySelector('.fx-name-text'),
        tag: row.querySelector('.rename-tag'),
        live: row.querySelector('.fx-live-f'),
        check
      });
    }

    // 同名分组提示：按“当前时刻之后仍会出现的名称”统计共享名
    const nameOwners = new Map();
    for (const fx of scenario.fixtures) {
      const currentName = store.labelAt(fx.origId, duration); // 段末即最终名
      if (!nameOwners.has(currentName)) nameOwners.set(currentName, []);
      nameOwners.get(currentName).push(fx.origId);
    }
    const groups = [...nameOwners.entries()].filter(([, ids]) => ids.length > 1);
    const note = $('same-name-note');
    if (groups.length) {
      note.innerHTML = '同名夹具分组（<b>名称相同但原号不同，曲线与点选相互独立</b>）：' +
        groups.map(([name, ids]) => '「<b>' + esc(name) + '</b>」= ' + ids.map(esc).join(' + ')).join('；');
    } else {
      note.textContent = '当前数据中无同名夹具。';
    }
  }

  /* ---------------- 逐点核对表 ---------------- */
  function buildPointTable() {
    const table = $('point-table');
    table.innerHTML = '';
    for (const fx of scenario.fixtures) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pt-row';
      btn.dataset.id = fx.origId;
      btn.style.setProperty('--fx-color', fx.color);
      btn.innerHTML =
        '<span class="pt-dot"></span>' +
        '<span class="pt-main">' +
          '<span class="pt-name"><span class="pt-name-text"></span></span>' +
          '<span class="pt-orig">原号 ' + esc(fx.origId) + '</span>' +
          '<span class="pt-meta pt-meta-time"></span>' +
        '</span>' +
        '<span class="pt-right">' +
          '<span class="pt-f"></span>' +
          '<span class="pt-delta"></span>' +
        '</span>';
      btn.addEventListener('click', () => {
        const p = state.snap ? state.snap.nearest.find((q) => q && q.origId === fx.origId) : null;
        selectFixture(fx.origId, { clearPin: false });
        if (p) {
          state.pinned = { origId: fx.origId, index: p.index };
          seekTo(p.t);
          renderPinned();
        }
      });
      table.appendChild(btn);
      ptRows.set(fx.origId, {
        el: btn,
        name: btn.querySelector('.pt-name-text'),
        time: btn.querySelector('.pt-meta-time'),
        force: btn.querySelector('.pt-f'),
        delta: btn.querySelector('.pt-delta')
      });
    }
  }

  /* ---------------- 更名时间线（选中夹具） ---------------- */
  function renderAliasList() {
    const id = state.selected;
    const fx = fxById.get(id);
    $('alias-selected').textContent = '原号 ' + id;
    const list = $('alias-list');
    list.innerHTML = '';
    aliasItems.length = 0;

    const c = store.curves.get(id);
    const evs = (store.renames.get(id) || []).slice().sort((a, b) => a.at - b.at);

    const addItem = (opts) => {
      const item = document.createElement('div');
      item.className = 'alias-item';
      item.style.setProperty('--fx-color', fx.color);
      item.innerHTML =
        '<span class="alias-dot"></span>' +
        '<span class="alias-text">' +
          '<span class="a-names">' + opts.title + '</span><br>' +
          '<span class="a-time">' + opts.sub + '</span>' +
        '</span>' +
        '<span class="alias-jump">' +
          (opts.canBefore ? '<button type="button" data-act="before" title="定位到更名前 1ms（旧标签）">前</button>' : '') +
          (opts.canAfter ? '<button type="button" data-act="after" title="定位到更名生效当刻（新标签）">后</button>' : '') +
        '</span>';
      const beforeBtn = item.querySelector('[data-act="before"]');
      const afterBtn = item.querySelector('[data-act="after"]');
      if (beforeBtn) beforeBtn.addEventListener('click', () => seekTo(opts.beforeT));
      if (afterBtn) afterBtn.addEventListener('click', () => seekTo(opts.afterT));
      list.appendChild(item);
      aliasItems.push({ el: item, from: opts.rangeFrom, to: opts.rangeTo });
    };

    // 初始名条目
    addItem({
      title: '初始名称：' + esc(fx.initialName),
      sub: '自数据起点 ' + fmtClock(store.tMin, false) + ' 生效',
      rangeFrom: store.tMin,
      rangeTo: evs.length ? evs[0].at : store.tMax,
      canBefore: false,
      canAfter: false
    });

    evs.forEach((r, i) => {
      const oldName = c.aliasName[i]; // aliasName[0] 为基线，evs[i] 对应 aliasName[i+1]
      const nextAt = i + 1 < evs.length ? evs[i + 1].at : store.tMax;
      addItem({
        title: esc(oldName) + ' <span style="color:var(--muted)">→</span> <b style="color:' + fx.color + '">' + esc(r.name) + '</b>',
        sub: '更名生效于 ' + fmtClock(r.at, true) + '（含当刻）',
        rangeFrom: r.at,
        rangeTo: nextAt,
        canBefore: true,
        canAfter: true,
        beforeT: r.at - 1,
        afterT: r.at
      });
    });
  }

  /* ---------------- 时间轴刻度 ---------------- */
  function buildTimelineTicks() {
    const layer = $('tl-renames');
    layer.innerHTML = '';
    for (const ev of store.allRenames()) {
      const tick = document.createElement('div');
      tick.className = 'tl-tick';
      tick.style.left = (ev.at / duration) * 100 + '%';
      tick.style.background = ev.color || '#4ea1ff';
      tick.dataset.label = fmtClock(ev.at, false);
      tick.title = fmtClock(ev.at, true) + ' · ' + ev.origId + ' 更名为「' + ev.name + '」';
      layer.appendChild(tick);
    }
  }

  /* ---------------- 选择与钉点 ---------------- */
  function selectFixture(id, opts) {
    state.selected = id;
    for (const [oid, r] of rows) r.row.classList.toggle('selected', oid === id);
    for (const [oid, r] of ptRows) r.el.classList.toggle('selected', oid === id);
    chart.setView({ selected: id });
    renderAliasList();
    if (!opts || opts.clearPin !== false) clearPinned();
  }

  function clearPinned() {
    state.pinned = null;
    $('pinned-detail').hidden = true;
    $('pinned-detail').innerHTML = '';
    for (const [, r] of ptRows) r.el.classList.remove('selected');
  }
  $('btn-clear-pin').addEventListener('click', () => clearPinned());

  function renderPinned() {
    const box = $('pinned-detail');
    if (!state.pinned) { box.hidden = true; return; }
    const { origId, index } = state.pinned;
    const c = store.curves.get(origId);
    if (!c || index < 0 || index >= c.n) { box.hidden = true; return; }
    const t = c.t[index];
    const f = c.f[index];
    const nameAtPoint = store.labelAt(origId, t);
    const seg = store.aliasSegments(origId).find((s) => t >= s.from && t < s.to) ||
      store.aliasSegments(origId)[store.aliasSegments(origId).length - 1];
    const fx = fxById.get(origId);
    box.hidden = false;
    box.innerHTML =
      '<h4><span>钉住核对点 · ' + esc(origId) + '</span>' +
      '<button class="pd-close" id="pd-close" aria-label="关闭钉点">✕</button></h4>' +
      '<div class="pd-grid">' +
        '<span class="pd-k">该点时刻夹具名称</span><span class="pd-v" style="color:' + fx.color + '">' + esc(nameAtPoint) + '</span>' +
        '<span class="pd-k">夹具原始编号</span><span class="pd-v">' + esc(origId) + '</span>' +
        '<span class="pd-k">点时间</span><span class="pd-v">' + fmtClock(t, true) + '</span>' +
        '<span class="pd-k">力值</span><span class="pd-v">' + fmtForce(f) + '</span>' +
        '<span class="pd-k">点序号</span><span class="pd-v">' + (index + 1) + ' / ' + c.n + '</span>' +
        '<span class="pd-k">更名状态</span><span class="pd-v">' +
          (seg && seg.renameAt != null ? '更名后（' + fmtClock(seg.renameAt, true) + ' 起）' : '初始名时段') +
        '</span>' +
      '</div>';
    $('pd-close').addEventListener('click', clearPinned);
    for (const [oid, r] of ptRows) r.el.classList.toggle('selected', oid === origId);
  }

  /* ---------------- 光标同步（核心渲染路径） ---------------- */
  function seekTo(t) {
    state.t = Math.min(duration, Math.max(0, t));
    const snap = store.seek(state.t);
    state.snap = snap;
    const ptById = new Map(snap.nearest.filter(Boolean).map((p) => [p.origId, p]));

    $('clock').textContent = fmtClock(state.t, true) + ' / ' + fmtClock(duration, false);
    $('cursor-time').textContent = 'T = ' + fmtClock(state.t, true);
    const pct = (state.t / duration) * 100;
    $('tl-cursor').style.left = pct + '%';
    $('tl-fill').style.width = pct + '%';
    $('timeline').setAttribute('aria-valuenow', String(Math.round(state.t)));
    chart.setCursor(state.t);

    for (const l of snap.labels) {
      const r = rows.get(l.origId);
      const p = ptById.get(l.origId);
      if (r) {
        r.nameText.textContent = l.name;
        const fx = fxById.get(l.origId);
        if (l.name !== fx.initialName) {
          r.tag.hidden = false;
          r.tag.textContent = '更名后';
          r.tag.classList.remove('old');
        } else {
          r.tag.hidden = false;
          r.tag.textContent = '初始名';
          r.tag.classList.add('old');
        }
        r.live.textContent = p ? fmtForce(p.f) : '—';
        r.live.title = p ? '最近点 ' + fmtClock(p.t, true) + '（Δ ' + (p.t - state.t).toFixed(0) + ' ms）' : '';
      }
      const pr = ptRows.get(l.origId);
      if (pr && p) {
        pr.name.textContent = l.name;
        pr.force.textContent = fmtForce(p.f);
        pr.time.textContent = '点 ' + fmtClock(p.t, true);
        const d = p.t - state.t;
        pr.delta.textContent = 'Δ ' + (d >= 0 ? '+' : '') + d.toFixed(0) + 'ms';
      }
    }

    for (const item of aliasItems) {
      item.el.classList.toggle('current', state.t >= item.from && state.t < item.to);
    }
  }

  /* ---------------- 悬停提示 ---------------- */
  function renderTooltip(hover) {
    if (!hover || !hover.hits.length) {
      tooltip.classList.add('hidden');
      return;
    }
    const rowsHtml = hover.hits.map((h) =>
      '<div class="tt-row">' +
        '<span class="tt-dot" style="background:' + h.color + '"></span>' +
        '<span class="tt-name">' + esc(h.name) + ' <span class="tt-orig">' + esc(h.origId) + '</span></span>' +
        '<span class="tt-f">' + fmtForce(h.f) + '</span>' +
      '</div>'
    ).join('');
    tooltip.innerHTML =
      '<div class="tt-title"><span>光标 ' + fmtClock(hover.t, true) + '</span><span>' + hover.hits.length + ' 个近点</span></div>' +
      rowsHtml +
      '<div class="tt-foot">点击任一近点：按原号选中该夹具并钉住此点</div>';
    tooltip.classList.remove('hidden');
    const wrapRect = $('chart-wrap').getBoundingClientRect();
    const tw = tooltip.offsetWidth;
    const th = tooltip.offsetHeight;
    let left = hover.mx + 16;
    let top = hover.my - th - 10;
    if (left + tw > wrapRect.width - 8) left = hover.mx - tw - 16;
    left = Math.max(8, Math.min(left, wrapRect.width - tw - 8));
    top = Math.max(8, Math.min(top, wrapRect.height - th - 8));
    tooltip.style.left = left + 'px';
    tooltip.style.top = top + 'px';
  }

  /* ---------------- 时间轴交互 ---------------- */
  const timeline = $('timeline');
  let tlDragging = false;
  function timelineTimeFromEvent(e) {
    const rect = timeline.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    return ratio * duration;
  }
  timeline.addEventListener('pointerdown', (e) => {
    tlDragging = true;
    timeline.setPointerCapture && timeline.setPointerCapture(e.pointerId);
    timeline.focus({ preventScroll: true });
    seekTo(timelineTimeFromEvent(e));
  });
  timeline.addEventListener('pointermove', (e) => {
    if (tlDragging) seekTo(timelineTimeFromEvent(e));
  });
  window.addEventListener('pointerup', () => { tlDragging = false; });
  timeline.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 5000 : 500;
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft': seekTo(state.t - step); break;
      case 'ArrowRight': seekTo(state.t + step); break;
      case 'Home': seekTo(0); break;
      case 'End': seekTo(duration); break;
      case ' ': togglePlay(); break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  });

  /* ---------------- 播放 / 逐点 / 更名跳转 ---------------- */
  const btnPlay = $('btn-play');
  function setPlaying(p) {
    state.playing = p;
    btnPlay.textContent = p ? '⏸ 暂停' : '▶ 播放';
    btnPlay.setAttribute('aria-pressed', String(p));
    if (p) {
      lastFrameTs = null;
      cancelAnimationFrame(playRaf);
      playRaf = requestAnimationFrame(frame);
    } else {
      cancelAnimationFrame(playRaf);
    }
  }
  function togglePlay() {
    if (!state.playing && state.t >= duration - 1) seekTo(0);
    setPlaying(!state.playing);
  }
  function frame(ts) {
    if (!state.playing) return;
    if (lastFrameTs == null) lastFrameTs = ts;
    const dtReal = Math.min(0.1, (ts - lastFrameTs) / 1000);
    lastFrameTs = ts;
    seekTo(state.t + dtReal * state.speed * 1000);
    if (state.t >= duration) { setPlaying(false); return; }
    playRaf = requestAnimationFrame(frame);
  }
  btnPlay.addEventListener('click', togglePlay);
  $('speed').addEventListener('change', (e) => { state.speed = Number(e.target.value); });

  function stepPoint(dir) {
    const id = state.selected;
    const c = store.curves.get(id);
    if (!c) return;
    let idx;
    if (state.pinned && state.pinned.origId === id) idx = state.pinned.index + dir;
    else idx = store.nearestIndex(id, state.t) + dir;
    idx = Math.max(0, Math.min(c.n - 1, idx));
    state.pinned = { origId: id, index: idx };
    seekTo(c.t[idx]);
    renderPinned();
  }
  $('btn-prev-point').addEventListener('click', () => stepPoint(-1));
  $('btn-next-point').addEventListener('click', () => stepPoint(1));

  const renamesAll = store.allRenames();
  function gotoRename(dir) {
    if (dir > 0) {
      const next = renamesAll.find((r) => r.at > state.t + 0.5);
      if (next) seekTo(next.at);
    } else {
      const prev = renamesAll.slice().reverse().find((r) => r.at < state.t - 0.5);
      if (prev) seekTo(prev.at - 1);
    }
  }
  $('btn-next-rename').addEventListener('click', () => gotoRename(1));
  $('btn-prev-rename').addEventListener('click', () => gotoRename(-1));

  $('toggle-bands').addEventListener('change', (e) => chart.setView({ showBands: e.target.checked }));
  $('toggle-markers').addEventListener('change', (e) => chart.setView({ showMarkers: e.target.checked }));

  /* ---------------- 切位扫描自检 ---------------- */
  const badge = $('selftest-badge');
  let sweepMeta = null;
  function renderSweepResult(res, meta) {
    sweepMeta = meta;
    const summary = $('sweep-summary');
    const tb = $('sweep-tbody');
    $('sweep-detail-count').textContent = String(res.positions);
    badge.classList.remove('chip-ok', 'bad');
    if (res.allPassed) {
      badge.classList.add('chip-ok');
      badge.querySelector('b').textContent = res.cuts.filter((c) => c.pass).length + '/' + res.positions + ' 通过';
      summary.className = 'sweep-summary pass';
      summary.innerHTML = '✔ 全部 <b>' + res.positions + '</b> 个切位一致：点数相等、别名生效列表相等、力值点行相等，且与独立直解参考一致。';
    } else {
      badge.classList.add('bad');
      badge.querySelector('b').textContent = '存在不一致';
      summary.className = 'sweep-summary fail';
      summary.innerHTML = '✘ 存在切位不一致，请展开明细查看红色行。';
    }
    const frag = document.createDocumentFragment();
    for (const c of res.cuts) {
      const tr = document.createElement('tr');
      if (!c.pass) tr.className = 'row-fail';
      tr.dataset.k = String(c.k);
      tr.innerHTML =
        '<td>k=' + c.k + '</td>' +
        '<td>' + fmtClock(c.cutTime, true) + '</td>' +
        '<td>' + c.oldCount + '</td>' +
        '<td>' + c.newCount + '</td>' +
        '<td><span class="' + (c.countsEqual ? 'ic-ok' : 'ic-bad') + '">' + (c.countsEqual ? '✓' : '✘') + '</span></td>' +
        '<td><span class="' + (c.aliasEqual && c.referenceEqual ? 'ic-ok' : 'ic-bad') + '">' +
          (c.aliasEqual && c.referenceEqual ? '✓' : '✘') + '</span></td>' +
        '<td><span class="' + (c.referenceEqual ? 'ic-ok' : 'ic-bad') + '">' + (c.referenceEqual ? '✓' : '✘') + '</span></td>' +
        '<td>' + (c.pass ? '<span class="ic-ok">通过</span>' : '<span class="ic-bad">失败</span>') + '</td>';
      tr.addEventListener('click', () => showSweepDetail(c));
      frag.appendChild(tr);
    }
    tb.innerHTML = '';
    tb.appendChild(frag);
    if (!sweepDetailBox) {
      sweepDetailBox = document.createElement('div');
      sweepDetailBox.className = 'sweep-detail-box';
      $('sweep-details').appendChild(sweepDetailBox);
    }
    sweepDetailBox.textContent = '点击上表任意切位可查看该位置的新旧名点数拆分与比对结论。';
    window.__reviewSelfTest = {
      passed: res.allPassed,
      positions: res.positions,
      failedCuts: res.cuts.filter((c) => !c.pass).map((c) => c.k),
      at: new Date().toISOString()
    };
    return res;
  }

  function showSweepDetail(c) {
    if (!sweepDetailBox || !sweepMeta) return;
    sweepDetailBox.innerHTML =
      '<b>切位 k=' + c.k + '</b>（切点 ' + fmtClock(c.cutTime, true) + '）：' +
      '被切字段为 ' + esc(sweepMeta.origId) + ' 更名为「' + esc(sweepMeta.newName) + '」；' +
      c.oldCount + ' 点在切位前仍显示「' + esc(sweepMeta.oldName) + '」，' +
      c.newCount + ' 点自切位起显示「' + esc(sweepMeta.newName) + '」。' +
      '点数一致：' + (c.countsEqual ? '是' : '否') +
      '；别名生效列表一致：' + (c.aliasEqual ? '是' : '否') +
      '；独立参考一致：' + (c.referenceEqual ? '是' : '否') +
      '；力值点行一致：' + (c.pointsEqual ? '是' : '否') + '。';
  }

  function runSweep() {
    const summary = $('sweep-summary');
    summary.className = 'sweep-summary';
    summary.innerHTML = '<span class="sweep-spinner"></span>正在对 96 槽示例力值带逐切位比对（97 个位置 × 双路径建库）…';
    badge.querySelector('b').textContent = '运行中…';
    // 让 spinner 先绘制，再执行同步扫描
    return new Promise((resolve) => {
      setTimeout(() => {
        const band = D.buildVerifyBandScenario({ slots: 96, dtMs: 100, fixtureCount: 5 });
        const res = E.equivalenceSweep({
          slots: band.slots,
          dtMs: band.dtMs,
          fixtures: band.fixtures,
          bands: band.bands,
          rename: band.renameField
        });
        renderSweepResult(res, {
          origId: band.renameField.origId,
          newName: band.renameField.name,
          oldName: band.fixtures[0].initialName
        });
        resolve(res);
      }, 30);
    });
  }
  $('btn-sweep').addEventListener('click', () => runSweep());

  /* ---------------- 页内 P95 基准 ---------------- */
  const perfBadge = $('perf-badge');

  function percentileSorted(sorted, q) {
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  /** 真实页面全路径：seekTo（DOM 标签/核对表更新）+ Canvas 同步重绘 */
  function runUiPathBench(iters) {
    const intervals = E.collectOldIntervals(store);
    const rnd = E.mulberry32(20261208);
    const samples = new Float64Array(iters);
    let oldHits = 0;
    for (let i = 0; i < iters; i++) {
      const g = intervals[Math.floor(rnd() * intervals.length)];
      const t = g.from + rnd() * (g.to - g.from);
      oldHits++;
      const a = performance.now();
      seekTo(t);
      chart.draw();
      samples[i] = performance.now() - a;
    }
    const sorted = Array.from(samples).sort((x, y) => x - y);
    return {
      iters,
      oldHits,
      p50: percentileSorted(sorted, 0.5),
      p95: percentileSorted(sorted, 0.95),
      p99: percentileSorted(sorted, 0.99),
      max: sorted[sorted.length - 1],
      pass: percentileSorted(sorted, 0.95) < 95
    };
  }

  function metricChip(label, value, unit) {
    return '<span class="bench-metric">' + label + ' <b>' + value + '</b> ' + (unit || 'ms') + '</span>';
  }

  function renderBenchResult(r, meta, ui) {
    const box = $('bench-result');
    const pass = r.pass && ui.pass;
    box.className = 'bench-result ' + (pass ? 'pass' : 'fail');
    box.innerHTML =
      '规模库 ' + meta.points.toLocaleString() + ' 笔（' + meta.fixtures + ' 夹具，生成建库 ' + meta.buildMs.toFixed(0) + ' ms）；' +
      '引擎热路径 ' + r.probes + ' 次旧名跳转（批均）：' +
      '<div class="bench-metrics">' +
        metricChip('引擎 P50', r.p50.toFixed(3)) +
        metricChip('引擎 P95', r.p95.toFixed(3)) +
        metricChip('引擎 P99', r.p99.toFixed(3)) +
        metricChip('引擎 max', r.max.toFixed(2)) +
      '</div>' +
      '本页真实全路径（标签 DOM 更新 + Canvas 重绘，' + ui.iters + ' 次跳回旧名时段）：' +
      '<div class="bench-metrics">' +
        metricChip('UI P50', ui.p50.toFixed(3)) +
        metricChip('UI P95', ui.p95.toFixed(3)) +
        metricChip('UI P99', ui.p99.toFixed(3)) +
        metricChip('UI max', ui.max.toFixed(2)) +
        metricChip('验收线', '&lt; 95', '') +
      '</div>' +
      '<div style="margin-top:6px">判定：' + (pass ? '✔ PASS' : '✘ FAIL') +
      '（引擎旧名命中 ' + r.sampledOld + '/' + r.probes + '；UI 旧名命中 ' + ui.oldHits + '/' + ui.iters + '）</div>';
    perfBadge.classList.remove('chip-perf', 'bad', 'chip-ok');
    perfBadge.classList.add(pass ? 'chip-ok' : 'bad');
    perfBadge.querySelector('b').textContent = 'UI P95 ' + ui.p95.toFixed(2) + 'ms';
    window.__reviewBench = {
      pass,
      engineP95Ms: r.p95,
      uiP95Ms: ui.p95,
      uiP99Ms: ui.p99,
      iters: r.probes,
      uiIters: ui.iters,
      points: meta.points,
      at: new Date().toISOString()
    };
  }

  $('btn-bench').addEventListener('click', async () => {
    const btn = $('btn-bench');
    btn.disabled = true;
    const box = $('bench-result');
    box.className = 'bench-result';
    box.textContent = '正在生成 480,000 笔负载并测量引擎热路径与本页全路径…';
    try {
      await new Promise((r) => setTimeout(r, 40));
      const loaded = D.buildLoadStore({});
      const r = E.runSeekBench(loaded.store, { iters: 1000, warmup: 100, batchSize: 20, seed: 42, oldRatio: 0.85 });
      const ui = runUiPathBench(600);
      renderBenchResult(r, { points: loaded.points, fixtures: loaded.store.curves.size, buildMs: loaded.buildMs }, ui);
    } catch (err) {
      box.className = 'bench-result fail';
      box.textContent = '基准运行失败：' + (err && err.message ? err.message : err);
    } finally {
      btn.disabled = false;
    }
  });

  /* 读取 Node 四核 Worker 基准产物（npm run bench 生成）；file:// 下无法 fetch 本地 JSON，跳过 */
  if (location.protocol === 'http:' || location.protocol === 'https:') {
  fetch('bench/results.json', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('no results'))))
    .then((j) => {
      const node = $('node-bench');
      node.hidden = false;
      node.textContent =
        'Node 四核 Worker 基准（bench/results.json）\n' +
        '摄入：' + j.ingest.totalRecords.toLocaleString() + ' 笔 / 4 lane，聚合 ' +
        j.ingest.aggregateRatePerSec.toLocaleString() + ' 笔/s（目标 8,000）→ ' +
        (j.ingest.keepsUpTarget ? '达标' : '未达标') + '\n' +
        '回看 P95 = ' + j.seek.p95Ms + ' ms（P50 ' + j.seek.p50Ms + ' / P99 ' + j.seek.p99Ms +
        ' / max ' + j.seek.maxMs + '），验收 < 95 ms → ' + (j.seek.pass ? 'PASS' : 'FAIL');
      if (!window.__reviewBench) {
        perfBadge.classList.remove('chip-perf');
        perfBadge.classList.add(j.seek.pass ? 'chip-ok' : 'bad');
        perfBadge.querySelector('b').textContent = 'P95 ' + j.seek.p95Ms + 'ms';
      }
    })
    .catch(() => { /* 未运行 npm run bench 时静默 */ });
  }

  /* ==================================================================
   * 拉伸试验 · 样品追溯卡
   * 状态：当前试样、当前断裂点、已签发记录、整批结果。
   * 卡片一律由 makeTraceCard(store, specimen, {fractureIndex}) 现算，
   * 曲线取自同一不可变原号的力值带。
   * ================================================================== */

  const traceBatch = D.buildTraceBatch();
  const traceStore = new E.ReviewStore();
  for (const fx of traceBatch.fixtures) traceStore.addFixture(fx.origId, fx);
  for (const r of traceBatch.records) traceStore.addRecord(r);
  for (const rn of traceBatch.renames) traceStore.addRename(rn);
  traceStore.finalize();

  $('chip-trace').querySelector('b').textContent = String(traceBatch.specimens.length);

  const traceState = {
    specimenIndex: 0,
    fractureIndex: null,
    issued: new Map(), // cardId -> issue record
    batch: null
  };

  const traceChart = new window.TraceChart($('trace-chart'), {
    store: traceStore,
    band: traceBatch.bands[traceBatch.specimens[0].fixtureOrigId],
    specimen: traceBatch.specimens[0],
    fractureIndex: 0,
    callbacks: {
      onPick: (idx) => {
        const spec = traceBatch.specimens[traceState.specimenIndex];
        if (idx < 0) return;
        traceState.fractureIndex = idx;
        renderTraceCard();
      },
      onOutOfWindow: (t) => {
        const hint = $('trace-pick-hint');
        hint.textContent = '✘ ' + fmtClock(t, true) + ' 不在当前试样窗口 ' +
          fmtClock(traceBatch.specimens[traceState.specimenIndex].fromMs, false) + '–' +
          fmtClock(traceBatch.specimens[traceState.specimenIndex].toMs, false) + ' 内，请在高亮区选取。';
        hint.classList.add('bad');
        setTimeout(() => { hint.classList.remove('bad'); renderTracePickHint(); }, 2200);
      }
    }
  });

  function renderTracePickHint() {
    const hint = $('trace-pick-hint');
    hint.classList.remove('bad');
    hint.textContent = '在曲线上点选断裂点（须落在高亮的当前试样窗口内）；窗口外点击将被拒绝。';
  }

  function currentSpecimen() {
    return traceBatch.specimens[traceState.specimenIndex];
  }

  function buildTraceSpecimenSelect() {
    const sel = $('trace-specimen');
    sel.innerHTML = '';
    for (let i = 0; i < traceBatch.specimens.length; i++) {
      const s = traceBatch.specimens[i];
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = s.specimenId + ' · ' + s.fixtureOrigId +
        ' · ' + fmtClock(s.fromMs, false) + '–' + fmtClock(s.toMs, false);
      sel.appendChild(opt);
    }
    sel.value = String(traceState.specimenIndex);
    sel.addEventListener('change', () => {
      traceState.specimenIndex = Number(sel.value);
      selectTraceSpecimen({ keepFracture: false });
    });
  }

  /** 切换试样：默认把断裂点重置到该窗口峰值，曲线换到对应原号 */
  function selectTraceSpecimen(opts) {
    const spec = currentSpecimen();
    const band = traceBatch.bands[spec.fixtureOrigId];
    const peak = E.detectFracture({ t: band.t, f: band.f, n: band.n }, spec.fromMs, spec.toMs);
    if (!opts || opts.keepFracture !== true || traceState.fractureIndex == null) {
      traceState.fractureIndex = peak ? peak.index : 0;
    }
    $('trace-specimen').value = String(traceState.specimenIndex);
    traceChart.setContext(traceStore, band, spec, traceState.fractureIndex);
    renderTracePickHint();
    renderTraceCard();
  }

  function traceCardForCurrent() {
    const spec = currentSpecimen();
    return E.makeTraceCard(traceStore, spec, { fractureIndex: traceState.fractureIndex, toleranceN: 0.1 });
  }

  function renderTraceCard() {
    const box = $('trace-card-view');
    let card;
    try {
      card = traceCardForCurrent();
    } catch (err) {
      box.className = 'trace-card-view bad';
      box.textContent = '无法建卡：' + (err && err.message ? err.message : err);
      return;
    }
    const nameAt = card.fracture.labelAtFracture;
    const segs = traceStore.aliasSegments(card.fixtureOrigId);
    const laterRename = (traceStore.renames.get(card.fixtureOrigId) || [])
      .filter((r) => r.at > card.fracture.tMs)
      .sort((a, b) => a.at - b.at);
    const issue = traceState.issued.get(card.cardId);
    const deltaText = (card.deltaN >= 0 ? '+' : '') + card.deltaN.toFixed(2) + ' N';
    box.className = 'trace-card-view ' + (card.withinTolerance ? 'pass' : 'fail');
    box.innerHTML =
      '<div class="tc-head">' +
        '<div><span class="tc-title">样品追溯卡</span> <span class="tc-id">' + esc(card.cardId) + '</span></div>' +
        (issue
          ? '<span class="tc-stamp issued">已签发 · ' + esc(issue.issuer) + '</span>'
          : '<span class="tc-stamp draft">待签发</span>') +
      '</div>' +
      '<div class="tc-grid">' +
        '<span class="tc-k">试样编号</span><span class="tc-v">' + esc(card.specimenId) + '</span>' +
        '<span class="tc-k">实物批号</span><span class="tc-v tc-strong">' + esc(card.batchNo) + '</span>' +
        '<span class="tc-k">夹具原号</span><span class="tc-v tc-mono">' + esc(card.fixtureOrigId) + '</span>' +
        '<span class="tc-k">断裂时夹具名称</span><span class="tc-v" style="color:' +
          esc((traceStore.fixtures.get(card.fixtureOrigId) || {}).color || '#5b9dff') + '">' + esc(nameAt) + '</span>' +
        '<span class="tc-k">断裂瞬间</span><span class="tc-v tc-mono">' + fmtClock(card.fracture.tMs, true) +
          ' · 点 #' + (card.fracture.index + 1) + '</span>' +
        '<span class="tc-k">断裂力</span><span class="tc-v tc-strong tc-mono">' + E.traceForceText(card.fracture.forceN) + '</span>' +
        '<span class="tc-k">封签值</span><span class="tc-v tc-mono">' + E.traceForceText(card.sealedForceN) + '</span>' +
        '<span class="tc-k">偏差 / 公差</span><span class="tc-v ' + (card.withinTolerance ? 'tc-ok' : 'tc-bad') + '">' +
          deltaText + ' / ±' + card.toleranceN.toFixed(1) + ' N</span>' +
        '<span class="tc-k">内容指纹</span><span class="tc-v tc-mono tc-dim">' + esc(card.digest) + '</span>' +
        '<span class="tc-k">后续更名</span><span class="tc-v tc-dim">' +
          (laterRename.length
            ? laterRename.map((r) => fmtClock(r.at, false) + '→「' + esc(r.name) + '」').join('；') + '（不影响本卡）'
            : '无') +
          '</span>' +
      '</div>' +
      '<div class="tc-foot">旧卡永远打开该试样在原号 ' + esc(card.fixtureOrigId) + ' 上的断裂瞬间；' +
        '该时刻名称为「' + esc(nameAt) + '」，共 ' + segs.length + ' 个名称时段。</div>';
    window.__traceCard = card;
    $('btn-issue').disabled = false;
  }

  $('btn-issue').addEventListener('click', () => {
    const card = traceCardForCurrent();
    const rec = E.issueTraceCard(traceStore, card, { issuer: '检验员·E2' });
    traceState.issued.set(card.cardId, rec);
    renderTraceCard();
    const btn = $('btn-issue');
    btn.textContent = rec.pass ? '✔ 已签发（可复看）' : '✘ 签发未通过';
    setTimeout(() => { btn.textContent = '签发此卡'; }, 1800);
  });

  $('btn-trace-peak').addEventListener('click', () => {
    const spec = currentSpecimen();
    const band = traceBatch.bands[spec.fixtureOrigId];
    const peak = E.detectFracture({ t: band.t, f: band.f, n: band.n }, spec.fromMs, spec.toMs);
    if (peak) {
      traceState.fractureIndex = peak.index;
      traceChart.setContext(traceStore, band, spec, peak.index);
      renderTraceCard();
    }
  });

  $('btn-trace-rename').addEventListener('click', () => {
    const spec = currentSpecimen();
    const evs = (traceStore.renames.get(spec.fixtureOrigId) || []).slice().sort((a, b) => a.at - b.at);
    if (!evs.length) {
      $('trace-pick-hint').textContent = '该原号没有更名声明。';
      return;
    }
    // 跳到当前断裂点之后最近的一次更名，并把断裂点落在该处之前（旧名时段）
    const t = traceState.fractureIndex != null ? traceBatch.bands[spec.fixtureOrigId].t[traceState.fractureIndex] : 0;
    const next = evs.find((r) => r.at > t) || evs[evs.length - 1];
    const idx = traceStore.nearestIndex(spec.fixtureOrigId, next.at - 1);
    traceState.fractureIndex = idx;
    traceChart.setContext(traceStore, traceBatch.bands[spec.fixtureOrigId], spec, idx);
    renderTraceCard();
  });

  $('btn-trace-batch').addEventListener('click', () => runTraceBatch(true));

  function renderTraceBatch(res) {
    traceState.batch = res;
    const summary = $('trace-batch-summary');
    const badge = $('trace-batch-badge');
    badge.classList.remove('bad');
    $('trace-card-count').textContent = String(res.cardCount);
    if (res.pass) {
      summary.className = 'sweep-summary pass';
      summary.innerHTML = '✔ ' + res.cardCount + ' 张卡全部可复看：断裂力与封签值最大偏差 <b>' +
        res.maxAbsDeltaN.toFixed(3) + ' N</b>（公差 ' + res.toleranceN + ' N），' +
        '复看一致 ' + res.replayCount + '/' + res.cardCount + '，整批耗时 <b>' +
        res.elapsedMs.toFixed(1) + ' ms</b>（上限 ' + res.maxMs + ' ms）。';
    } else {
      summary.className = 'sweep-summary fail';
      summary.innerHTML = '✘ 整批未通过：公差内 ' + res.withinCount + '/' + res.cardCount +
        '，可复看 ' + res.replayCount + '/' + res.cardCount + '，耗时 ' + res.elapsedMs.toFixed(1) + ' ms。';
    }
    badge.querySelector('b').textContent = res.withinCount + '/' + res.cardCount + ' 卡达标';

    const tb = $('trace-tbody');
    tb.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const item of res.cards) {
      const card = item.card;
      const open = item.opened;
      const tr = document.createElement('tr');
      if (!card.withinTolerance || !open.replayable || !open.digestStable) tr.className = 'row-fail';
      tr.dataset.card = card.cardId;
      tr.innerHTML =
        '<td>' + esc(card.specimenId) + '</td>' +
        '<td>' + esc(card.fixtureOrigId) + '</td>' +
        '<td>' + fmtClock(open.ok ? open.fracture.tMs : card.fracture.tMs, true) + '</td>' +
        '<td>' + E.traceForceText(open.ok ? open.fracture.forceN : card.fracture.forceN) + '</td>' +
        '<td>' + E.traceForceText(card.sealedForceN) + '</td>' +
        '<td><span class="' + (card.withinTolerance ? 'ic-ok' : 'ic-bad') + '">' +
          (card.deltaN >= 0 ? '+' : '') + card.deltaN.toFixed(3) + ' N</span></td>' +
        '<td><span class="' + (open.replayable && open.digestStable ? 'ic-ok' : 'ic-bad') + '">' +
          (open.replayable && open.digestStable ? '✓ 可复看' : '✘ ' + (open.reason || '不一致')) + '</span></td>' +
        '<td><button type="button" class="btn ghost trace-open" data-specimen="' +
          esc(card.specimenId) + '">打开</button></td>';
      tr.querySelector('.trace-open').addEventListener('click', () => openTraceCardBySpecimen(card.specimenId));
      frag.appendChild(tr);
    }
    tb.appendChild(frag);

    // 页面可被外部核验的自检对象
    window.__traceBatch = {
      pass: res.pass,
      cardCount: res.cardCount,
      withinCount: res.withinCount,
      replayCount: res.replayCount,
      maxAbsDeltaN: res.maxAbsDeltaN,
      toleranceN: res.toleranceN,
      elapsedMs: res.elapsedMs,
      maxMs: res.maxMs,
      at: new Date().toISOString()
    };

  }

  function runTraceBatch(reset) {
    const summary = $('trace-batch-summary');
    summary.className = 'sweep-summary';
    summary.textContent = '正在生成 48 张可复看卡片（建卡 + 逐张复看）…';
    return new Promise((resolve) => {
      setTimeout(() => {
        const res = E.buildTraceCards(traceStore, traceBatch.specimens, { toleranceN: 0.1, maxMs: 3000 });
        renderTraceBatch(res);
        if (reset) selectTraceSpecimen({ keepFracture: false });
        resolve(res);
      }, 20);
    });
  }

  /** 从整批明细/外部“打开”某张卡：按试样编号重新建卡并跳到其断裂瞬间 */
  function openTraceCardBySpecimen(specimenId) {
    const i = traceBatch.specimens.findIndex((s) => s.specimenId === specimenId);
    if (i < 0) return;
    const item = traceState.batch && traceState.batch.cards[i];
    const spec = traceBatch.specimens[i];
    if (item) {
      const opened = E.openTraceCard(traceStore, item.card);
      if (!opened.ok) {
        $('trace-pick-hint').textContent = '✘ 无法打开 ' + specimenId + '：' + opened.reason;
        return;
      }
      traceState.specimenIndex = i;
      traceState.fractureIndex = opened.fracture.index;
    } else {
      traceState.specimenIndex = i;
      traceState.fractureIndex = null;
    }
    $('trace-specimen').value = String(traceState.specimenIndex);
    traceChart.setContext(traceStore, traceBatch.bands[spec.fixtureOrigId], spec, traceState.fractureIndex);
    renderTraceCard();
    $('trace-card-view').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /* ---------------- 13 份更名声明 · 字节首尾停/续自检 ---------------- */
  function decodeFullStream(stream) {
    const got = [];
    const dec = E.createTraceEventDecoder({ rename: (e) => got.push(e) });
    dec.feed(stream.bytes);
    dec.end();
    return { got, stats: dec.stats() };
  }

  function traceEventKey(evs) {
    return JSON.stringify(evs);
  }

  function runByteHoldTest() {
    const box = $('trace-byte-result');
    box.hidden = false;
    box.className = 'trace-byte-result';
    box.textContent = '正在对 13 份更名声明逐份做首字节前 / 末字节后停住再继续…';
    return new Promise((resolve) => {
      setTimeout(() => {
        const stream = D.buildTraceByteStream({ batch: traceBatch });
        const ref = decodeFullStream(stream);
        const want = traceEventKey(ref.got);
        const points = [];
        let fails = 0;
        let stopped = 0;
        // 按声明（R| 行）逐份取首字节前、末字节后两个停点
        for (const chunk of stream.chunks) {
          if (!chunk.text.startsWith('R|')) continue;
          const m = chunk.text.split('|');
          const label = m[1] + '@' + m[2] + '·' + (m.slice(3).join('|').trim());
          const cuts = [
            { cut: chunk.offset, where: '首字节前' },
            { cut: chunk.offset + chunk.bytes.length, where: '末字节后' }
          ];
          for (const c of cuts) {
            stopped++;
            const got = [];
            const dec = E.createTraceEventDecoder({ rename: (e) => got.push(e) });
            dec.feed(stream.bytes.subarray(0, c.cut));
            const pending = dec.pendingBytes();
            dec.feed(stream.bytes.subarray(c.cut));
            dec.end();
            const ok = traceEventKey(got) === want;
            if (!ok) fails++;
            points.push({ label, cut: c.cut, where: c.where, pending, ok, events: got.length });
          }
        }
        const pass = fails === 0 && ref.got.length === traceBatch.renames.length && stopped === 26;
        box.className = 'trace-byte-result ' + (pass ? 'pass' : 'fail');
        box.innerHTML =
          '<b>' + (pass ? '✔' : '✘') + ' 13 份更名声明 · 首尾停/续</b>：在每份声明的首字节前停住、' +
          '末字节后停住，分别恢复后解码，均与一次性连续解码逐字节一致（停点 ' + stopped +
          ' / 声明 ' + ref.got.length + ' / 比对不一致 ' + fails + '）。' +
          '<div class="trace-byte-mono">连续解码统计：' + ref.stats.bytes + ' 字节 / ' +
          ref.stats.lines + ' 行 / ' + ref.stats.renames + ' 份声明；' +
          '首份 ' + esc(String(stream.firstRename.text.trim())) + '；末份 ' +
          esc(String(stream.lastRename.text.trim())) + '</div>';
        window.__traceByteTest = { pass, stops: stopped, renames: ref.got.length, fails, at: new Date().toISOString() };
        resolve(window.__traceByteTest);
      }, 20);
    });
  }
  $('btn-trace-bytes').addEventListener('click', () => runByteHoldTest());

  /* ---------------- 初始化 ---------------- */
  buildFixtureList();
  buildPointTable();
  renderAliasList();
  buildTimelineTicks();
  seekTo(0);
  runSweep();

  buildTraceSpecimenSelect();
  selectTraceSpecimen({ keepFracture: false });
  runTraceBatch(false);

  window.__review = {
    E, D, store, scenario, state, chart,
    seekTo, selectFixture, runSweep,
    runPageBench: () => $('btn-bench').click()
  };
  window.__trace = {
    E, D, store: traceStore, batch: traceBatch, state: traceState, chart: traceChart,
    selectSpecimen: (i) => { traceState.specimenIndex = i; selectTraceSpecimen({ keepFracture: false }); },
    pickFracture: (idx) => { traceState.fractureIndex = idx; traceChart.setContext(traceStore, traceBatch.bands[currentSpecimen().fixtureOrigId], currentSpecimen(), idx); renderTraceCard(); },
    currentCard: () => traceCardForCurrent(),
    openCard: openTraceCardBySpecimen,
    runBatch: () => runTraceBatch(false),
    runByteHoldTest,
    get batchResult() { return traceState.batch; }
  };
  window.__reviewReady = true;

  const params = new URLSearchParams(location.search);
  if (params.has('bench')) setTimeout(() => $('btn-bench').click(), 400);
})();
