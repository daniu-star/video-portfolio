/* V36 真视 3D 视图：把公开 DEM + WebGL2 深度渲染接入现有应用（不改动 V35 Canvas2D 路径）。
 * 职责：相机初始化与地形防穿、轨道/双指缩放、标签与真值 HUD、按钮与快捷键、失败回退。
 * 渲染器：NS.Terrain3D（assets/js/scene/terrain3d-v36.js），数据：NS.TerrainV36。 */
(function (NS) {
  'use strict';
  var QUALITY = (window.matchMedia && window.matchMedia('(max-width: 900px)').matches) ? 'standard' : 'desktop-high';

  var View = {
    enabled: false, site: null, renderer: null, ready: false, quality: QUALITY,
    canvas: null, ctx2d: null, lastError: null, _attached: false,

    attach: function () {
      var selfA = this;
      var markMoved = function () { selfA._userMoved = true; };
      ['pointerdown','wheel','touchstart'].forEach(function (ev) {
        document.addEventListener(ev, markMoved, { capture: true, passive: true });
      });
      if (this._attached) return true;
      var app = NS.App || (window.SpatialApp && window.SpatialApp.App);
      var engine = app && app.engine;
      if (!engine) return false;
      this._attached = true;
      this.engine = engine;
      this.canvas = document.getElementById('cinematicTerrainCanvas');
      this.ctx2d = document.getElementById('worldCanvas') && document.getElementById('worldCanvas').getContext('2d');

      // V67：WebGL 上下文丢失（移动端切后台/显存压力）必须能自愈，否则就是永久黑屏。
      if (!this._ctxHooked) {
        this._ctxHooked = true;
        var cvCtx = this.canvas, selfCtx = this;
        if (cvCtx && cvCtx.addEventListener) {
          cvCtx.addEventListener('webglcontextlost', function (ev) {
            ev.preventDefault();
            selfCtx._ctxLost = true; selfCtx.lastError = 'context-lost';
            selfCtx.showBadge('3D 渲染中断，正在恢复…');
            if (NS.V64 && NS.V64.toast) NS.V64.toast('3D 渲染中断，正在自动恢复…', 4200);
          });
          cvCtx.addEventListener('webglcontextrestored', function () {
            selfCtx._ctxLost = false;
            try { if (selfCtx.renderer && typeof selfCtx.renderer.dispose === 'function') selfCtx.renderer.dispose(); } catch (e) {}
            selfCtx.renderer = null;
            var was = selfCtx.enabled; selfCtx.enabled = false; selfCtx.ready = false;
            if (was) setTimeout(function () { selfCtx.enable(selfCtx.site); }, 260);
            if (NS.V64 && NS.V64.toast) NS.V64.toast('3D 已恢复', 1800);
          });
        }
      }
      var self = this;
      var origRender = engine.render.bind(engine);
      engine.render = function () {
        if (self.enabled && self.ready) {
          try {
            if (self.renderScene(engine)) return;
          } catch (err) {
            self.lastError = err && err.message; console.warn('V36 3D render failed:', self.lastError);
            self.enabled = false; self.showBadge('3D 渲染失败，正在恢复…');
          }
        }
        // V71：3D-only——只要站点期望 3D，就画中性的等待/提示帧，绝不回落 Canvas 灰蓝地图。
        if (self.want3D()) { self.drawHold(engine); return; }
        return origRender();
      };
      var origUpdate = engine.update.bind(engine);
      engine.update = function (dt) {
        var r = origUpdate(dt);
        if (self.enabled) self.clampCamera(engine);
        try { self._tickGuards(engine); } catch (e) { /* 守卫失败不得拖垮主循环 */ }
        return r;
      };
      // V36 3D 模式不再调用 Canvas 渲染，engine 的 screen-space 索引（建筑多边/节点）会空掉，
      // 导致拾取失效（T3 J4.1 回归）。这里按需重算纯投影数据，不画任何像素。
      var origPick = engine.pickObjectAt ? engine.pickObjectAt.bind(engine) : null;
      if (origPick) {
        engine.pickObjectAt = function (x, y) {
          if (self.enabled && self.ready) self.refreshScreens();
          return origPick(x, y);
        };
      }
      this.bindTouch(engine);
      this.addUI();
      this._watchTimeline();
      // 场景坐标(花江水面 y=25) → 绝对高程(y=505) 的差值；3D 模式下把 UI 的聚焦/飞行目标抬到绝对高程。
      var selfFly = this;
      var origFly = engine.fly && engine.fly.bind(engine);
      this._origFly = origFly;
      if (origFly) {
        engine.fly = function (cam, dur) {
          if (selfFly.enabled && selfFly.site === 'huajiang' && cam && cam.target) {
            cam = { yaw: cam.yaw, pitch: cam.pitch, distance: cam.distance,
              target: { x: cam.target.x, y: cam.target.y + 480, z: cam.target.z } };
          }
          return origFly(cam, dur);
        };
      }
      return true;
    },

    // DB 里的 scene_y 是 V35 场景系（花江水面 25 m）；3D 相机用绝对高程（水面 505 m），需 +480 平移。
    _yOff: function () {
      if (this.site !== 'huajiang') return 0;
      var w = NS.TerrainV36.sample('huajiang', 0, 0);
      return w == null ? 480 : (w - 25);
    },

    // 纯数学重建拾取索引（不绘制）；pick 时 120 ms 节流，渲染期后台 800 ms 节流。
    refreshScreens: function (background) {
      var e = this.engine; if (!e || !e.proj || !e.buildingShape) return;
      var now = (window.performance && performance.now) ? performance.now() : Date.now();
      var gap = background ? 800 : 120;
      if (this._screensAt && now - this._screensAt < gap) return;
      this._screensAt = now;
      var DB = NS.DB || (window.SpatialApp && window.SpatialApp.DB);
      if (!DB) return;
      var site = this.site || this.siteFromBody() || 'huajiang';
      var src = (DB.buildingsBySite && DB.buildingsBySite[site]) || [], yOff = this._yOff();
      var bld = [], i, sh;
      for (i = 0; i < src.length; i++) {
        try { var bb = Object.assign({}, src[i], { scene_y: (src[i].scene_y || 0) + yOff }); sh = e.buildingShape(bb, 1); if (sh) bld.push(sh); } catch (err) { /* 单栋几何异常不拖垮整帧拾取 */ }
      }
      e.buildingScreens = bld;
      var majors = ['science', 'bridge', 'tourism_cluster', 'service_area', 'village', 'landmark', 'visitor_center'];
      var nodes = [], ns = (DB.nodesBySite && DB.nodesBySite[site]) || [];
      for (i = 0; i < ns.length; i++) {
        var n = ns[i], s = e.proj({ x: n.scene_x, y: (n.scene_y || 0) + yOff + 18, z: n.scene_z });
        if (!s) continue;
        if (majors.indexOf(n.category) < 0 && e.cam.distance > 3000) continue;
        nodes.push({ id: n.id, x: s.x, y: s.y, r: 18, depth: s.z });
      }
      e.nodeScreens = nodes;
      e.roadScreens = [];
    },

    siteFromBody: function () {
      return (document.body && document.body.getAttribute('data-site')) || 'huajiang';
    },

    deviceLabel: function () {
      var w = window.innerWidth || 1280;
      if (w <= 700) return '手机';
      if (w <= 1100) return '平板';
      return '桌面';
    },

    // 真值口径：先证据、后结论（顺序即字段顺序，供 HUD 与验收脚本读取）。
    nowPerspective: function (site) {
      site = site || this.site || this.siteFromBody();
      var T = NS.TerrainV36;
      var m = T && T.meta ? T.meta(site) : null;
      var s = T && T.stats ? T.stats(site) : null;
      var device = this.deviceLabel();
      if (!m || !s) {
        return { available: false, device: device, evidence: null,
          claim: '3D 地形尚未加载，当前显示概念画质', non_surveyed: true };
      }
      var nx = m.grid.nx || m.grid.n, step = m.grid.step_m_ew || 0;
      var evidence = {
        source: '公开 DEM（Terrarium z14，AWS Open Data）',
        grid: '源 30 m DEM / 场景网格 ' + stepTxt + ' m',
        elevation_m: Math.round(s.min) + '–' + Math.round(s.max) + ' m（中位 ' + Math.round(s.p50) + ' m）',
        vertical_ref: m.vertical_ref || 'EGM96 近似（未实测）',
        surveyed: false
      };
      // v48.2：HUD 只留"结论级"一行，完整证据留给真值条（避免 77 字长句压在画面左上）
      var stepM = (m.grid && m.grid.step_m_ew) ? m.grid.step_m_ew : 0;
      var stepTxt = stepM ? (stepM < 10 ? stepM.toFixed(1) : stepM.toFixed(0)) : '—';
      var text = device + ' · 公开 DEM · ' + stepTxt + ' m';
      return { available: true, device: device, evidence: evidence, claim: text, non_surveyed: true };
    },

    renderTruthHud: function () {
      var el = document.getElementById('v36Truth');
      if (!el) return;
      var p = this.nowPerspective();
      el.hidden = !this.enabled;
      if (!this.enabled) return;
      el.innerHTML = '<span class="v36-truth-line">' + p.claim + ' · 非测绘</span>'
        + '<span class="v36-truth-line v36-truth-note">桥位偏移 655 m · 塔高概念值</span>'
        + '<span class="v36-truth-line v36-truth-credit">影像 © <a href="https://s2maps.eu" target="_blank" rel="noopener noreferrer">EOX</a> · CC BY 4.0</span>';
      el.setAttribute('data-device', p.device);
      el.setAttribute('data-available', String(!!p.available));
    },

    async enable(site) {
      site = site || this.siteFromBody();
      if (this.enabled && this.site === site && this.ready) return true;
      if (this._enabling) return this._enabling;
      this._enabling = this.enableCore(site);
      try { return await this._enabling; } finally { this._enabling = null; }
    },

    // V67：默认取景改为数据驱动（原写死 1280,-980 与建筑群中位点相差近 2 km，首屏标签全在屏外）。
    _defaultFrame: function (site) {
      var DB = NS.DB || {}, src = (DB.buildingsBySite && DB.buildingsBySite[site]) || [];
      var xs = [], zs = [];
      for (var i = 0; i < src.length; i++) {
        var x = src[i].scene_x, z = src[i].scene_z;
        if (isFinite(x) && isFinite(z)) { xs.push(x); zs.push(z); }
      }
      function med(a) { if (!a.length) return 0; a = a.slice().sort(function (p, q) { return p - q; }); return a[Math.floor(a.length / 2)]; }
      var mx = med(xs), mz = med(zs), gy = null;
      try { gy = NS.Terrain3DInfo.surfaceY(site, mx, mz); } catch (e) {}
      if (gy == null || !isFinite(gy)) gy = NS.TerrainV36.sample(site, mx, mz) || 1000;
      return {
        yaw: site === 'huajiang' ? 0.44 : 1.1,
        pitch: site === 'huajiang' ? 0.32 : 0.42,
        distance: site === 'huajiang' ? 1700 : 2900,
        target: { x: mx, y: gy + 30, z: mz }
      };
    },

    async enableCore(site) {
      this.attach();
      var engine = this.engine;
      site = site || this.siteFromBody();
      if (!engine) return false;
      this.showBadge('正在加载公开高程…');
      var ok = await NS.TerrainV36.load(site);
      if (!ok) { this.showBadge('高程数据不可用，保留原画质'); return false; }
      if (!this.renderer) {
        if (!NS.Terrain3D) { this._hardFail = true; this.showBadge('WebGL2 渲染器不可用'); return false; }
        this.renderer = new NS.Terrain3D(this.canvas);
        if (!this.renderer.ready) { this._hardFail = true; this.showBadge('WebGL2 不可用'); return false; }
      }
      // V47 W1（F-01）：构建是同步重活（软件渲染 4–5 s），必须先给用户一句“正在构建”，
      // 否则首屏只看到一张静止的 2D 图，像卡死。
      this.showBadge('正在构建 3D 场景（首次约 5 秒）…');
      // V47 W1（C-06）：把当前相机落点作为 LOD focus 传进 build——原实现写死 (1280,-980)，
      // 相机移到别处后整片建筑仍是“远景只画屋顶”。建完不再变（重建成本 4–5 s），属已知取舍。
      var fcam = engine.cam || {};
      var focus = (fcam.target && isFinite(fcam.target.x) && isFinite(fcam.target.z))
        ? { x: fcam.target.x, z: fcam.target.z } : null;
      var built = await this.renderer.build(site, this.quality, focus);
      if (built === false) { this.showBadge('3D 构建失败，保留原画质'); return false; }
      this.site = site; this.enabled = true; this.ready = true;
      document.body.classList.add('v36-true3d');
      var m = NS.TerrainV36.meta(site), s = NS.TerrainV36.stats(site);
      var river = NS.TerrainV36.sample(site, 0, 0);
      // V39：进入 3D 时保留用户当前视角（入场落点/漫游位置），只把场景坐标抬到绝对高程。
      var cam = engine.cam || {};
      var yoff = this._yOff();
      var want = {
        yaw: (typeof cam.yaw === 'number') ? cam.yaw : (site === 'huajiang' ? 0.36 : 1.1),
        pitch: Math.max(0.34, Math.min(0.74, (typeof cam.pitch === 'number') ? cam.pitch : 0.62)),
        distance: Math.max(240, Math.min(3600, (typeof cam.distance === 'number') ? cam.distance : 2400)),
        target: {
          x: (cam.target && typeof cam.target.x === 'number') ? cam.target.x : 0,
          y: ((cam.target && typeof cam.target.y === 'number') ? cam.target.y : (site === 'huajiang' ? 620 : 1000)) + yoff,
          z: (cam.target && typeof cam.target.z === 'number') ? cam.target.z : 0
        }
      };
      // V47 W1：默认广角（distance>2600）时改为“村落落点”构图——否则 3200 m 下建筑只有个位数像素，
      // 用户看到的就是“没有建筑”。仅首次/未交互时生效，用户自己动过相机就不抢。
      var wideDefault = !this._userMoved || !cam.distance;
      if (wideDefault) want = this._defaultFrame(site);
      // 用 0.6 s 补间接管相机；过短会与 App.setSite 的 1.2 s tween 打架。
      if (typeof this._origFly === 'function') this._origFly(want, 0.6);
      engine.cam.target = { x: want.target.x, y: want.target.y, z: want.target.z };
      engine.cam.distance = want.distance;
      engine.cam.pitch = want.pitch;
      engine.cam.yaw = want.yaw;
      engine.lastInteraction = performance.now();
      // V36: 真值条不收起——五问必须在首屏可见（AC-1）；压暗由 v36-true3d.css 的紧凑布局解决。
      // 用户若手动收起（localStorage v35.truthBar.collapsed=1），尊重其选择，不强行展开。

      var _st = (m.grid && m.grid.step_m_ew) ? (m.grid.step_m_ew < 10 ? m.grid.step_m_ew.toFixed(1) : m.grid.step_m_ew.toFixed(0)) : '—';
      this.showBadge((site === 'fast' ? '天眼' : '花江桥') + ' · DEM ' + _st + ' m');
      var _b = document.getElementById('v36True3dBtn');
      if (_b) { _b.setAttribute('aria-pressed', 'true'); _b.textContent = '真视 3D · 开'; }
      this.renderTruthHud();
      return true;
    },

    disable: function () {
      this.enabled = false; this.ready = false;
      document.body.classList.remove('v36-true3d');
      var c = this.ctx2d; if (c) c.clearRect(0, 0, c.canvas.width, c.canvas.height);
      this.showBadge('已切回概念画质');
      this.renderTruthHud();
      var b = document.getElementById('v36True3dBtn');
      if (b) { b.setAttribute('aria-pressed', 'false'); b.textContent = '真视 3D'; }
    },

    toggle: function () { this.enabled ? this.disable() : this.enable(); },

    resetView: function () {
      var engine = this.engine; if (!engine) return;
      var river = (NS.TerrainV36.sample(this.site, 0, 0) || 505);
      if (this.site === 'huajiang') {
        var gy2 = (NS.TerrainV36.sample('huajiang', 1280, -980) || 1400) + 6;
        engine.cam.target = { x: 1280, y: gy2, z: -980 };
        engine.cam.distance = 1500; engine.cam.pitch = 0.30; engine.cam.yaw = 0.44;
      } else {
        engine.cam.target = { x: 0, y: river + 360, z: 0 };
        engine.cam.distance = 4200; engine.cam.pitch = 0.5; engine.cam.yaw = 1.1;
      }
      if (typeof engine.fly === 'function') { engine.fly({ yaw: engine.cam.yaw, pitch: engine.cam.pitch, distance: engine.cam.distance, target: engine.cam.target }, 0.45); }
      engine.lastInteraction = performance.now();
      this.showBadge('视角已复位 · ' + Math.round(engine.cam.distance) + ' m');
    },

    // V71：站点是否期望 3D 渲染（fast/huajiang 恒为 true；总览由 NS.Overview3D 接管）
    want3D: function () {
      if (this._hardFail) return true;   // 失败也画提示帧，不回落灰蓝地图
      var site = (document.body && document.body.getAttribute('data-site')) || this.site || 'huajiang';
      return site === 'fast' || site === 'huajiang';
    },

    // 3D 尚未就绪时的占位帧：中性深色 + 文案，避免闪出旧 Canvas 地图
    drawHold: function (engine) {
      var ctx = engine && engine.ctx; if (!ctx) return;
      var w = engine.w || 0, h = engine.h || 0; if (!w || !h) return;
      var g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#0d1a17'); g.addColorStop(1, '#091310');
      ctx.save(); ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
      var site = (document.body && document.body.getAttribute('data-site')) || this.site || 'huajiang';
      var name = site === 'fast' ? '天眼' : '花江峡谷';
      var msg = this._hardFail ? '当前环境不支持 3D（需要 WebGL2）' : '正在构建 3D 地形…';
      ctx.fillStyle = 'rgba(232,238,232,.86)';
      ctx.font = '600 ' + Math.round(Math.min(22, w * 0.028)) + 'px "Segoe UI Variable Text", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(name + ' · ' + msg, w / 2, h / 2 - 8);
      if (!this._hardFail) {
        ctx.fillStyle = 'rgba(232,238,232,.45)';
        ctx.font = '400 ' + Math.round(Math.min(13, w * 0.016)) + 'px "Segoe UI Variable Text", "Microsoft YaHei", sans-serif';
        ctx.fillText('真实 DEM · 正射影像 · 首次约 3–5 秒', w / 2, h / 2 + 22);
      }
      ctx.restore();
    },

    renderScene: function (engine) {
      var w = engine.w, h = engine.h, cam = engine.cam;
      if (!w || !h) return false;
      if (this._ctxLost) return false;
      // 站点切换后当前 GL 场景不再匹配：回退 Canvas，由用户/启动器重新 enable。
      var bodySite = (document.body && document.body.getAttribute('data-site')) || this.site;
      if (bodySite !== this.site) {
        if (this.enabled) { this.disable(); this.showBadge('切换站点，正在重建 3D…'); this._scheduleSite(bodySite); }
        return false;
      }
      var t = (engine.time || 0);
      var drew = this.renderer.render(this.site, cam, w, h, t);
      if (!drew) return false;
      // 后台低频刷新拾取索引：3D 模式下没有 Canvas 渲染，测试/交互都依赖 engine.buildingScreens。
      this.refreshScreens(true);
      this.drawLabels(engine);
      return true;
    },

    // 相机不得穿入地形：eye 与 target 都做地形抬升约束。
    clampCamera: function (engine) {
      if (!NS.TerrainV36.ready(this.site)) return;
      var cam = engine.cam, c = Math.cos(cam.pitch), eyeY = cam.target.y + cam.distance * Math.sin(cam.pitch);
      var ex = cam.target.x + cam.distance * c * Math.sin(cam.yaw), ez = cam.target.z + cam.distance * c * Math.cos(cam.yaw);
      var gEye = NS.TerrainV36.sample(this.site, ex, ez), gT = NS.TerrainV36.sample(this.site, cam.target.x, cam.target.z);
      if (gEye != null && eyeY < gEye + 12) cam.target.y += (gEye + 12 - eyeY);
      if (gT != null && cam.target.y < gT + 8) cam.target.y = gT + 8;
      cam.distance = Math.max(260, Math.min(cam.distance, 12000));
    },

    drawLabels: function (engine) {
      var ctx = this.ctx2d; if (!ctx) return;
      var dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      var w = engine.w, h = engine.h;
      if (ctx.canvas.width !== Math.round(w * dpr) || ctx.canvas.height !== Math.round(h * dpr)) {
        ctx.canvas.width = Math.round(w * dpr); ctx.canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      var cam = engine.cam, MM = NS.Math3D || NS.Math, proj = MM.project;
      var items = [];
      var db = NS.DB || {}, yOff = this._yOff();
      var nodes = (db.nodesBySite && db.nodesBySite[this.site]) || [];
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        // V51 A4：旧版用 DB 的 n.scene_y（与渲染网格 carve 后地表差 p50 −377/+219 m），
        //   标注会浮空或沉地。3D 激活时统一用渲染器 meshSurfaceY（carve 后网格重心插值），
        //   仅在 3D 不可用时回退 DEM 采样；两者都失败才用 DB 值。
        var gy = null;
        try {
          if (NS.Terrain3DInfo && NS.Terrain3DInfo.surfaceY) gy = NS.Terrain3DInfo.surfaceY(this.site, n.scene_x, n.scene_z);
        } catch (e) { gy = null; }
        if (gy == null || !isFinite(gy)) gy = NS.TerrainV36.sample(this.site, n.scene_x, n.scene_z);
        if (gy == null || !isFinite(gy)) gy = n.scene_y || 0;
        n._renderY = gy;
        items.push({ x: n.scene_x, y: gy + 12 + yOff, z: n.scene_z, text: n.name || n.label || n.code, kind: 'node' });
      }
      if (this.site === 'huajiang') {
        var river = NS.TerrainV36.sample(this.site, 0, 0) || 505;
        // V51 B5：旧版 y = river + 625 + 40（=1170）比桥面 1128 高 42 m，标注飘在半空。
        //   改为桥面系几何真值 + 6 m 屏幕间距；BridgeGeom 缺失时回退到旧式。
        var deckY = (NS.BridgeGeom && NS.BridgeGeom.deckY) || (river + 625);
        items.push({ x: 0, y: deckY + 6, z: 0, text: '花江峡谷大桥 · 625 m', kind: 'bridge' });
        items.push({ x: 0, y: river + 3, z: 260, text: '北盘江', kind: 'water' });
      }
      ctx.font = '600 13px "Noto Sans SC", system-ui, sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      var drawn = 0;
      for (var k = 0; k < items.length && drawn < 24; k++) {
        var it = items[k];
        var p = proj({ x: it.x, y: it.y, z: it.z }, cam, w, h);
        if (!p || p.z < 40 || p.x < 8 || p.x > w - 8 || p.y < 8 || p.y > h - 8) continue;
        var tw = ctx.measureText(it.text || '').width;
        ctx.fillStyle = 'rgba(8,18,24,.62)';
        ctx.fillRect(p.x - tw / 2 - 8, p.y - 11, tw + 16, 22);
        ctx.fillStyle = it.kind === 'bridge' ? '#ffd79a' : (it.kind === 'water' ? '#8fd3ea' : '#e9f2f4');
        ctx.fillText(it.text || '', p.x, p.y);
        drawn++;
      }
      // 比例尺 + 指南针（视觉参照，不参与评分）
      ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = 1.2;
      var cam2 = proj({ x: 0, y: 0, z: 0 }, cam, w, h), cam3 = proj({ x: 200, y: 0, z: 0 }, cam, w, h);
      if (cam2 && cam3) {
        var pxPerM = Math.hypot(cam3.x - cam2.x, cam3.y - cam2.y) / 200;
        var barM = 1000, barPx = Math.max(20, pxPerM * barM);
        while (barPx > 140) { barM /= 2; barPx /= 2; }
        var bx = 18, by = h - 26;
        ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.beginPath();
        ctx.moveTo(bx, by); ctx.lineTo(bx + barPx, by); ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,.8)'; ctx.font = '11px system-ui'; ctx.textAlign = 'left';
        ctx.fillText(barM >= 1000 ? (barM / 1000) + ' km' : barM + ' m', bx, by - 6);
      }
    },

    bindTouch: function (engine) {
      var c = document.getElementById('worldCanvas') || this.canvas; if (!c) return;
      var pts = {}, startDist = 0, startCam = 0, self = this;
      function dist() { var k = Object.keys(pts); return Math.hypot(pts[k[0]].x - pts[k[1]].x, pts[k[0]].y - pts[k[1]].y); }
      c.addEventListener('pointerdown', function (e) { pts[e.pointerId] = { x: e.clientX, y: e.clientY }; if (Object.keys(pts).length === 2) { startDist = dist(); startCam = engine.cam.distance; } }, { passive: true });
      c.addEventListener('pointermove', function (e) {
        if (!pts[e.pointerId]) return;
        pts[e.pointerId] = { x: e.clientX, y: e.clientY };
        if (Object.keys(pts).length === 2 && startDist > 0 && self.enabled) {
          var d = dist(); if (d > 0) engine.cam.distance = Math.max(260, Math.min(12000, startCam * startDist / d));
          engine.lastInteraction = performance.now();
        }
      }, { passive: true });
      ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) { c.addEventListener(ev, function (e) { delete pts[e.pointerId]; if (Object.keys(pts).length < 2) startDist = 0; }, { passive: true }); });
    },

    addUI: function () {
      if (document.getElementById('v36True3dBtn')) return;
      var btn = document.createElement('button');
      btn.id = 'v36True3dBtn'; btn.type = 'button'; btn.className = 'v36-true3d-btn';
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = '真视 3D';
      btn.addEventListener('click', function () { View.toggle(); btn.setAttribute('aria-pressed', String(View.enabled)); });
      document.body.appendChild(btn);
      var badge = document.createElement('div');
      badge.id = 'v36True3dBadge'; badge.className = 'v36-true3d-badge'; badge.hidden = true;
      document.body.appendChild(badge);
      var truth = document.createElement('div');
      truth.id = 'v36Truth'; truth.className = 'v36-truth'; truth.hidden = true;
      truth.setAttribute('role', 'status'); truth.setAttribute('aria-live', 'polite');
      document.body.appendChild(truth);
      var self2 = this;
      window.addEventListener('resize', function () { self2.renderTruthHud(); });
      var reset = document.createElement('button');
      reset.id = 'v36ResetBtn'; reset.type = 'button'; reset.className = 'v36-reset-btn';
      reset.textContent = '复位'; reset.setAttribute('aria-label', '复位三维视角');
      reset.addEventListener('click', function () { View.resetView(); });
      document.body.appendChild(reset);
      document.addEventListener('keydown', function (e) {
        if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
        if (e.key === '3') { View.toggle(); btn.setAttribute('aria-pressed', String(View.enabled)); }
        if (e.key === 'r' && View.enabled) { View.resetView(); }
      });
      var st = document.createElement('style');
      st.textContent = '.v36-true3d-btn{position:fixed;right:14px;bottom:96px;z-index:60;min-height:44px;min-width:44px;padding:8px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.28);background:rgba(12,24,32,.72);color:#e9f2f4;font-weight:600;font-size:13px }'
        + '.v36-true3d-badge{position:fixed;left:12px;top:12px;z-index:60;padding:6px 10px;border-radius:8px;background:rgba(8,18,24,.72);color:#cfe0e8;font:12px/1.4 system-ui;max-width:70vw}'
        + '.v36-truth{position:fixed;left:12px;bottom:84px;z-index:60;max-width:min(92vw,560px);padding:7px 10px;border-radius:8px;background:rgba(8,18,24,.78);color:#dcecf2;font:12px/1.5 "Noto Sans SC",system-ui;pointer-events:none}'
        + '.v36-truth-line{display:block}'
        + '.v36-truth-note{opacity:.86;margin-top:2px}'
        + '.v36-truth-credit{opacity:.74;margin-top:2px}'
        + '.v36-truth a{color:#9fd4e8;text-decoration:underline;pointer-events:auto}'
        + '@media (max-width:900px){.v36-truth{bottom:200px;left:8px;right:8px;max-width:none}}'
        + '.v36-reset-btn{position:fixed;right:14px;bottom:150px;z-index:60;min-height:44px;min-width:44px;padding:8px 12px;border-radius:999px;border:1px solid rgba(255,255,255,.28);background:rgba(12,24,32,.72);color:#e9f2f4;font-weight:600;font-size:13px}';
      document.head.appendChild(st);
    },

    // V46 自动让位：驾驶与时间轴交互期间切回 Canvas 2D（3D 层不读 drive/timeline 状态，
    // 硬留在 3D 会造成“画面不变”的假象）。让位是临时态，不改变用户/默认设置。
    _tickGuards: function (engine) {
      var Drv = NS.Drive;
      var drvOn = !!(Drv && Drv.phase && Drv.phase !== 'idle');
      if (drvOn) {
        if (this.enabled) this._suspend('drive');
      } else if (this._suspendReason === 'drive') {
        this._resume();
      }
    },

    _suspend: function (reason) {
      if (!this.enabled) { this._suspendReason = reason; return; }
      this._suspendReason = reason;
      this._resumeSite = this.site;
      this.disable();
      this.showBadge(reason === 'drive' ? '驾驶模式使用 2D 车道视图' : '时间轴使用 2D 推演画布');
    },

    _resume: function () {
      var reason = this._suspendReason, site = this._resumeSite || this.siteFromBody();
      if (reason !== 'drive') return;
      this._suspendReason = null;
      var self = this;
      setTimeout(function () { if (!self.enabled && !self._suspendedByUser) self.enable(site); }, 260);
    },

    _watchTimeline: function () {
      var self = this;
      function onTimeline(ev) {
        var t = ev && ev.target;
        if (!t || !t.id || t.id !== 'timelineRange') return;
        self._suspendedByUser = true;   // 时间轴期间不自动回 3D，避免来回闪
        if (self.enabled) self._suspend('timeline');
      }
      document.addEventListener('input', onTimeline, true);
      document.addEventListener('change', onTimeline, true);
    },

    _scheduleSite: function (site) {
      var self = this;
      if (this._siteT) clearTimeout(this._siteT);
      this._siteT = setTimeout(function () {
        self._siteT = null;
        if (!self.enabled && !self._suspendedByUser && !(NS.Drive && NS.Drive.phase !== 'idle')) {
          self.enable(site);
        }
      }, 700);
    },

    showBadge: function (text) {
      var b = document.getElementById('v36True3dBadge'); if (!b) return;
      b.hidden = false; b.textContent = text;
      clearTimeout(this._badgeT); var self = this;
      this._badgeT = setTimeout(function () { b.hidden = true; }, 4200);
    }
  };

  NS.Terrain3DView = View;
  function boot(attempt) {
    attempt = attempt || 0;
    if (View.attach()) {
      // V46 默认开启真视 3D（用户已确认设为默认）。退出开关：
      //   ?v36=0 或 localStorage['v36.auto']==='0' → 保持 V35 Canvas 2D 默认体验。
      // 失败（WebGL2/DEM 不可用/构建失败）时 enable() 自身会静默回退 2D，不阻塞页面。
      // V71：3D-only——除非显式 ?v36=0（仅开发调试），一律自动进入 3D
      var auto = !/[?&]v36=0\b/.test(location.search);
      if (auto) setTimeout(function () { if (!View.enabled && !View._enabling) View.enable(); }, 600);
      return;
    }
    if (attempt < 80) setTimeout(function () { boot(attempt + 1); }, 100);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { boot(0); });
  else boot(0);
})(window.SpatialApp = window.SpatialApp || {});
