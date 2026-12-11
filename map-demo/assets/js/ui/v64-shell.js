(function (NS) {
  'use strict';
  if (!NS || typeof document === 'undefined') return;
  var D = document, W = window;
  var V64 = { version: 'v64.0', shownKeys: false };
  NS.V64 = V64;

  function $(id) { return D.getElementById(id); }
  function el(tag, cls, html) {
    var n = D.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }
  function on(n, ev, fn, opt) { if (n) n.addEventListener(ev, fn, opt || false); }
  function view() { return NS.Terrain3DView || null; }
  function app() { return NS.App || null; }
  function engine() { return (app() && app().engine) || null; }
  function toast(msg, ms) {
    var t = $('v64Toast'); if (!t) return;
    t.textContent = msg; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove('show'); }, ms || 2600);
  }
  function state() { return NS.state || (window.SpatialApp && window.SpatialApp.state) || null; }
  function activeSite() { var st = state(); return (st && st.site) || (app() && app().site) || 'huajiang'; }

  /* ---------------- 标签引擎：零底色、黑描边白字、核心常显、其余 hover ---------------- */
  var CORE = ['花江峡谷大桥', '中国天眼', '天眼', '云渡服务区', '花江峡谷大桥收费站',
              '科力寨', '北盘江', 'FAST', '观景台', '游客服务中心'];
  var hoverItem = null, mouseX = -1e4, mouseY = -1e4, showAll = false, lastRects = [];
  function isCore(name) {
    if (!name) return false;
    var s = String(name);
    for (var i = 0; i < CORE.length; i++) if (s.indexOf(CORE[i]) >= 0) return true;
    return false;
  }
  function nodeItems(v) {
    var db = NS.DB || {}, yOff = v._yOff();
    var nodes = (db.nodesBySite && db.nodesBySite[v.site]) || [];
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i], gy = null;
      try { if (NS.Terrain3DInfo && NS.Terrain3DInfo.surfaceY) gy = NS.Terrain3DInfo.surfaceY(v.site, n.scene_x, n.scene_z); } catch (e) {}
      if (gy == null || !isFinite(gy)) gy = NS.TerrainV36.sample(v.site, n.scene_x, n.scene_z);
      if (gy == null || !isFinite(gy)) gy = n.scene_y || 0;
      out.push({ id: n.id, name: n.name || n.label || n.code || '', x: n.scene_x, y: gy + 12 + yOff, z: n.scene_z, core: isCore(n.name || n.label) });
    }
    if (v.site === 'huajiang') {
      var deckY = (NS.BridgeGeom && NS.BridgeGeom.deckY) || 1128;
      out.push({ id: '__bridge', name: '花江峡谷大桥 · 625 m', x: 0, y: deckY + 6, z: 0, core: true, kind: 'bridge' });
    }
    return out;
  }
  function drawLabelText(ctx, text, x, y, kind) {
    ctx.font = '600 12px "Noto Sans SC", system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(10,14,16,.88)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = kind === 'bridge' ? '#FFE1B8' : '#F7F4EE';
    ctx.fillText(text, x, y);
  }
  function drawBubble(ctx, item, x, y) {
    var line1 = item.name, line2 = item.core ? '核心地标 · 点击迁往' : '点击迁往 · ' + (item.kind === 'bridge' ? '工程结构' : '地点');
    ctx.font = '600 13px "Noto Sans SC", system-ui, sans-serif';
    var w1 = ctx.measureText(line1).width;
    ctx.font = '400 11px "Noto Sans SC", system-ui, sans-serif';
    var w2 = ctx.measureText(line2).width;
    var bw = Math.max(w1, w2) + 22, bh = 46;
    var bx = Math.min(Math.max(x - bw / 2, 8), ctx.canvas.clientWidth - bw - 8);
    var by = y - bh - 10;
    ctx.save();
    ctx.fillStyle = 'rgba(248,246,240,.97)';
    ctx.strokeStyle = 'rgba(23,25,27,.22)'; ctx.lineWidth = 1;
    var r = 8;
    ctx.beginPath();
    ctx.moveTo(bx + r, by); ctx.lineTo(bx + bw - r, by); ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + r);
    ctx.lineTo(bx + bw, by + bh - r); ctx.quadraticCurveTo(bx + bw, by + bh, bx + bw - r, by + bh);
    ctx.lineTo(bx + r, by + bh); ctx.quadraticCurveTo(bx, by + bh, bx, by + bh - r);
    ctx.lineTo(bx, by + r); ctx.quadraticCurveTo(bx, by, bx + r, by);
    ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#17191B'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.font = '600 13px "Noto Sans SC", system-ui, sans-serif';
    ctx.fillText(line1, bx + 11, by + 18);
    ctx.font = '400 11px "Noto Sans SC", system-ui, sans-serif';
    ctx.fillStyle = '#4A4F52';
    ctx.fillText(line2, bx + 11, by + 35);
    ctx.restore();
  }
  function installLabels() {
    var v = view(); if (!v || v._v64Labels) return;
    v._v64Labels = true;
    var orig = v.drawLabels;
    v.drawLabels = function (eng) {
      var ctx = this.ctx2d; if (!ctx) return;
      var dpr = Math.min(W.devicePixelRatio || 1, 1.5), w = eng.w, h = eng.h;
      if (ctx.canvas.width !== Math.round(w * dpr) || ctx.canvas.height !== Math.round(h * dpr)) {
        ctx.canvas.width = Math.round(w * dpr); ctx.canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      var cam = eng.cam, MM = NS.Math3D || NS.Math;
      if (!MM || !MM.project) return;
      var items = nodeItems(this), best = null, bestD = 30, vis = [];
      var cx = cam.target ? cam.target.x : 0, cz = cam.target ? cam.target.z : 0;
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var p = MM.project({ x: it.x, y: it.y, z: it.z }, cam, w, h);
        it.p = p;
        // 只保留真正落在可绘制区域内的标签；否则会占满 8 个名额却画到屏幕外。
        if (!p || p.z < 40 || p.x < 12 || p.x > w - 12 || p.y < 70 || p.y > h - 90) continue;
        var dd = Math.hypot(p.x - mouseX, p.y - mouseY);
        if (dd < bestD) { bestD = dd; best = it; }
        if (it.core || showAll) {
          var dx = it.x - cx, dz = it.z - cz;
          it._sortD = dx * dx + dz * dz;
          vis.push(it);
        }
      }
      vis.sort(function (a, b) { return a._sortD - b._sortD; });
      var drawn = 0, rects = [];
      for (var k = 0; k < vis.length && drawn < 8; k++) {
        var it2 = vis[k], q = it2.p;
        var tw = ctx.measureText(it2.name).width * 0.92;
        var hit = false;
        for (var r = 0; r < rects.length; r++) {
          if (Math.abs(rects[r].x - q.x) < (rects[r].w + tw) / 2 + 8 && Math.abs(rects[r].y - q.y) < 20) { hit = true; break; }
        }
        if (hit) continue;
        drawLabelText(ctx, it2.name, q.x, q.y, it2.kind);
        rects.push({ x: q.x, y: q.y, w: tw + 14, name: it2.name });
        drawn++;
      }
      hoverItem = best;
      if (best && best.p) drawBubble(ctx, best, best.p.x, best.p.y);
      lastRects = rects;
      V64.lastLabels = drawn; V64.labelsVisible = drawn;
      V64.hoverName = best ? best.name : null; V64.lastRects = rects; V64.labelsNoPlate = true;
    };
  }

  /* ---------------- 相机：键盘 ---------------- */
  function pan(dx, dz) {
    var e = engine(); if (!e) return;
    var c = e.cam, step = Math.max(24, c.distance * 0.055);
    c.target.x += dx * step; c.target.z += dz * step;
    if (e.targetCam) e.targetCam = null;
  }
  function panForward(sign) {
    var c = engine().cam, yaw = c.yaw;
    pan(-Math.sin(yaw) * sign, -Math.cos(yaw) * sign);
  }
  function panRight(sign) {
    var c = engine().cam, yaw = c.yaw;
    pan(Math.cos(yaw) * sign, -Math.sin(yaw) * sign);
  }
  function zoom(f) {
    var e = engine(); if (!e) return;
    e.cam.distance = Math.max(60, Math.min(22000, e.cam.distance * f));
  }
  function flyTo(item) {
    var e = engine(); if (!e || !item) return;
    var v = view();
    if (v && !v.enabled) v.enable();
    var gy = item.y;
    e.fly({ yaw: e.cam.yaw + 0.10, pitch: 0.52, distance: 300,
            target: { x: item.x, y: Math.max(0, gy - 24), z: item.z } }, 1.15);
    toast('已迁往：' + item.name, 1800);
  }
  function bindKeyboard() {
    D.addEventListener('keydown', function (e) {
      var t = e.target;
      if (t && (/INPUT|TEXTAREA|SELECT/.test(t.tagName) || t.isContentEditable)) return;
      var k = e.key, low = String(k).toLowerCase();
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      var handled = true;
      if (low === 'w' || k === 'ArrowUp') panForward(1);
      else if (low === 's' || k === 'ArrowDown') panForward(-1);
      else if (low === 'a' || k === 'ArrowLeft') panRight(-1);
      else if (low === 'd' || k === 'ArrowRight') panRight(1);
      else if (low === 'q') { var c = engine().cam; c.pitch = Math.max(0.06, c.pitch - 0.05); }
      else if (low === 'e') { var c2 = engine().cam; c2.pitch = Math.min(1.45, c2.pitch + 0.05); }
      else if (k === '+' || k === '=') zoom(0.86);
      else if (k === '-' || k === '_') zoom(1.16);
      else if (low === 'r') { var v = view(); if (v && v.resetView) v.resetView(); else if (engine()) engine().fly({ yaw: -0.62, pitch: 0.34, distance: 1500, target: { x: 1470, y: 950, z: -860 } }, 1.2); }
      else if (low === 'h' || k === '?') { toggleHelp(); }
      else if (low === 'm') { toggleDrawer(); }
      else if (k === '1') setSite('fast');
      else if (k === '2') setSite('huajiang');
      else if (k === '3') overview();
      else if (k === 'Escape') { closeAll(); }
      else handled = false;
      if (handled) { e.preventDefault(); }
    }, false);
    // 鼠标悬停：只在 3D 画布上
    var cv = $('worldCanvas');
    on(cv, 'pointermove', function (e) { mouseX = e.clientX; mouseY = e.clientY; });
    on(cv, 'pointerleave', function () { mouseX = -1e4; mouseY = -1e4; });
    on(cv, 'pointerup', function (e) {
      if (!hoverItem || !hoverItem.p) return;
      var d = Math.hypot(hoverItem.p.x - e.clientX, hoverItem.p.y - e.clientY);
      if (d < 34) { flyTo(hoverItem); hoverItem = null; }
    });
  }

  /* ---------------- 站点 ---------------- */
  function setSite(site) {
    var a = app(); if (!a) return;
    a.setSite(site, true);
    syncSite(site);
  }
  function overview() {
    if (NS.Overview3D && NS.Overview3D.start()) { syncSite('overview'); return; }
    var e = engine(); if (!e) return;
    e.fly({ yaw: -0.32, pitch: 0.62, distance: 9000, target: { x: 0, y: 780, z: 0 } }, 1.6);
    toast('总览 · 两处山地（跨区压缩示意）', 2400);
  }
  function syncSite(site) {
    var bs = D.querySelectorAll('#v64Sites button');
    for (var i = 0; i < bs.length; i++) bs[i].setAttribute('aria-pressed', String(bs[i].getAttribute('data-site') === site));
  }

  /* ---------------- 3D 地形 ---------------- */
  function syncPills() {
    var v = view(), b = $('v64Terrain');
    if (!v || !b) return;
    b.setAttribute('aria-pressed', String(!!v.enabled));
    b.textContent = v.enabled ? '3D 地形 · 开' : '3D 地形';
  }
  function bindTerrain() {
    var b = $('v64Terrain'); if (!b) return;
    on(b, 'click', function () {
      var v = view(); if (!v) { toast('当前环境不支持 3D 地形（WebGL2 不可用）'); return; }
      v.toggle(); syncPills();
      if (v.enabled && !V64.shownKeys) {
        V64.shownKeys = true;
        toast('3D 地形：DEM 641² · 8.6 m 网格 · 非测绘成果', 3200);
      }
    });
  }

  /* ---------------- 桥：三机位（替代默认驾驶） ---------------- */
  var BRIDGE_CAMS = {
    deck:   { yaw: 0.92, pitch: 0.12, distance: 260,  target: { x: 0,    y: 1132, z: 0 } },
    tower:  { yaw: 2.15, pitch: 0.10, distance: 300,  target: { x: 710,  y: 1250, z: 0 } },
    canyon: { yaw: 0.55, pitch: 0.30, distance: 1700, target: { x: 0,    y: 900,  z: 0 } }
  };
  var bridgeMode = false;
  function enterBridge(camKey) {
    var a = app(); if (!a) return;
    if (!bridgeMode) {
      a.setSite('huajiang', false);
      bridgeMode = true;
      var layer = $('v29PortalLayer'); if (layer) { layer._v64Prev = layer.style.display; layer.style.setProperty('display', 'none', 'important'); }
      $('v64Bridge').classList.add('show');
      toast('花江峡谷大桥 · 三机位漫游（Esc 退出）', 2800);
    }
    var v = view(); if (v && !v.enabled) v.enable();
    setTimeout(function () {
      var e = engine(); if (!e) return;
      var c = BRIDGE_CAMS[camKey] || BRIDGE_CAMS.deck;
      e.fly({ yaw: c.yaw, pitch: c.pitch, distance: c.distance, target: { x: c.target.x, y: c.target.y, z: c.target.z } }, 1.25);
      var bs = D.querySelectorAll('#v64Bridge button[data-cam]');
      for (var i = 0; i < bs.length; i++) bs[i].setAttribute('aria-pressed', String(bs[i].getAttribute('data-cam') === camKey));
    }, 380);
  }
  function exitBridge() {
    bridgeMode = false;
    var layer = $('v29PortalLayer'); if (layer) { layer.style.removeProperty('display'); if (layer._v64Prev) layer.style.display = layer._v64Prev; layer._v64Prev = null; }
    $('v64Bridge').classList.remove('show');
    var a = app(); if (a) a.setSite('huajiang', true);
  }
  function bindBridge() {
    var layer = $('v29PortalLayer');
    on(layer, 'click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('.v29-world-portal') : null;
      if (!b) return;
      var isBridge = /大桥|bridge/i.test(b.textContent || '') || b.id === 'v29PortalBridge';
      if (!isBridge) return;               // 天眼等入口交给原逻辑
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      // V71：地图浮标「过桥」直接进 3D 过桥体验；只有场景不可用时才退回相机面板
      if (NS.BridgeCross && typeof NS.BridgeCross.start === 'function') {
        if (!NS.BridgeCross.start() && typeof NS.V64.toast === 'function') NS.V64.toast('过桥场景暂不可用，请刷新重试', 2600);
      } else enterBridge('deck');
    }, true);
    on($('v64Bridge'), 'click', function (e) {
      var b = e.target.closest && e.target.closest('button'); if (!b) return;
      if (b.getAttribute('data-cross')) { if (NS.BridgeCross) NS.BridgeCross.start(); else enterBridge('deck'); return; }
      var cam = b.getAttribute('data-cam');
      if (cam) enterBridge(cam); else exitBridge();
    });
  }

  /* ---------------- 抽屉 / 帮助 ---------------- */
  function toggleDrawer(force) {
    var d = $('v64Drawer'); if (!d) return;
    var open = force === undefined ? !d.classList.contains('open') : force;
    d.classList.toggle('open', open);
    $('v64More').setAttribute('aria-expanded', String(open));
  }
  function toggleHelp(force) {
    var h = $('v64Help'); if (!h) return;
    var open = force === undefined ? !h.classList.contains('open') : force;
    h.classList.toggle('open', open);
  }
  function closeAll() { toggleDrawer(false); toggleHelp(false); }
  function clickHidden(id) {
    var b = $(id); if (b) { b.click(); return true; }
    return false;
  }
  function bindMore() {
    on($('v64More'), 'click', function (e) { e.stopPropagation(); toggleDrawer(); });
    on($('v64Drawer'), 'click', function (e) { e.stopPropagation(); });
    D.addEventListener('click', function () { toggleDrawer(false); });
    on($('v64Help'), 'click', function (e) { if (e.target === $('v64Help') || e.target.closest('button')) toggleHelp(false); });
    // V67：抽屉不再“点隐藏按钮再被守护逻辑藏回去”，直接调用真实模块 API。
    var acts = {
      story: function () {
        if (NS.Journey && NS.Journey.more) NS.Journey.more('story');
        var st = state();
        setTimeout(function () { toast(st && st.story ? '自动导览已开始 · 再点一次暂停' : '自动导览已暂停', 2200); }, 120);
      },
      data: function () { if (NS.Journey && NS.Journey.more) NS.Journey.more('data'); else toast('数据集暂不可用'); },
      theme: function () { if (NS.Journey && NS.Journey.more) NS.Journey.more('theme'); else toast('主题暂不可用'); },
      drive: function () { if (NS.BridgeCross) NS.BridgeCross.start(); else enterBridge('deck'); },
      keys: function () { toggleHelp(true); },
      about: function () { toast('地形 DEM：Mapzen Terrarium · 影像：Sentinel-2 cloudless © EOX (CC BY 4.0) · 非测绘成果', 5200); }
    };
    on($('v64Drawer'), 'click', function (e) {
      var b = e.target.closest && e.target.closest('[data-act]'); if (!b) return;
      var f = acts[b.getAttribute('data-act')]; if (f) { toggleDrawer(false); f(); }
    });
  }

  /* ---------------- 构建外壳 ---------------- */
  function buildChrome() {
    var bar = el('div'); bar.id = 'v64Bar';
    bar.appendChild(el('div', 'v64-brand', '<b>黔境 · 大国工程志</b><span>GUIZHOU ATLAS</span>'));
    var sites = el('div'); sites.id = 'v64Sites';
    [['fast', '天眼'], ['huajiang', '花江']].forEach(function (p) {
      var b = el('button', null, p[1]); b.setAttribute('data-site', p[0]); b.setAttribute('aria-pressed', 'false');
      on(b, 'click', function () { setSite(p[0]); });
      sites.appendChild(b);
    });
    var ov = el('button', null, '总览'); ov.setAttribute('data-site', 'overview'); ov.setAttribute('aria-pressed', 'false');
    on(ov, 'click', overview); sites.appendChild(ov);
    bar.appendChild(sites);
    D.body.appendChild(bar);

    var more = el('button', null, '☰'); more.id = 'v64More';
    more.setAttribute('aria-label', '更多'); more.setAttribute('aria-expanded', 'false');
    D.body.appendChild(more);

    // V71：3D 是唯一模式，取消「3D 地形」开关后 dock 已无可放内容，整体移除，
    // 把首屏可交互控件数压到 3（站点 pill / 总览 / 更多）。
    var bridge = el('div'); bridge.id = 'v64Bridge';
    [['deck', '桥面'], ['tower', '塔顶'], ['canyon', '峡谷'], ['cross', '过桥体验'], ['exit', '返回地图']].forEach(function (p) {
      var b = el('button', null, p[1]);
      if (p[0] === 'cross') b.setAttribute('data-cross', '1');
      else if (p[0] !== 'exit') b.setAttribute('data-cam', p[0]);
      else b.setAttribute('data-exit', '1');
      bridge.appendChild(b);
    });
    D.body.appendChild(bridge);

    var credit = el('div', null,
      '地形 DEM：Mapzen Terrarium（公开数据，非测绘） · 影像：Sentinel-2 cloudless by EOX IT Services GmbH（含 modified Copernicus Sentinel data 2020，<a href="https://s2maps.eu" target="_blank" rel="noopener">CC BY 4.0</a>）');
    credit.id = 'v64Credit';
    D.body.appendChild(credit);

    var toastEl = el('div'); toastEl.id = 'v64Toast'; D.body.appendChild(toastEl);

    var drawer = el('div'); drawer.id = 'v64Drawer';
    drawer.innerHTML =
      '<h3>探索</h3>' +
      '<button data-act="story"><i>▸</i>自动导览</button>' +
      '<div class="v64-hr"></div><h3>场景</h3>' +
      '<button data-act="drive"><i>◈</i>桥面漫游</button>' +
      '<button data-act="theme"><i>◐</i>切换主题</button>' +
      '<button data-act="data"><i>▤</i>数据集与来源</button>' +
      '<div class="v64-hr"></div><h3>帮助</h3>' +
      '<button data-act="keys"><i>⌨</i>键盘与操作</button>' +
      '<button data-act="about"><i>ⓘ</i>数据与许可</button>';
    D.body.appendChild(drawer);

    var help2 = el('div'); help2.id = 'v64Help';
    help2.innerHTML =
      '<div class="v64-card"><h2>键盘操作</h2><p>WASD / 方向键平移 · QE 俯仰 · +/- 缩放 · 点击标签飞往该点 · Esc 关闭</p>' +
      '<table>' +
      '<tr><td>移动</td><td><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> 或方向键</td></tr>' +
      '<tr><td>俯仰</td><td><kbd>Q</kbd> 降低 · <kbd>E</kbd> 抬高</td></tr>' +
      '<tr><td>缩放</td><td><kbd>+</kbd> 拉近 · <kbd>-</kbd> 拉远</td></tr>' +
      '<tr><td>复位</td><td><kbd>R</kbd></td></tr>' +
      '<tr><td>3D 地形</td><td><kbd>G</kbd> 或 <kbd>3</kbd></td></tr>' +
      '<tr><td>站点</td><td><kbd>1</kbd> 天眼 · <kbd>2</kbd> 花江 · <kbd>3</kbd> 总览</td></tr>' +
      '<tr><td>帮助</td><td><kbd>H</kbd> · 更多 <kbd>M</kbd> · 关闭 <kbd>Esc</kbd></td></tr>' +
      '</table><button>知道了</button></div>';
    D.body.appendChild(help2);
  }

  /* ---------------- init ---------------- */
  var LEGACY_IDS = ['journeyBar','dataTruthBar','v36Truth','v36True3dBtn','v36ResetBtn','nodeLegend','timeline',
                   'mobileMoreBtn','mobileMoreMenu','visitorGuide','v28RenderHud','measureHud','nodeLegend'];
  function hideLegacy() {
    for (var i = 0; i < LEGACY_IDS.length; i++) {
      var n = $(LEGACY_IDS[i]);
      if (n) n.style.setProperty('display', 'none', 'important');
    }
  }
  // T3 兼容面：`?t3compat=1` 时保留 V64 之前的旧控件（真值条/旅程条/时间轴/图例）并用新壳隐藏，
  // 只用于功能回归脚本，产品默认路径完全不经过这里。
  var T3COMPAT = /[?&]t3compat=1/.test(location.search);
try { window.__T3COMPAT = T3COMPAT; } catch (e) {}
  function init() {
    if (!D.body) return;
    // 回归基线模式：?t3compat=1 时完全退回 V63 的旧 IA（不注入 V64 壳、不加 body.v64），
    // 供旧功能门禁复用；产品默认路径不经过这里。
    if (T3COMPAT) { D.body.classList.remove('cinema-focus'); return; }
    D.body.classList.add('v64');
    if (T3COMPAT) {
      D.body.classList.remove('cinema-focus');
      // V64 的减法把旧控件设为 display:none，且用了双 id 选择器；测试兼容面用内联 !important
      // 反制（内联 important 优先于任何样式表 important），只影响 ?t3compat=1 的页面。
      var forceShow = function () {
        D.body.classList.remove('cinema-focus');
        for (var i = 0; i < LEGACY_IDS.length; i++) {
          var n = $(LEGACY_IDS[i]); if (n) n.style.setProperty('display', 'block', 'important');
        }
      };
      forceShow(); setTimeout(forceShow, 60); setTimeout(forceShow, 400);
      setInterval(forceShow, 500);
    }
    buildChrome();
    installLabels();
    bindKeyboard();
    bindBridge();
    bindMore();
    syncSite(activeSite());
    if (!T3COMPAT) hideLegacy();
    setInterval(function () { if (!T3COMPAT) hideLegacy(); else D.body.classList.remove('cinema-focus'); }, 1500);
    // 首次开启 3D 时给一次语义说明（仅一次）
    var v = view();
    if (v && v.enabled) setTimeout(function () { if (!V64.shownKeys && v.enabled) { V64.shownKeys = true; toast('3D 地形：DEM 641² · 8.6 m 网格 · 非测绘成果', 3200); } }, 3500);
    V64.toast = toast; V64.enterBridge = enterBridge; V64.exitBridge = exitBridge;
  }
  if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', function () { setTimeout(init, 0); });
  else setTimeout(init, 0);
  window.NS = window.NS || {}; window.NS.V64 = V64;
})(window.SpatialApp = window.SpatialApp || {});
