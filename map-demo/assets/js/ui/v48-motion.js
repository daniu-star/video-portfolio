/* v48-motion.js · 单例 NS.V48Motion；enable/disable；coarse+reduce 早退；rAF 合并；每帧 0 次布局读取
   施工：lead（V48）。只包装引用（Terrain3DView.drawLabels / refreshScreens / Journey.toggleMore），不改产品文件。 */
(function (NS, win) {
  'use strict';
  var doc = win.document, $ = function (s) { return doc.querySelector(s); };
  var RM = win.matchMedia('(prefers-reduced-motion: reduce)');
  var COARSE = win.matchMedia('(pointer: coarse)');
  var D = { TILT: 2.5, MAG_R: 90, MAG_MAX: 6, LABEL: 140, RAMP: 120, REVEAL: 320, HOLD: 1000 };
  var MAG_SEL = '#mobileMoreBtn,.feature-close,.action-btn:not(.primary),.theme-btn';
  var TILT_SEL = '.feature-record,.feature-info,.feature-status';
  var M = NS.V48Motion = win.V48Motion = {
    ver: '48.0.1', enabled: false, coarse: false, rm: false, cur: '', hov: null, hovT: 0,
    spot: 0, pend: null, mag: null, magLock: 0, els: [], byId: null, prev: null,
    reveal: null, closeT: 0, raf: 0, tRaf: 0, _h: {}, _v: null, _od: null, _orf: null, _spr: null
  };
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function xset(el, p, v) { el.style.setProperty(p, v); }

  M.enable = function () {
    if (M.enabled) return;
    M.enabled = true; M.coarse = COARSE.matches; M.rm = RM.matches;
    doc.documentElement.setAttribute('data-v48', 'on');
    if (M.coarse) { M._cur('off'); return; }
    M._cur('idle'); M._sprite();
    var V = NS.Terrain3DView, h = M._h;
    if (V && (V.enabled || V.canvas)) M._wrap(V);
    else M._poll = setInterval(function () {
      var v = NS.Terrain3DView; if (v && (v.enabled || v.canvas)) { clearInterval(M._poll); M._poll = 0; M._wrap(v); }
    }, 400);
    h.move = function (e) { if (M.raf) return; M.pend = e; M.raf = win.requestAnimationFrame(M._flush); };
    h.down = function () { M.magLock = performance.now(); };
    h.measure = function () { M._measure(); };
    h.rm = function () { M.rm = RM.matches; M._cur(M.cur); };
    doc.addEventListener('pointermove', h.move, { passive: true });
    doc.addEventListener('pointerdown', h.down, { passive: true });
    win.addEventListener('resize', h.measure, { passive: true });
    doc.addEventListener('scroll', h.measure, { passive: true, capture: true });
    if (RM.addEventListener) RM.addEventListener('change', h.rm);
    M._measure(); M._bindMenu();
  };
  M.disable = function () {
    if (!M.enabled) return;
    M.enabled = false;
    var h = M._h, m;
    doc.removeEventListener('pointermove', h.move); doc.removeEventListener('pointerdown', h.down);
    win.removeEventListener('resize', h.measure); doc.removeEventListener('scroll', h.measure, true);
    if (RM.removeEventListener) RM.removeEventListener('change', h.rm);
    if (M._poll) clearInterval(M._poll);
    if (M.raf) win.cancelAnimationFrame(M.raf);
    clearTimeout(M.closeT); M._unwrap();
    M.els.forEach(function (e) {
      e.removeAttribute('data-v48-mag');
      e.style.removeProperty('--v48-mx'); e.style.removeProperty('--v48-my');
    });
    if ((m = $('#mobileMoreMenu'))) { m.removeAttribute('data-v48-more'); m.hidden = true; }
    doc.documentElement.removeAttribute('data-v48'); doc.documentElement.removeAttribute('data-v48-cur');
    M.els = []; M.byId = null; M.reveal = null; M.prev = null; M._spr = null;
  };
  M.destroy = M.disable;

  /* 只包装引用；drawLabels 是逐帧 2D 的唯一入口，卸载时还原 */
  M._wrap = function (V) {
    var s = M;
    if (V.__v48) return;
    V.__v48 = 1; s._v = V; s._od = V.drawLabels; s._orf = V.refreshScreens;
    V.drawLabels = function () {
      var r = s._od.apply(this, arguments);
      if (s.enabled) { try { s._paint(this); } catch (_) { } }
      return r;
    };
    V.refreshScreens = function () {
      var p = s.prev || new Set(), i, sc, cur = new Set(), mp = new Map();
      s._orf.apply(this, arguments);
      var e = V.engine;
      if (e && e.buildingScreens) {
        for (i = 0; i < e.buildingScreens.length; i++) { sc = e.buildingScreens[i]; cur.add(sc.id); mp.set(sc.id, sc); }
      }
      if (s.enabled) {
        if (!s.reveal) s.reveal = new Map();
        cur.forEach(function (id) { if (!p.has(id) && s.reveal.size < 48) s.reveal.set(id, performance.now()); });
      }
      s.prev = cur; s.byId = mp;
    };
  };
  M._unwrap = function () {
    var V = M._v; if (!V || !V.__v48) return;
    V.drawLabels = M._od; V.refreshScreens = M._orf; delete V.__v48; M._v = null;
  };
  M._cur = function (s) {
    if (doc.documentElement.getAttribute('data-v48-cur') !== s) {
      M.cur = s; doc.documentElement.setAttribute('data-v48-cur', s);
    }
  };
  M._sprite = function () {
    var c = doc.createElement('canvas'), x, g;
    c.width = c.height = 128; x = c.getContext('2d');
    g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, 'rgba(170,242,255,.6)');
    g.addColorStop(.45, 'rgba(110,200,255,.2)');
    g.addColorStop(1, 'rgba(80,160,255,0)');
    x.fillStyle = g; x.fillRect(0, 0, 128, 128); M._spr = c;
  };
  function featureName(id) {
    var DB = NS.DB || {}, f = id, x;
    if (DB.features) {
      x = DB.features[f] || DB.features[f.replace(/^building:/, '')] || DB.features[f.replace(/^node:/, '')];
      if (x) return x.display_name || x.name || x.label || null;
    }
    if (DB.nodes && DB.nodes[f]) return DB.nodes[f].name || DB.nodes[f].label || null;
    return null;
  }
  /* 每帧唯一入口：只用 view.ctx2d，不新增画布、不查 DOM */
  M._paint = function (view) {
    var c = view.ctx2d, S = NS.state, now = performance.now(), f, id, sc, tf, i, xs = [], ys = [],
      x1, y1, x2, y2, cx, cy, r, w, h;
    if (!c || !S) return;
    f = S.hoveredFeature || null; id = f || S.hovered || null;
    if (id !== M.hov) { M.hov = id; M.hovT = now; M.spot = 0; }
    M._cur(!S.entered ? 'idle' : S.hoveredFeature ? 'feature' : S.hovered ? 'node' : 'idle');
    var e = view.engine; w = e ? e.w : c.canvas.width; h = e ? e.h : c.canvas.height;
    var dpr = Math.min(win.devicePixelRatio || 1, 1.5);
    c.save(); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    sc = f && M.byId ? M.byId.get(f) : null;
    tf = now - M.hovT;
    if (sc && sc.polygon && sc.polygon.length && M._spr) {
      for (i = 0; i < sc.polygon.length; i++) { xs.push(sc.polygon[i].x); ys.push(sc.polygon[i].y); }
      x1 = Math.min.apply(0, xs); x2 = Math.max.apply(0, xs);
      y1 = Math.min.apply(0, ys); y2 = Math.max.apply(0, ys);
      cx = (x1 + x2) / 2; cy = (y1 + y2) / 2;
      r = clamp(Math.max(x2 - x1, y2 - y1) * 1.7, 60, 220);
      M.spot = M.rm ? 1 : Math.min(1, tf / D.RAMP);
      c.globalCompositeOperation = 'lighter';
      c.globalAlpha = 0.30 * M.spot;
      c.drawImage(M._spr, cx - r, cy - r, r * 2, r * 2);
      c.globalCompositeOperation = 'source-over';
      c.globalAlpha = 1; /* 必须复位，否则后续文字发光 */
      if (M.spot > 0.01) {
        c.strokeStyle = 'rgba(127,233,255,' + (0.55 * M.spot) + ')';
        c.lineWidth = 1.5; c.beginPath();
        c.moveTo(xs[0], ys[0]);
        for (i = 1; i < xs.length; i++) c.lineTo(xs[i], ys[i]);
        c.closePath(); c.stroke();
      }
      if (tf >= D.LABEL) {
        var tx = featureName(f), ly, lw, a;
        if (tx) {
          c.font = '600 11px "PingFang SC","Microsoft YaHei",sans-serif';
          lw = c.measureText(tx).width + 12; ly = Math.max(6, y1 - 22);
          a = M.rm ? 1 : Math.min(1, (tf - D.LABEL) / 250);
          c.globalAlpha = a; c.fillStyle = 'rgba(6,14,26,.88)';
          c.beginPath();
          try { c.roundRect(cx - lw / 2, ly, lw, 17, 8); c.fill(); }
          catch (_) { c.fillRect(cx - lw / 2, ly, lw, 17); }
          c.strokeStyle = 'rgba(127,233,255,.35)'; c.lineWidth = 1; c.stroke();
          c.fillStyle = '#dff6ff'; c.textAlign = 'left'; c.textBaseline = 'middle';
          c.fillText(tx, cx - lw / 2 + 6, ly + 9); c.globalAlpha = 1;
        }
      }
    }
    /* 渐显：≤24 条 stroke，只描不填 */
    if (M.reveal && M.reveal.size && M.byId) {
      var k = 0;
      M.reveal.forEach(function (t0, rid) {
        var p = 1 - (now - t0) / D.REVEAL, s;
        if (p <= 0) { M.reveal.delete(rid); return; }
        if (k++ >= 24) return;
        s = M.byId.get(rid); if (!s || !s.polygon) return;
        c.globalAlpha = M.rm ? 0 : p * 0.5; if (!c.globalAlpha) return;
        c.strokeStyle = 'rgba(127,233,255,1)'; c.lineWidth = 1.5; c.beginPath();
        for (var j = 0; j < s.polygon.length; j++) {
          if (j) c.lineTo(s.polygon[j].x, s.polygon[j].y); else c.moveTo(s.polygon[j].x, s.polygon[j].y);
        }
        c.closePath(); c.stroke(); c.globalAlpha = 1;
      });
    }
    c.restore();
  };
  /* 磁吸：rAF 内只写 CSS 变量，0 次 getBoundingClientRect */
  M._flush = function () {
    M.raf = 0;
    var p = M.pend, best = null, bd = D.MAG_R, i, el, r, dx, dy, d, q;
    M.pend = null;
    if (!p || !M.enabled || M.coarse) return;
    var mm = M._menu;
    if (mm && !mm.hidden && mm.getAttribute('data-v48-more') !== 'out' && M._menuRect) {
      var q = M._menuRect;
      if (p.clientX < q.left || p.clientX > q.right || p.clientY < q.top || p.clientY > q.bottom) M._ghost(mm);
    }
    for (i = 0; i < M.els.length; i++) {
      el = M.els[i]; r = el.__v48r; if (!r) continue;
      dx = p.clientX - (r.left + r.width / 2); dy = p.clientY - (r.top + r.height / 2);
      d = Math.sqrt(dx * dx + dy * dy) - Math.max(r.width, r.height) / 2;
      if (d < bd) { bd = d; best = { el: el, dx: dx, dy: dy }; }
    }
    if (M.mag && (!best || M.mag.el !== best.el)) {
      xset(M.mag.el, '--v48-mx', '0px'); xset(M.mag.el, '--v48-my', '0px'); M.mag = null;
    }
    if (best && bd > 0 && !M.rm && performance.now() - M.magLock >= 300) {
      q = Math.min(D.MAG_MAX, D.MAG_MAX * Math.pow(1 - Math.min(bd, D.MAG_R) / D.MAG_R, 2));
      var len = Math.sqrt(best.dx * best.dx + best.dy * best.dy) || 1;   /* 单位向量 × q → hypot 恒 ≤6px */
      xset(best.el, '--v48-mx', (best.dx / len * q).toFixed(2) + 'px');
      xset(best.el, '--v48-my', (best.dy / len * q).toFixed(2) + 'px');
      M.mag = best;
    }
  };
  /* 唯一读布局处：只在 resize/scroll/弹层开合时测量 */
  M._measure = function () {
    M.els = []; M.mag = null;
    if (!doc.body) return;
    var n = doc.querySelectorAll(MAG_SEL), i, el, cs, ts;
    for (i = 0; i < n.length; i++) {
      el = n[i]; cs = win.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) continue;
      el.__v48r = el.getBoundingClientRect();
      if (el.__v48r.width < 2 || el.__v48r.height < 2) continue;   /* 0×0 隐藏 HUD 不参与磁吸 */
      el.setAttribute('data-v48-mag', '');
      M.els.push(el);
    }
    ts = doc.querySelectorAll(TILT_SEL);
    for (i = 0; i < ts.length; i++) {
      el = ts[i]; if (el.__v48t) continue;
      el.__v48t = 1; el.setAttribute('data-v48-tilt', '');
      el.addEventListener('pointermove', function (ev) {
        var t = this, rc = t.__v48r || (t.__v48r = t.getBoundingClientRect());
        if (M.tRaf) return;
        M.tRaf = win.requestAnimationFrame(function () {
          M.tRaf = 0;
          xset(t, '--v48-ty', (((ev.clientX - rc.left) / rc.width) - 0.5) * D.TILT * 2 + 'deg');
          xset(t, '--v48-tx', (0.5 - (ev.clientY - rc.top) / rc.height) * D.TILT * 2 + 'deg');
        });
      }, { passive: true });
      el.addEventListener('pointerleave', function () {
        xset(this, '--v48-tx', '0deg'); xset(this, '--v48-ty', '0deg');
      }, { passive: true });
    }
  };
  /* 下拉：只有 pointerleave 走 1 s 幽灵态；点击/Esc 立即关（T3 的 toggle 语义不变） */
  M._bindMenu = function () {
    var J = NS.Journey, m = $('#mobileMoreMenu'), b = $('#mobileMoreBtn'), ot, oh;
    if (!J || !m || !b || J.__v48) return;
    J.__v48 = 1; ot = J.toggleMore; oh = J.hideMore; M._menu = m; M._menuRect = null;
    J.toggleMore = function () {
      var open = m.hidden; ot.apply(this, arguments);
      if (open) { m.hidden = false; M._open(m); M._measure(); }
      else M._hard(m);
    };
    J.hideMore = function () { M._hard(m); oh.apply(this, arguments); };
    m.addEventListener('pointerenter', function () {
      if (!M.enabled || m.hidden) return;
      clearTimeout(M.closeT); M._open(m);
      b.setAttribute('aria-expanded', 'true');
    }, { passive: true });
  };
  function clearMenuStyle(m) {
    m.removeAttribute('data-v48-more');
    m.style.removeProperty('opacity'); m.style.removeProperty('translate');
    m.style.removeProperty('transition-delay');
  }
  M._open = function (m) {
    clearMenuStyle(m); M._menu = m;
    m.hidden = false; M._menuRect = m.getBoundingClientRect();
    m.setAttribute('data-v48-more', 'in');
    m.style.opacity = '0'; m.style.translate = '0 -10px';
    void m.offsetWidth;                      /* 强制落地起始值 */
    setTimeout(function () { m.style.opacity = '1'; m.style.translate = '0 0'; }, 16);   /* 不用 rAF：3D 帧率低时会饿死 */
  };
  M._hard = function (m) { clearTimeout(M.closeT); clearMenuStyle(m); m.hidden = true; };
  M._ghost = function (m) {
    clearTimeout(M.closeT);
    m.setAttribute('data-v48-more', 'out');
    var b = $('#mobileMoreBtn'); if (b) b.setAttribute('aria-expanded', 'false');
    m.style.transitionDelay = M.rm ? '0s' : '1000ms';
    m.style.opacity = '0'; m.style.translate = '0 -10px';
    M.closeT = setTimeout(function () { clearMenuStyle(m); m.hidden = true; }, M.rm ? 220 : D.HOLD + 220);
  };
  /* 自启动：DOM 就绪后开启；?v48=0 可关 */
  function boot() {
    if (/[?&]v48=0/.test(win.location.search)) return;
    M.enable();
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot, { once: true });
  else setTimeout(boot, 0);
})(window.SpatialApp = window.SpatialApp || {}, window);
