/* V35 / W3 · UI 交互与真值层（只读既有状态，不重写渲染）
   D15 驾驶语义 HUD · E09 时间轴/图例语义统一 · E10 可打断动画 · F03 数据生成图例
   F06 总览比例尺 · F09 数据空洞 · F10 证据包导出 · VA-37 手势/触控补充
   依赖：SpatialApp.DB / state / TerrainStatus / OverviewScale / BridgeGeom / App.engine / Drive */
(function (NS) {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };
  var html = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
  var num = function (v, d) { var n = Number(v); return isFinite(n) ? (d == null ? Math.round(n) : n.toFixed(d)) : '—'; };
  function set(id, v) { var el = document.getElementById(id); if (el) el.textContent = v; }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  var W3 = {
    mounted: false,

    init: function () {
      try {
        this.mount(); this.renderLegend(); this.renderScale(); this.renderGap(); this.timeSync();
        this.exportButton(); this.skipChip(); this.pinch(); this.driveFacts(); this.watch();
      } catch (e) {
        // 逐段降级：某一段失败不拖垮其余 UI（并保留堆栈便于定位，而不是只弹一句 toast）
        var steps = ['mount', 'renderLegend', 'renderScale', 'renderGap', 'timeSync', 'exportButton', 'skipChip', 'pinch', 'driveFacts', 'watch'];
        var failed = [];
        for (var i = 0; i < steps.length; i++) {
          try { this[steps[i]](); } catch (e2) {
            failed.push(steps[i] + ': ' + e2.message);
            if (window.console && console.warn) console.warn('[W3] ' + steps[i] + ' failed', e2);
          }
        }
        if (failed.length && NS.UI && NS.UI.toast) NS.UI.toast('W3 界面降级：' + failed.join(' / '));
        if (window.console && console.warn) console.warn('[W3] init degraded', e && e.stack);
      }
      this.mounted = true;
    },

    /* ---------- 挂载点：真值条内 w3 区块 ----------
       结构：常驻一行（比例尺 + 导出），其余（图例/缺失/时间轴）收进 <details> 折叠，
       保证首屏只多出一行而不是把卡片撑到 400+ px。 */
    mount: function () {
      var bar = document.getElementById('dataTruthBar');
      if (!bar) return;
      var deck = document.getElementById('w3Deck');
      if (!deck) { deck = el('div', 'w3-deck', ''); deck.id = 'w3Deck'; bar.appendChild(deck); }

      var row = document.getElementById('w3Row');
      if (!row) { row = el('div', 'w3-row', ''); row.id = 'w3Row'; deck.appendChild(row); }

      var scale = document.getElementById('w3ScaleInline');
      if (!scale) { scale = el('p', 'w3-scale is-off', ''); scale.id = 'w3ScaleInline'; }
      row.appendChild(scale);

      var btn = document.getElementById('w3Export');
      if (!btn) {
        btn = el('button', 'w3-btn', '\u2913 导出证据包');
        btn.type = 'button'; btn.id = 'w3Export';
        btn.title = '导出本页版本、真值口径、数据来源、指标与当前镜头，用于验收证据包';
      }
      row.appendChild(btn);

      var more = document.getElementById('w3More');
      if (!more) {
        more = document.createElement('details'); more.id = 'w3More'; more.className = 'w3-more';
        var sum = document.createElement('summary');
        sum.textContent = '数据图例 · 缺失说明 · 时间轴同步';
        more.appendChild(sum);
        deck.appendChild(more);
      }

      var legend = document.getElementById('w3Legend');
      if (!legend) { legend = el('div', 'w3-legend', ''); legend.id = 'w3Legend'; }
      more.appendChild(legend);

      var gap = document.getElementById('w3GapBar');
      if (!gap) {
        gap = el('p', 'w3-gap', ''); gap.id = 'w3GapBar';
        gap.appendChild(el('span', 'w3-hatch', ''));
        var gb = el('span', '', ''); gb.id = 'w3GapText'; gap.appendChild(gb);
      }
      more.appendChild(gap);

      var time = document.getElementById('w3TimeSync');
      if (!time) { time = el('p', 'w3-time', ''); time.id = 'w3TimeSync'; }
      more.appendChild(time);
    },

    /* ---------- F03 / VA-09：图例由数据生成 + 两轴正交（精度轴 / 数据状态轴） ---------- */
    legendData: function () {
      var DB = NS.DB || {}, st = { VERIFIED: 0, UNVERIFIED: 0, MISSING: 0 }, prec = { CONCEPTUAL: 0, DERIVED: 0, SIMULATED: 0, SURVEYED: 0 }, geo = {}, nodes = Object.keys(DB.nodes || {});
      nodes.forEach(function (id) {
        var n = DB.nodes[id]; var k = (n && n.data_status) || 'UNVERIFIED'; if (st[k] == null) k = 'UNVERIFIED'; st[k]++;
        var g = (n && n.geometry_quality) || 'conceptual'; geo[g] = (geo[g] || 0) + 1;
      });
      prec.CONCEPTUAL = nodes.length;
      prec.DERIVED = geo.derived || 0;
      if (window.SPATIAL_REAL_ELEVATION) prec.DERIVED++;
      st.MISSING += (window.SPATIAL_REAL_ELEVATION ? 0 : 1) + (window.SPATIAL_OFFLINE_ROADS ? 0 : 1);
      return { st: st, prec: prec, total: nodes.length };
    },

    renderLegend: function () {
      var host = document.getElementById('w3Legend'); if (!host) return;
      var d = this.legendData();
      host.innerHTML =
        '<span class="v38-lg-k">精度</span>' +
        '<span class="v38-lg-i">概念几何 ' + d.prec.CONCEPTUAL + '</span>' +
        '<span class="v38-lg-i">区域推算 ' + d.prec.DERIVED + '</span>' +
        '<span class="v38-lg-i">实测 ' + d.prec.SURVEYED + '</span>' +
        '<span class="v38-lg-k">状态</span>' +
        '<span class="v38-lg-i">公开可核实 ' + d.st.VERIFIED + '</span>' +
        '<span class="v38-lg-i">待核实 ' + d.st.UNVERIFIED + '</span>' +
        '<span class="v38-lg-i">缺失 ' + d.st.MISSING + '</span>' +
        '<span class="w3-elevator">云渡观光电梯：<i>提升行程 207 m</i>（公开口径，非建筑高 207 m）</span>';
      host.setAttribute('aria-label', '数据图例：精度轴 CONCEPTUAL/DERIVED/SURVEYED，状态轴 VERIFIED/UNVERIFIED/MISSING，计数由本地数据生成');
    },

    /* ---------- F06 / VA-05：总览压缩比、方位偏移、垂直夸张常驻可见 ---------- */
    renderScale: function () {
      var box = document.getElementById('w3ScaleInline'); if (!box) return;
      var S = NS.state || {}, sc = NS.OverviewScale;
      if (S.site !== 'overview' || !sc) {
        if (S.site === 'huajiang' || S.site === 'fast') {
          var p = sc && sc.panels && sc.panels[S.site];
          box.innerHTML = '<span class="w3-scale-row">本地比例：1 场景单位 ≈ ' + (p ? p.mPerUnit : '—') + ' m · 垂直夸张 ' + (p ? p.vExag : '—') + '×（水平/垂直非等比）</span>';
          box.classList.add('is-on'); box.classList.remove('is-off');
        } else { box.innerHTML = ''; box.classList.remove('is-on'); box.classList.add('is-off'); }
        return;
      }
      box.innerHTML = '<span class="w3-scale-row">' + html(sc.text.compress) + '</span>' +
        '<span class="w3-scale-row">' + html(sc.text.azimuth) + '</span>' +
        '<span class="w3-scale-row">' + html(sc.text.exag) + '</span>' +
        '<span class="w3-scale-row">场景 y 值不是海拔：deckY 650 / 水面 25 为相对场景单位，禁止反推真实海拔。</span>';
      box.classList.add('is-on'); box.classList.remove('is-off');
    },

    /* ---------- F09：数据空洞显式提示（斜纹 = 缺失） ---------- */
    renderGap: function () {
      var t = document.getElementById('w3GapText'); if (!t) return;
      var meta = (NS.TerrainStatus && NS.TerrainStatus.meta) || {};
      var sp = meta.grids && meta.grids[NS.state && NS.state.site] && meta.grids[NS.state.site].spacing_m;
      var acc = meta.accuracy_m && NS.state && meta.accuracy_m[NS.state.site];
      var parts = ['真实高程 <b>' + (window.SPATIAL_REAL_ELEVATION ? '已导入' : '缺失') + '</b>（地形为 ' + (sp || 100) + ' m 网格模拟插值' + (acc && acc.value_m != null ? '，崖壁 ±' + acc.value_m + ' m' : '') + '）'];
      parts.push('<b>开放路网 ' + (window.SPATIAL_OFFLINE_ROADS ? '已导入' : '缺失') + '</b>（未导入中心线时不绘制虚构跨区公路）');
      t.innerHTML = '斜纹 = 缺失数据：' + parts.join(' · ');
    },

    /* ---------- E09：时间轴推进时真值条同步（同一状态词同一含义） ---------- */
    timeSync: function () {
      var S = NS.state || {}, tl = NS.DB && NS.DB.timelineState && NS.DB.timelineState(S.site === 'overview' ? 'fast' : S.site, S.timeline);
      var t = document.getElementById('w3TimeSync'); if (!t) return;
      var pct = Math.round((S.timeline || 0) * 100);
      t.innerHTML = '时间同步：时间轴 <b>' + pct + '%</b> · ' + html((tl && tl.year_label) || '—') + ' · ' + html((tl && tl.title) || '—') +
        '　口径：场景为概念推演，非实测时序（设施/道路/建筑/人流四组同词同义）';
    },

    /* ---------- F10 / VA-38：证据包导出（版本 / 真值 / 来源 / 指标 / 当前镜头） ---------- */
    exportButton: function () {
      var b = document.getElementById('w3Export'); if (!b || b.dataset.bound) return;
      b.dataset.bound = '1';
      b.addEventListener('click', function () { W3.exportEvidence(); });
    },

    collectFacts: function () {
      var q = function (id) { var e = document.getElementById(id); return e ? e.textContent.trim() : null; };
      var S = NS.state || {}, DB = NS.DB || {};
      var meta = (NS.TerrainStatus && NS.TerrainStatus.meta) || {};
      var gm = (NS.DB && DB.metadata) || {};
      return {
        place: q('v35FactPlace'), height: q('v35FactHeight'), precision: q('v35FactPrecision'),
        source: q('v35FactSource'), date: q('v35FactDate'), release: q('v35FactRelease'),
        site: S.site, timeline: S.timeline, theme: document.body.dataset.theme,
        terrain: { dem: window.SPATIAL_REAL_ELEVATION ? 'imported' : 'missing', grid: meta.grids && meta.grids[S.site], accuracy: meta.accuracy_m && meta.accuracy_m[S.site] }
      };
    },

    exportEvidence: function () {
      var cam = null, canvasPng = null;
      try { var en = NS.App && NS.App.engine; if (en && en.cam) cam = { yaw: +en.cam.yaw.toFixed(3), pitch: +en.cam.pitch.toFixed(3), distance: Math.round(en.cam.distance), target: en.cam.target && { x: Math.round(en.cam.target.x), y: Math.round(en.cam.target.y), z: Math.round(en.cam.target.z) } }; } catch (e) {}
      try { var cv = document.getElementById('worldCanvas'); if (cv) canvasPng = cv.toDataURL('image/jpeg', 0.6); } catch (e) { canvasPng = null; }
      var sc = NS.OverviewScale;
      var payload = {
        schema: 'v35.ui-evidence/1', generated_at: new Date().toISOString(),
        release: window.SPATIAL_RELEASE || { version: '35.0.0', label: 'V35', truth: 'concept_not_surveyed' },
        facts: this.collectFacts(),
        legend: this.legendData(),
        overview_scale: sc ? { real_dist_km: sc.realDistKm, scene_units: sc.sceneUnits, m_per_unit: sc.mPerUnit, azimuth_offset_deg: sc.azimuthOffsetDeg, text: sc.text } : null,
        bridge_geom: NS.BridgeGeom ? { deckY: NS.BridgeGeom.deckY, waterY: NS.BridgeGeom.waterY, clearance_m: NS.BridgeGeom.clearanceAt(0), mainSpan: NS.BridgeGeom.mainSpan } : null,
        camera: cam,
        counts: { nodes: Object.keys((NS.DB && NS.DB.nodes) || {}).length, buildings: ((NS.DB && NS.DB.raw && NS.DB.raw.building_instances) || []).length, terrain_samples: ((NS.DB && NS.DB.raw && NS.DB.raw.terrain_samples) || []).length },
        disclaimer: '概念演示：不是测绘成果，不可用于导航、工程测量或安全决策。',
        screenshot_data_url: canvasPng
      };
      var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'v35-evidence-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 0);
      if (NS.UI && NS.UI.toast) NS.UI.toast('已导出 V35 证据包（版本/真值/来源/镜头' + (canvasPng ? ' + 截图' : '') + '）');
    },

    /* ---------- E10：镜头动画可打断（跳过 chip 仅在动画期间出现） ---------- */
    skipChip: function () {
      if (document.getElementById('w3Skip')) return;
      var b = el('button', 'w3-skip', '⏭ 跳过镜头动画');
      b.type = 'button'; b.id = 'w3Skip'; b.title = '立即结束当前镜头过渡（动画可打断）';
      document.body.appendChild(b);
      b.addEventListener('click', function () {
        var en = NS.App && NS.App.engine;
        if (en && en.targetCam) { en.targetCam.t = en.targetCam.d; if (NS.UI && NS.UI.toast) NS.UI.toast('镜头动画已跳过'); }
      });
      var self = this;
      (function tick() {
        var en = NS.App && NS.App.engine;
        var on = !!(en && en.targetCam);
        if (b.classList.contains('is-on') !== on) b.classList.toggle('is-on', on);
        requestAnimationFrame(tick);
      })();
    },

    /* ---------- VA-37：双指缩放 / 单指拖动不冲突（引擎仅有单指拖动与滚轮） ---------- */
    pinch: function () {
      var cv = $('#worldCanvas'); if (!cv || cv.dataset.w3Pinch) return;
      cv.dataset.w3Pinch = '1';
      cv.style.touchAction = 'none';
      var base = 0, startD = 0, active = false;
      function engine() { return NS.App && NS.App.engine; }
      function dist(t) { return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1; }
      cv.addEventListener('touchstart', function (e) {
        if (e.touches.length === 2) { active = true; var en = engine(); if (en) en.mouse.down = false; startD = dist(e.touches); base = en && en.cam ? en.cam.distance : 0; e.preventDefault(); }
      }, { passive: false });
      cv.addEventListener('touchmove', function (e) {
        if (!active || e.touches.length < 2) return;
        var en = engine(); if (!en || !en.cam) return;
        e.preventDefault();
        var ratio = startD / dist(e.touches);
        en.cam.distance = Math.max(520, Math.min(22000, base * ratio));
        if (en.lastInteraction !== undefined) en.lastInteraction = performance.now();
      }, { passive: false });
      ['touchend', 'touchcancel'].forEach(function (ev) {
        cv.addEventListener(ev, function (e) { if (e.touches.length < 2) { active = false; startD = 0; } }, { passive: true });
      });
    },

    /* ---------- D15：驾驶 HUD 语义（位置 / 进度 / 速度 / 数据状态），不遮挡真值条 ---------- */
    driveFacts: function () {
      var host = document.getElementById('v31DriveTelemetry');
      if (!host) return;
      var box = document.getElementById('w3DriveFacts');
      if (!box) {
        box = el('div', 'w3-drive-facts');
        box.id = 'w3DriveFacts';
        var physicsRow = host.querySelector('.v31-physics');
        if (physicsRow && physicsRow.parentNode) physicsRow.parentNode.insertBefore(box, physicsRow.nextSibling);
        else host.appendChild(box);
        host.setAttribute('aria-label', '模拟通行控制台：位置、进度、速度与数据状态');
      }
      var self = this;
      if (this.driveTimer) return;
      this.driveTimer = setInterval(function () { self.updateDriveFacts(); }, 400);
      this.updateDriveFacts();
    },

    updateDriveFacts: function () {
      var box = document.getElementById('w3DriveFacts'); var D = NS.Drive;
      if (!box) return;
      if (!D || !D.active) { if (box.textContent) box.textContent = ''; box.hidden = true; return; }
      box.hidden = false;
      var cp = (D.route && D.route.checkpoints) || [];
      var pct = Math.round((D.progress || 0) * 100);
      var idx = 0; cp.forEach(function (c, i) { if ((D.progress || 0) >= c.at) idx = i; });
      var chapter = ($('#driveChapter') || {}).textContent || (cp[idx] && cp[idx].title) || '—';
      var speed = ($('#v31Speed') || {}).textContent || '0';
      box.innerHTML =
        '<span>位置：<b>' + html(chapter.trim()) + '</b> · 第 ' + (idx + 1) + '/' + (cp.length || 7) + ' 站</span>' +
        '<span>进度 <b>' + pct + '%</b></span>' +
        '<span>速度 <b>' + html(speed) + ' km/h</b>（示意）</span>' +
        '<span class="w3-drive-badge">概念路线</span>' +
        '<span class="w3-drive-hint">桥面与地形为概念插值，非实测高程</span>';
    },

    /* ---------- 状态监听：站点 / 时间轴 / 主题 / 进出驾驶 ---------- */
    watch: function () {
      var self = this;
      if (NS.onState) NS.onState(function (s, p) {
        if ('site' in p || 'timeline' in p || 'theme' in p) { self.renderScale(); self.renderGap(); self.timeSync(); }
        if ('site' in p) self.renderLegend();
      });
      var tl = document.getElementById('timeline');
      if (tl && window.MutationObserver) {
        new MutationObserver(function () { self.timeSync(); self.appendTimelineLegend(); }).observe(tl, { childList: true });
      }
      this.appendTimelineLegend();
      setTimeout(function () { self.renderLegend(); self.renderScale(); self.renderGap(); self.timeSync(); self.appendTimelineLegend(); }, 900);
    },

    /* E09：时间轴与图例同词同义（设施 / 道路 / 建筑 / 人流）——附一行语义说明，不改其实现 */
    appendTimelineLegend: function () {
      var tl = document.getElementById('timeline'); if (!tl || tl.querySelector('.timeline-legend-line')) return;
      var line = el('div', 'timeline-legend-line');
      line.innerHTML = '同义状态词：<b>设施</b>＝建成设施占比 · <b>道路</b>＝道路网络就绪 · <b>建筑</b>＝建筑体量生长 · <b>人流</b>＝人流/车流强度；四者均为概念推演，非实测。';
      tl.appendChild(line);
    }
  };

  NS.W3 = W3;
  function boot() { try { W3.init(); } catch (e) { console.warn('[W3] init failed', e); } }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(boot, 60); });
  else setTimeout(boot, 60);
})(window.SpatialApp = window.SpatialApp || {});
