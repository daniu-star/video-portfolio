/* V39 · 入场编排：标题卡 → 2.4 s 运镜落到村落 → 交权
   设计依据：analysis/v39/roles/04-game.md（3 s 脚本 / 桌面 1800 ms 运镜 / 390 降级 2 s）
   只读依赖：NS.Engine（engine.cam）、NS.Math；不修改渲染器。 */
(function (NS) {
  'use strict';
  var W = NS;
  var DONE = 'v39_intro_done';

  var SITE_POSE = {
    huajiang: {
      end: { yaw: 2.22, pitch: 0.42, distance: 300, target: { x: 1280, y: 756, z: -980 } },
      sub: ['飞过北盘江峡谷', '小花江村 · 102 户']
    },
    fast: {
      end: { yaw: -0.9, pitch: 0.5, distance: 420, target: { x: 4380, y: 900, z: 3600 } },
      sub: ['飞过黔南喀斯特', '大窝凼 · 中国天眼']
    }
  };
  var START = { yaw: 0.44, pitch: 1.05, distance: 9000, target: { x: 0, y: 1250, z: 0 } };

  function sm(t) { return t * t * (3 - 2 * t); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function lerpCam(a, b, t) {
    return {
      yaw: a.yaw + (b.yaw - a.yaw) * t,
      pitch: lerp(a.pitch, b.pitch, t),
      distance: Math.exp(lerp(Math.log(a.distance || 1), Math.log(b.distance || 1), t)),
      target: {
        x: lerp(a.target.x, b.target.x, t),
        y: lerp(a.target.y, b.target.y, t),
        z: lerp(a.target.z, b.target.z, t)
      }
    };
  }
  function $(id) { return document.getElementById(id); }
  function mobile() { return Math.min(innerWidth, innerHeight) <= 700; }
  function reduced() { return matchMedia('(prefers-reduced-motion: reduce)').matches; }

  var state = { startedAt: 0, interactiveAt: 0, skipped: false, done: false, marks: {} };

  function mark(name) { state.marks[name] = Math.round(performance.now()); }

  function finish(reason) {
    if (state.done) return;
    state.done = true;
    state.interactiveAt = Math.round(performance.now());
    state.reason = reason;
    mark('v39:handoff');
    var boot = $('v39Boot');
    if (boot) { boot.classList.add('is-out'); setTimeout(function () { boot && boot.remove(); }, 260); }
    var sub = $('v39Sub');
    if (sub) { sub.classList.remove('is-on'); }
    // V45：删除 #v39Hint 常驻提示条（评审 §1 真值带同版硬绑定：
    // 只改真值带不删提示，390 首屏覆盖面积 14.26% FAIL）
    document.body.classList.remove('v39-intro');
    try { sessionStorage.setItem(DONE, '1'); } catch (e) {}
  }

  function run(engine) {
    var site = (document.body.dataset.site === 'fast') ? 'fast' : 'huajiang';
    var pose = SITE_POSE[site] || SITE_POSE.huajiang;
    var isMobile = mobile();
    var dur = isMobile ? 1100 : 1500;
    var t0 = performance.now();

    // 起点：高空俯视（若已有 3D 偏移，view 会在 enable 时自行处理）
    engine.cam = JSON.parse(JSON.stringify(START));
    document.body.classList.add('v39-intro');
    mark('v39:start');

    var boot = $('v39Boot');
    var sub = $('v39Sub');
    var raf = null;

    function tick(now) {
      var t = Math.min(1, (now - t0 - 600) / dur);
      if (t <= 0) { raf = requestAnimationFrame(tick); return; }
      engine.cam = lerpCam(START, pose.end, sm(t));
      if (t < 1) { raf = requestAnimationFrame(tick); }
      else { mark('v39:flyEnd'); finish('timeline'); }
    }

    function startFly() {
      mark('v39:title');
      if (boot) { boot.classList.add('is-out'); setTimeout(function () { boot && boot.remove(); }, 240); }
      if (sub) { sub.textContent = pose.sub[0]; sub.classList.add('is-on'); mark('v39:sub1'); }
      setTimeout(function () {
        if (!sub) return;
        sub.textContent = isMobile ? pose.sub[1] : pose.sub[1];
        mark('v39:sub2');
      }, 750);
      raf = requestAnimationFrame(tick);
    }

    function skip(e) {
      if (state.done) return;
      if (raf) cancelAnimationFrame(raf);
      engine.cam = JSON.parse(JSON.stringify(pose.end));
      state.skipped = true;
      mark('v39:skip');
      if (e && e.type === 'keydown') { /* 不拦键盘默认行为 */ }
      finish('skip');
    }

    // 首帧到 600 ms：标题卡；期间任何点击/按键 = 跳过（不吞拖拽：跳过即到终点，后续手势照常）
    setTimeout(startFly, 260);
    var opts = { passive: true, once: false, capture: true };
    window.addEventListener('pointerdown', skip, opts);
    window.addEventListener('keydown', skip, opts);
    setTimeout(function () {
      window.removeEventListener('pointerdown', skip, opts, true);
      window.removeEventListener('keydown', skip, opts, true);
    }, 2600);

    // 兜底：2.6 s 必须交权
    setTimeout(function () { if (!state.done) { engine.cam = JSON.parse(JSON.stringify(pose.end)); finish('fallback'); } }, 2600);
  }

  function boot() {
    var engine = W.App && W.App.engine;
    if (!engine) { setTimeout(boot, 60); return; }
    var forced = /[?&]intro=1\b/.test(location.search);
    var noIntro = /[?&]nointro=1\b/.test(location.search);
    var seen = false;
    try { seen = sessionStorage.getItem(DONE) === '1'; } catch (e) {}
    if (noIntro || reduced() || (seen && !forced)) { finish('skip-cached'); return; }
    run(engine);
  }

  W.V39Intro = {
    get state() { return state; },
    skip: function () { var e = W.App && W.App.engine; if (e) { e.cam = JSON.parse(JSON.stringify((SITE_POSE[document.body.dataset.site] || SITE_POSE.huajiang).end)); } finish('api'); },
    poses: SITE_POSE
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(window.SpatialApp = window.SpatialApp || {});
